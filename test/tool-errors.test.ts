import { describe, expect, it } from "vitest";
import { UpstreamError, upstreamErrorKinds } from "../src/http/errors.js";
import { referenceFailureReasons } from "../src/state/references.js";
import {
  createToolError,
  isRecoverableToolErrorCode,
  toolErrorCodeForUpstreamKind,
  toolErrorCodes,
  toolErrorForReferenceFailure,
  toolErrorForThrown,
  toolErrorForUpstreamFailure,
  toolErrorPolicy,
  toolErrorProvesNoEffect,
  toolErrorSchema,
} from "../src/tools/errors.js";
import { type ReferenceKind, referenceKinds } from "../src/tools/schemas/common.js";

const apiKey = "sonarr-secret-key";

describe("tool error contract", () => {
  it("can construct every stable code with a conforming shape", () => {
    for (const code of toolErrorCodes) {
      const error = createToolError({ code, message: `${code} happened`, application: "sonarr" });
      expect(toolErrorSchema.safeParse(error).success, code).toBe(true);
      expect(error.code).toBe(code);
      expect(error.application).toBe("sonarr");
    }
  });

  it("carries a remediation hint on every code and marks the recoverable ones", () => {
    const recoverable = toolErrorCodes.filter(isRecoverableToolErrorCode);

    for (const code of toolErrorCodes) {
      const policy = toolErrorPolicy(code);
      expect(policy.remediation.length, code).toBeGreaterThan(0);
      expect(createToolError({ code, message: code }).remediation).toBe(policy.remediation);
      expect(createToolError({ code, message: code }).recoverable).toBe(policy.recoverable);
    }

    expect(recoverable).toContain("stale_reference");
    expect(recoverable).toContain("rate_limit");
    expect(recoverable).toContain("timeout");
    expect(recoverable).not.toContain("unsupported_capability");
  });

  it("treats only a demonstrated refusal as proof the mutation did not happen", () => {
    const proven = toolErrorCodes.filter(toolErrorProvesNoEffect);

    // Sent and refused, or never sent at all.
    expect(proven).toContain("upstream_rejection");
    expect(proven).toContain("upstream_authentication");
    expect(proven).toContain("rate_limit");
    expect(proven).toContain("invalid_input");
    expect(proven).toContain("stale_plan");

    // The request may have been received, applied, or both. Retrying any of
    // these blindly is the duplicate mutation the receipt exists to prevent.
    expect(proven).not.toContain("timeout");
    expect(proven).not.toContain("unavailable_application");
    expect(proven).not.toContain("unexpected_response");
    expect(proven).not.toContain("partial_failure");
  });

  it("offers a title search again for an id the metadata source does not know", () => {
    const policy = toolErrorPolicy("not_found");

    // The caller supplied the id, so the caller can correct it.
    expect(policy.recoverable).toBe(true);
    expect(policy.remediation).toBe(
      "Search for the title again and use an id the search returned.",
    );
    // Nothing was found to act on, so nothing can have been changed.
    expect(toolErrorProvesNoEffect("not_found")).toBe(true);
  });

  it("tells the caller a deployment configuration failure is the operator's to fix", () => {
    const policy = toolErrorPolicy("deployment_configuration");

    // No argument the caller can send changes what the deployment decides.
    expect(policy.recoverable).toBe(false);
    expect(policy.remediation).toContain("operator");
    expect(policy.remediation).toContain("configuration");
    // Every such failure adds nothing, which is what lets it settle as failed.
    expect(toolErrorProvesNoEffect("deployment_configuration")).toBe(true);
  });

  it("omits the application rather than serializing an undefined field", () => {
    const error = createToolError({ code: "invalid_input", message: "bad arguments" });
    expect("application" in error).toBe(false);
    expect(JSON.stringify(error)).not.toContain("application");
  });

  it("maps every upstream failure kind onto a stable code", () => {
    const mapped = upstreamErrorKinds.map((kind) => [kind, toolErrorCodeForUpstreamKind(kind)]);

    expect(mapped).toEqual([
      ["invalid-request", "invalid_input"],
      ["unavailable", "unavailable_application"],
      ["timeout", "timeout"],
      ["authentication", "upstream_authentication"],
      ["validation", "upstream_rejection"],
      ["not-found", "stale_reference"],
      ["rate-limit", "rate_limit"],
      ["unexpected-response", "unexpected_response"],
      ["metadata-unavailable", "metadata_unavailable"],
    ]);
    for (const [, code] of mapped) {
      expect(toolErrorCodes).toContain(code);
    }
  });

  /**
   * A 404 means "that resource is gone" only where the caller named it. Where
   * this server composed the request out of its own route table, the same status
   * says the request was wrong, and reporting it as a recoverable stale
   * reference would advise refreshing something the caller never supplied.
   */
  it("reports a miss on a request the server composed as an unexpected response", () => {
    expect(toolErrorCodeForUpstreamKind("not-found", "server_composed")).toBe(
      "unexpected_response",
    );
    expect(toolErrorCodeForUpstreamKind("not-found", "caller_reference")).toBe("stale_reference");

    const upstream = new UpstreamError("not-found", {
      application: "radarr",
      operation: "exclusions/paged",
      status: 404,
    });
    const composed = toolErrorForThrown(upstream, "radarr", "server_composed");

    expect(composed.code).toBe("unexpected_response");
    expect(composed.recoverable).toBe(false);
    expect(composed.remediation).not.toContain("reference");
    expect(toolErrorForUpstreamFailure(upstream, "radarr", "server_composed").code).toBe(
      "unexpected_response",
    );
    // The origin decides nothing else: every other kind keeps its own code.
    for (const kind of upstreamErrorKinds.filter((candidate) => candidate !== "not-found")) {
      expect(toolErrorCodeForUpstreamKind(kind, "server_composed")).toBe(
        toolErrorCodeForUpstreamKind(kind),
      );
    }
  });

  it("reuses the upstream boundary's redacted message for a normalized failure", () => {
    const upstream = new UpstreamError("authentication", {
      application: "sonarr",
      operation: "system/status",
      status: 401,
    });

    const error = toolErrorForUpstreamFailure(upstream, "sonarr");
    expect(error.code).toBe("upstream_authentication");
    expect(error.message).toBe(upstream.message);
    expect(error.application).toBe("sonarr");
    expect(toolErrorSchema.safeParse(error).success).toBe(true);
  });

  it("normalizes a thrown upstream error and refuses to echo any other one", () => {
    const upstream = new UpstreamError("rate-limit", { application: "prowlarr", status: 429 });
    expect(toolErrorForThrown(upstream)).toMatchObject({
      code: "rate_limit",
      application: "prowlarr",
    });

    const leaky = new Error(`GET https://sonarr.example.invalid/api/v3?apikey=${apiKey} failed`);
    const normalized = toolErrorForThrown(leaky, "sonarr");

    expect(normalized.code).toBe("unexpected_response");
    expect(normalized.message).toBe("sonarr: the request failed unexpectedly");
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("sonarr.example.invalid");
    expect(serialized).not.toContain("at Object");
  });

  it("keeps a thrown non-error value out of the normalized message", () => {
    const normalized = toolErrorForThrown({ secret: apiKey });
    expect(normalized.message).toBe("the request failed unexpectedly");
    expect(JSON.stringify(normalized)).not.toContain(apiKey);
  });
});

describe("a reference that does not resolve", () => {
  const named: Readonly<Record<Exclude<ReferenceKind, "plan">, string>> = {
    media: "a media reference",
    media_file: "a media file reference",
    queue: "a queue reference",
    release: "a release reference",
    import_candidate: "an import candidate reference",
    history: "a history reference",
    blocklist: "a blocklist reference",
    configuration: "a configuration reference",
    apply: "an apply reference",
    job: "a job reference",
  };
  const repeatQuery = "Repeat the query that produced the reference and use the fresh one.";
  const newPlan = "Create a new plan for the same intent and apply that plan reference.";

  it.each(Object.entries(named) as [ReferenceKind, string][])(
    "of another kind than %s: asks for that kind, not for a fresh reference",
    (kind, noun) => {
      expect(toolErrorForReferenceFailure("wrong_kind", kind, "sonarr")).toEqual({
        code: "stale_reference",
        message: `that reference is not a ${kind.replaceAll("_", " ")} reference`,
        application: "sonarr",
        recoverable: true,
        remediation: `Pass ${noun} instead. A new reference of the kind given here is refused as well.`,
      });
    },
  );

  it("keeps the hint to make a new plan for every reason", () => {
    for (const reason of referenceFailureReasons) {
      expect(toolErrorForReferenceFailure(reason, "plan"), reason).toMatchObject({
        code: "stale_plan",
        recoverable: true,
        remediation: newPlan,
      });
    }
  });

  it("keeps the hint to repeat the query for every other reason", () => {
    const others = referenceFailureReasons.filter((reason) => reason !== "wrong_kind");
    expect(others).toEqual(["malformed", "foreign_lifetime", "unknown", "expired"]);
    for (const reason of others) {
      for (const kind of referenceKinds.filter((candidate) => candidate !== "plan")) {
        expect(toolErrorForReferenceFailure(reason, kind), `${reason} ${kind}`).toMatchObject({
          code: "stale_reference",
          recoverable: true,
          remediation: repeatQuery,
        });
      }
    }
  });
});
