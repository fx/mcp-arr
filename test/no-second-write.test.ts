import { describe, expect, it, vi } from "vitest";
import { toolErrorPolicy } from "../src/tools/errors.js";
import { summarizeToolResult, type ToolResult } from "../src/tools/results.js";
import { unknownOutcomeAdvice } from "../src/tools/unknown-outcome.js";
import {
  type Fate,
  importable,
  library,
  queued,
  series,
  type Upstream,
  upstream,
} from "./support/held-writes.js";
import { jsonResponse } from "./support/library.js";
import { onlyOutcome } from "./support/mutation-matrix/activity-cases.js";

/**
 * When a write is sent, and how its receipt settles, where the same write is
 * already under way or nothing was sent at all.
 */

const importing = async (given: Upstream) => ({
  mode: "apply",
  candidates: [(await importable(given)).reference],
  importMode: "copy",
});

describe("an import whose scan failed before its command", () => {
  it("settles failed, and the same call then imports once", async () => {
    const given = await upstream();
    const args = await importing(given);
    let scans = 0;
    // The validation reads the scan and has it re-decided; the submission
    // then reads it once more, and that is the read that fails.
    given.wire.answer = (route, method) => {
      if (route !== "manualimport" || method !== "GET") {
        return undefined;
      }
      scans += 1;
      return scans === 2 ? Promise.reject(new Error("connection reset")) : undefined;
    };

    const failed = await given.run("arr_import_execute", args);

    expect(scans).toBe(2);
    expect(onlyOutcome(failed).error?.code).toBe("unavailable_application");
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(failed.mutation?.requestedEffects).toEqual([]);
    expect(given.wire.writes).toEqual([]);

    const retried = await given.run("arr_import_execute", args);

    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual(["POST command"]);
  });
});

describe("a planned import whose scan failed before its command", () => {
  it("reports no effect and no import it did not send", async () => {
    const given = await upstream();
    const { candidates, importMode } = await importing(given);
    const planned = await given.run("arr_import_execute", {
      mode: "plan",
      candidates: [...candidates, ...candidates],
      importMode,
    });
    expect(planned.mutation?.requestedEffects).not.toEqual([]);
    let scans = 0;
    given.wire.answer = (route, method) => {
      if (route !== "manualimport" || method !== "GET") {
        return undefined;
      }
      scans += 1;
      return scans === 2 ? Promise.reject(new Error("connection reset")) : undefined;
    };

    const failed = await given.run("arr_import_execute", {
      mode: "apply",
      plan: planned.mutation?.plan,
    });

    expect(onlyOutcome(failed).error?.code).toBe("unavailable_application");
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(failed.mutation?.requestedEffects).toEqual([]);
    expect(onlyOutcome(failed).warnings).toEqual([
      "a candidate was named more than once and counts once",
    ]);
    expect(given.wire.writes).toEqual([]);
  });
});

describe("a call that overlaps the same call still in progress", () => {
  async function overlapping(fate: Fate) {
    const given = await upstream();
    const args = {
      target: "sonarr_series",
      mode: "apply",
      series: (await series(given)).reference,
    };
    let arrive = () => {};
    let release = () => {};
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    given.wire.answer = (route, method) =>
      route === "command" && method === "POST"
        ? (async () => {
            arrive();
            await released;
            if (fate === "vanished") {
              throw new Error("connection reset");
            }
            return jsonResponse({ id: 77, name: "SeriesSearch", status: "queued" }, 201);
          })()
        : undefined;
    const running = given.run("arr_search_start", args);
    await arrived;
    const overlapped = await given.run("arr_search_start", args);
    release();
    return { given, args, first: await running, overlapped };
  }

  it.each([
    ["answered", "succeeded"],
    ["vanished", "outcome_unknown"],
  ] as const)(
    "says the outcome is not known yet, and learns it later where it is %s",
    async (fate, state) => {
      const { given, args, first: sent, overlapped } = await overlapping(fate);

      expect(overlapped.status).toBe("error");
      expect(overlapped.mutation?.receipt).toEqual({
        reference: sent.mutation?.receipt?.reference,
        state: "applying",
      });
      expect(onlyOutcome(overlapped)).toMatchObject({
        warnings: [
          "this exact mutation is still in progress in another call, so its outcome is not known yet; this call sent nothing",
        ],
        error: {
          code: "conflict",
          message: "sonarr: another call with this exact mutation is still in progress",
          recoverable: true,
          remediation:
            "This call sent nothing, and the outcome of the other call is not known yet. Wait for the other call to finish, then repeat this call: it reports what is known of the other, or sends the change if that is known to have had no effect.",
        },
      });

      expect(summarizeToolResult("arr_search_start", overlapped)).toContain(
        "conflict (This call sent nothing, and the outcome of the other call is not known yet. Wait",
      );

      const repeated = await given.run("arr_search_start", args);
      expect(onlyOutcome(sent).error?.code).toBe(
        fate === "vanished" ? "unavailable_application" : undefined,
      );
      expect(sent.mutation?.receipt?.state).toBe(state);
      expect(repeated.mutation?.receipt).toEqual(sent.mutation?.receipt);
      expect(given.wire.writes).toEqual(["POST command"]);
    },
  );
});

describe("a call that overlaps an import still before its command", () => {
  it("says it is in progress, not that it was sent", async () => {
    const given = await upstream();
    const args = await importing(given);
    const scan = { count: 0, release: () => {} };
    const released = new Promise<void>((resolve) => {
      scan.release = resolve;
    });
    given.wire.waits = (route, method) => {
      if (route !== "manualimport" || method !== "GET") {
        return undefined;
      }
      scan.count += 1;
      return scan.count === 2 ? released : undefined;
    };
    const running = given.run("arr_import_execute", args);
    await vi.waitFor(() => expect(scan.count).toBe(2));

    const overlapped = await given.run("arr_import_execute", args);

    expect(given.wire.writes).toEqual([]);
    expect(overlapped.mutation?.receipt?.state).toBe("applying");
    expect(onlyOutcome(overlapped).error).toMatchObject({
      code: "conflict",
      message: "sonarr: another call with this exact mutation is still in progress",
    });
    scan.release();
    expect((await running).mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual(["POST command"]);
  });
});

describe("a queue item an earlier call sent, named again beside another", () => {
  const ignoring = async (given: Upstream, ...ids: string[]) => ({
    intent: "ignore_tracking",
    mode: "apply",
    items: await Promise.all(ids.map(async (id) => (await queued(given, id)).reference)),
  });
  const inFlight =
    "This call sent nothing for this item, and the outcome of the other call was not known yet when it ran. Once that other call has finished, resolve this item alone: that reports what is known of the other call, or sends the item if that call is known to have had no effect.";
  const onlyFailed =
    "Follow the remediation of each failed application or item. If that means calling again, name only what failed.";
  const unavailable = toolErrorPolicy("unavailable_application").remediation;
  const itemsOf = (result: ToolResult<unknown>) => onlyOutcome(result).items ?? [];
  const codesOf = (result: ToolResult<unknown>) => itemsOf(result).map((item) => item.error?.code);

  it("reports no outcome while that call is in progress", async () => {
    const given = await upstream();
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const alone = await ignoring(given, "502");
    const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "501")).items] };
    const arrived = new Promise<void>((resolve) => {
      given.wire.waits = (route, method) => {
        if (method !== "DELETE" || route !== "queue/502") {
          return undefined;
        }
        resolve();
        return released;
      };
    });
    const running = given.run("arr_queue_resolve", alone);
    await arrived;

    const overlapped = await given.run("arr_queue_resolve", both);

    expect(overlapped.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(onlyOutcome(overlapped).error?.remediation).toBe(
      `${inFlight} While this server runs, repeating this call sends nothing.`,
    );
    expect(itemsOf(overlapped)).toMatchObject([
      {
        status: "error",
        warnings: [
          "this item was still in progress in another call when this call ran, so its outcome was not known yet; this call sent nothing for it",
        ],
        error: {
          code: "conflict",
          message:
            "sonarr: another apply of this exact queue item was still in progress when this call ran; nothing was sent for it",
          remediation: inFlight,
        },
      },
      { status: "ok" },
    ]);
    release();
    expect((await running).mutation?.receipt?.state).toBe("succeeded");
    const sent = given.wire.writes.length;
    const replayed = await given.run("arr_queue_resolve", both);
    // Told from the receipt after that call has ended, so in the past tense.
    expect(itemsOf(replayed)).toEqual(itemsOf(overlapped));
    for (const result of [overlapped, replayed]) {
      expect(summarizeToolResult("arr_queue_resolve", result)).toContain(
        `conflict [${alone.items[0]}] (${inFlight}), conflict [sonarr] (${inFlight} While this server runs, repeating this call sends nothing.)`,
      );
    }
    expect(JSON.stringify(itemsOf(replayed))).not.toMatch(/\bis still\b|\bWait for\b/u);
    const read = await given.run("arr_queue_resolve", alone);
    expect(read.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toHaveLength(sent);
  });

  it("settles failed where every item is still in progress, so a repeat reads them again", async () => {
    const given = await upstream();
    const applied = await ignoring(given, "502");
    const refused = await ignoring(given, "501");
    const both = { ...applied, items: [...applied.items, ...refused.items] };
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refusing = true;
    given.wire.waits = (_route, method) => (method === "DELETE" ? released : undefined);
    given.wire.answer = (route, method) =>
      refusing && method === "DELETE" && route === "queue/501"
        ? Promise.resolve(jsonResponse({ message: "refused" }, 400))
        : undefined;
    const running = [applied, refused].map((args) => given.run("arr_queue_resolve", args));
    await vi.waitFor(() => expect(given.wire.writes).toHaveLength(2));

    const overlapped = await given.run("arr_queue_resolve", both);

    expect(overlapped.mutation?.receipt?.state).toBe("failed");
    expect(itemsOf(overlapped)).toMatchObject([
      { status: "error", error: { code: "conflict", remediation: inFlight } },
      { status: "error", error: { code: "conflict", remediation: inFlight } },
    ]);
    expect(given.wire.writes).toHaveLength(2);
    release();
    const ran = await Promise.all(running);
    expect(ran.map((run) => run.mutation?.receipt?.state)).toEqual(["succeeded", "failed"]);
    expect(ran.map(codesOf)).toEqual([[undefined], ["upstream_rejection"]]);
    refusing = false;

    const repeated = await given.run("arr_queue_resolve", both);

    expect(itemsOf(repeated)).toMatchObject([
      { status: "ok", warnings: [expect.stringContaining("already applied")] },
      { status: "ok", warnings: [] },
    ]);
    expect(repeated.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501", "DELETE queue/501"]);
  });

  it("resolves an item named twice by one reference once", async () => {
    const given = await upstream();
    const { items, ...rest } = await ignoring(given, "502");

    const result = await given.run("arr_queue_resolve", { ...rest, items: [...items, ...items] });

    expect(itemsOf(result)).toMatchObject([{ status: "ok", warnings: [] }]);
    expect(result.mutation?.receipt?.state).toBe("succeeded");
    expect(onlyOutcome(result).warnings).toContain(
      "1 repeated queue reference(s) were named once each; an item is not resolved twice by naming it twice",
    );
    await given.run("arr_queue_resolve", { ...rest, items });
    expect(given.wire.writes).toEqual(["DELETE queue/502"]);
  });

  const ignored = [
    expect.objectContaining({
      summary: "stop tracking this download, leaving it and its data in the download client",
    }),
  ];
  const resolved = (count: number) =>
    `${String(count)} queue item(s) will be resolved, each independently`;

  it("counts as resolved only items whose request was not refused", async () => {
    const given = await upstream();
    const both = await ignoring(given, "502", "501");
    given.wire.answer = (route, method) =>
      method === "DELETE" && route === "queue/502"
        ? Promise.resolve(jsonResponse({ message: "refused" }, 400))
        : undefined;

    const result = await given.run("arr_queue_resolve", both);

    expect(codesOf(result)).toEqual(["upstream_rejection", undefined]);
    expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
    expect(result.mutation?.receipt?.state).toBe("succeeded");
    expect(result.mutation?.requestedEffects).toEqual(ignored);
    expect(onlyOutcome(result).warnings).toContain(resolved(1));
  });

  it("counts as resolved no item a receipt answers, also while it is still queued", async () => {
    const given = await upstream();
    const alone = await ignoring(given, "502");
    const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "501")).items] };
    // Accepted, with the row left in the queue for now.
    given.wire.answer = (route, method) =>
      method === "DELETE" && route === "queue/502" ? Promise.resolve(jsonResponse({})) : undefined;
    await given.run("arr_queue_resolve", alone);

    const result = await given.run("arr_queue_resolve", both);

    expect(itemsOf(result)).toMatchObject([
      { status: "ok", warnings: [expect.stringContaining("already applied")] },
      { status: "ok", warnings: [] },
    ]);
    expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
    expect(result.mutation?.receipt?.state).toBe("succeeded");
    expect(result.mutation?.requestedEffects).toEqual(ignored);
    expect(onlyOutcome(result).warnings).toContain(resolved(1));
  });

  it("counts as failed only items no receipt answers", async () => {
    const given = await upstream();
    const alone = await ignoring(given, "502");
    const [other, pending] = [await ignoring(given, "501"), await ignoring(given, "503")];
    await given.run("arr_queue_resolve", alone);
    const failed = expect.stringContaining("cannot be resolved");

    const both = await given.run("arr_queue_resolve", {
      ...alone,
      items: [...alone.items, ...other.items],
    });
    expect(itemsOf(both).map((item) => item.status)).toEqual(["ok", "ok"]);
    expect(onlyOutcome(both).warnings).not.toContainEqual(failed);

    const mixed = await given.run("arr_queue_resolve", {
      ...alone,
      items: [...alone.items, ...pending.items],
    });
    expect(codesOf(mixed)).toEqual([undefined, "invalid_input"]);
    expect(onlyOutcome(mixed).warnings).toContain(
      "1 selected queue item(s) cannot be resolved; see the per-item outcomes",
    );
  });

  describe("beside an item still in progress in another call", () => {
    /** Names an item another call is still sending, then one more. */
    async function beside(other: string, answer?: () => Promise<Response>) {
      const given = await upstream();
      const alone = await ignoring(given, "502");
      const both = { ...alone, items: [...alone.items, ...(await ignoring(given, other)).items] };
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      given.wire.waits = (route, method) =>
        method === "DELETE" && route === "queue/502" ? released : undefined;
      if (answer !== undefined) {
        given.wire.answer = (route, method) =>
          method === "DELETE" && route === `queue/${other}` ? answer() : undefined;
      }
      const running = given.run("arr_queue_resolve", alone);
      await vi.waitFor(() => expect(given.wire.writes).toEqual(["DELETE queue/502"]));
      const result = await given.run("arr_queue_resolve", both);
      given.wire.answer = undefined;
      release();
      expect((await running).mutation?.receipt?.state).toBe("succeeded");
      const repeated = await given.run("arr_queue_resolve", both);
      return { result, repeated, writes: given.wire.writes };
    }

    it("sends a refused item again on a repeat, and the other not", async () => {
      const { result, repeated, writes } = await beside("501", () =>
        Promise.resolve(jsonResponse({ message: "refused" }, 400)),
      );

      expect(result.mutation?.receipt?.state).toBe("failed");
      expect(result.mutation?.requestedEffects).toEqual([]);
      expect(codesOf(result)).toEqual(["conflict", "upstream_rejection"]);
      expect(onlyOutcome(result).error).toMatchObject({
        code: "conflict",
        remediation: `${inFlight} ${onlyFailed}`,
      });
      // Nothing it would have done is said to follow.
      expect(onlyOutcome(result).warnings).toEqual([]);
      expect(repeated.mutation?.receipt?.state).toBe("succeeded");
      expect(itemsOf(repeated)).toMatchObject([
        { status: "ok", warnings: [expect.stringContaining("already applied")] },
        { status: "ok", warnings: [] },
      ]);
      expect(writes).toEqual(["DELETE queue/502", "DELETE queue/501", "DELETE queue/501"]);
    });

    it("settles failed where the other item failed validation", async () => {
      const { result, repeated, writes } = await beside("503");

      expect(result.mutation?.receipt?.state).toBe("failed");
      expect(codesOf(result)).toEqual(["conflict", "invalid_input"]);
      expect(onlyOutcome(result).error?.remediation).toBe(`${inFlight} ${onlyFailed}`);
      expect(onlyOutcome(result).warnings).toEqual([
        "1 selected queue item(s) cannot be resolved; see the per-item outcomes",
      ]);
      expect(codesOf(repeated)).toEqual([undefined, "invalid_input"]);
      expect(writes).toEqual(["DELETE queue/502"]);
    });

    it("stays unknown where the answer to the other item was lost", async () => {
      const { result, repeated, writes } = await beside("501", () =>
        Promise.reject(new Error("connection reset")),
      );

      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(codesOf(result)).toEqual(["conflict", "unavailable_application"]);
      expect(onlyOutcome(result).error?.code).toBe("unavailable_application");
      // A request whose answer was lost was still requested.
      expect(result.mutation?.requestedEffects).toEqual(ignored);
      expect(onlyOutcome(result).warnings).toContain(resolved(1));
      expect(repeated.mutation?.receipt).toEqual(result.mutation?.receipt);
      expect(writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
    });
  });

  it("settles failed where one item could not be read and the other was refused", async () => {
    const given = await upstream();
    const both = await ignoring(given, "502", "501");
    let reads = 0;
    given.wire.answer = (route, method) => {
      if (method === "DELETE") {
        return Promise.resolve(jsonResponse({ message: "refused" }, 400));
      }
      if (!route.startsWith("queue")) {
        return undefined;
      }
      reads += 1;
      return reads === 1 ? Promise.reject(new Error("connection reset")) : undefined;
    };

    const failed = await given.run("arr_queue_resolve", both);

    expect(codesOf(failed)).toEqual(["unavailable_application", "upstream_rejection"]);
    expect(given.wire.writes).toHaveLength(1);
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(failed.mutation?.requestedEffects).toEqual([]);
    expect(JSON.stringify(failed)).not.toContain("epeating this call sends nothing");
    given.wire.answer = undefined;
    const retried = await given.run("arr_queue_resolve", both);
    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toHaveLength(3);
  });

  it("sends only the item whose read was answered 503 when a new call names it alone", async () => {
    const given = await upstream();
    const both = await ignoring(given, "502", "501");
    let reads = 0;
    given.wire.answer = (route) => {
      if (!route.startsWith("queue/details")) return undefined;
      reads += 1;
      return reads === 2 ? Promise.resolve(jsonResponse({}, 503)) : undefined;
    };

    const mixed = await given.run("arr_queue_resolve", both);

    expect(codesOf(mixed)).toEqual([undefined, "unavailable_application"]);
    expect(given.wire.writes).toEqual(["DELETE queue/502"]);

    given.wire.answer = undefined;
    const alone = await given.run("arr_queue_resolve", { ...both, items: both.items.slice(1) });
    expect(alone.mutation?.receipt?.state).toBe("succeeded");
    expect(codesOf(alone)).toEqual([undefined]);
    expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
  });

  it("stays unknown where it sent nothing but names an item whose outcome is unknown", async () => {
    const given = await upstream();
    const alone = await ignoring(given, "502");
    given.wire.fate = "vanished";
    expect(codesOf(await given.run("arr_queue_resolve", alone))).toEqual([
      "unavailable_application",
    ]);
    given.wire.fate = "answered";

    // The other item is a pending release, which this intent refuses.
    const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "503")).items] };
    const repeated = await given.run("arr_queue_resolve", both);

    expect(codesOf(repeated)).toEqual(["unavailable_application", "invalid_input"]);
    expect(itemsOf(repeated)[1]?.error?.message).toBe(
      "sonarr: items names a pending release, and that is only valid for a tracked download",
    );
    expect(repeated.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(given.wire.writes).toHaveLength(1);
  });

  describe("beside an item that failed its check", () => {
    const readFailed = () => Promise.reject(new Error("connection reset"));
    /** Fails the `nth` read of the queue from now on, and no other. */
    const failRead = (given: Upstream, nth: number) => {
      let reads = 0;
      given.wire.answer = (route, method) => {
        if (method !== "GET" || !route.startsWith("queue")) {
          return undefined;
        }
        reads += 1;
        return reads === nth ? readFailed() : undefined;
      };
    };

    it("settles failed where it sent nothing, so a repeat sends the failed item only", async () => {
      const given = await upstream();
      const alone = await ignoring(given, "502");
      const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "501")).items] };
      await given.run("arr_queue_resolve", alone);
      expect(given.wire.writes).toEqual(["DELETE queue/502"]);
      failRead(given, 2);

      const failed = await given.run("arr_queue_resolve", both);

      expect(itemsOf(failed)).toMatchObject([
        { status: "ok", warnings: [expect.stringContaining("already applied")] },
        { status: "error", error: { code: "unavailable_application" } },
      ]);
      expect(failed.mutation?.receipt?.state).toBe("failed");
      expect(failed.mutation?.requestedEffects).toEqual([]);
      expect(onlyOutcome(failed).status).toBe("error");
      expect(onlyOutcome(failed).error).toEqual({
        ...itemsOf(failed)[1]?.error,
        remediation: `${unavailable} ${onlyFailed}`,
      });
      expect(onlyOutcome(failed).warnings).toEqual([
        "1 selected queue item(s) cannot be resolved; see the per-item outcomes",
      ]);
      expect(given.wire.writes).toEqual(["DELETE queue/502"]);
      given.wire.answer = undefined;

      const repeated = await given.run("arr_queue_resolve", both);

      expect(repeated.mutation?.receipt?.state).toBe("succeeded");
      expect(itemsOf(repeated)).toMatchObject([
        { status: "ok", warnings: [expect.stringContaining("already applied")] },
        { status: "ok", warnings: [] },
      ]);
      expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
      const again = await given.run("arr_queue_resolve", both);
      expect(again.mutation?.receipt).toEqual(repeated.mutation?.receipt);
      expect(given.wire.writes).toHaveLength(2);
    });

    it("sends the failed item from a new plan for it once its read recovers", async () => {
      const given = await upstream();
      const alone = await ignoring(given, "502");
      const other = await ignoring(given, "501");
      await given.run("arr_queue_resolve", alone);
      failRead(given, 2);
      const planned = await given.run("arr_queue_resolve", {
        ...alone,
        mode: "plan",
        items: [...alone.items, ...other.items],
      });
      expect(codesOf(planned)).toEqual(["stale_reference", "unavailable_application"]);
      const applying = { mode: "apply", plan: planned.mutation?.plan };
      failRead(given, 2);

      const failed = await given.run("arr_queue_resolve", applying);

      expect(codesOf(failed)).toEqual([undefined, "unavailable_application"]);
      expect(failed.mutation?.receipt?.state).toBe("failed");
      expect(onlyOutcome(failed).error).toMatchObject({
        code: "unavailable_application",
        recoverable: true,
        remediation: `${unavailable} ${onlyFailed} That needs a new plan, since this call applied one.`,
      });
      // Each hint says in the text what it belongs to.
      expect(summarizeToolResult("arr_queue_resolve", failed)).toContain(
        `unavailable_application [${other.items[0]}] (${unavailable})`,
      );
      given.wire.answer = undefined;
      // The plan recorded the item as unreadable, so it no longer applies.
      const again = await given.run("arr_queue_resolve", applying);
      expect(onlyOutcome(again).error?.code).toBe("stale_plan");
      expect(given.wire.writes).toEqual(["DELETE queue/502"]);

      const replanned = await given.run("arr_queue_resolve", { ...other, mode: "plan" });
      const applied = await given.run("arr_queue_resolve", {
        mode: "apply",
        plan: replanned.mutation?.plan,
      });

      expect(applied.mutation?.receipt?.state).toBe("succeeded");
      expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
    });

    it("keeps the hint of a failure only the operator can correct first", async () => {
      const given = await upstream();
      const both = await ignoring(given, "502", "501");
      given.wire.answer = (route, method) =>
        method === "GET" && route.startsWith("queue")
          ? Promise.resolve(jsonResponse({ message: "unauthorized" }, 401))
          : undefined;

      const failed = await given.run("arr_queue_resolve", both);

      const own = itemsOf(failed)[0]?.error;
      expect(own?.code).toBe("upstream_authentication");
      expect(onlyOutcome(failed).error).toEqual({
        ...own,
        recoverable: false,
        remediation: `Correct that application's API-key environment variable and restart the server. ${onlyFailed}`,
      });
      expect(given.wire.writes).toEqual([]);
    });

    it("stays succeeded where every item was resolved by an earlier call", async () => {
      const given = await upstream();
      const [one, other] = [await ignoring(given, "502"), await ignoring(given, "501")];
      await given.run("arr_queue_resolve", one);
      await given.run("arr_queue_resolve", other);

      const both = await given.run("arr_queue_resolve", {
        ...one,
        items: [...one.items, ...other.items],
      });

      expect(codesOf(both)).toEqual([undefined, undefined]);
      expect(both.mutation?.receipt?.state).toBe("succeeded");
      expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
    });

    it("stays succeeded where it sent another item itself", async () => {
      const given = await upstream();
      const both = await ignoring(given, "502", "501");
      failRead(given, 2);

      const result = await given.run("arr_queue_resolve", both);

      expect(codesOf(result)).toEqual([undefined, "unavailable_application"]);
      expect(result.mutation?.receipt?.state).toBe("succeeded");
      expect(result.mutation?.requestedEffects).not.toEqual([]);
      expect(given.wire.writes).toEqual(["DELETE queue/502"]);
    });

    it("stays succeeded where the instance refused what it sent beside a resolved item", async () => {
      const given = await upstream();
      const alone = await ignoring(given, "502");
      const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "501")).items] };
      await given.run("arr_queue_resolve", alone);
      given.wire.answer = (_route, method) =>
        method === "DELETE"
          ? Promise.resolve(jsonResponse({ message: "refused" }, 400))
          : undefined;

      const result = await given.run("arr_queue_resolve", both);

      expect(codesOf(result)).toEqual([undefined, "upstream_rejection"]);
      expect(result.mutation?.receipt?.state).toBe("succeeded");
      expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
    });

    it("stays unknown where the answer to an earlier write of a third item was lost", async () => {
      const given = await upstream();
      const [resolved, lost, pending] = [
        await ignoring(given, "502"),
        await ignoring(given, "501"),
        await ignoring(given, "503"),
      ];
      await given.run("arr_queue_resolve", resolved);
      given.wire.fate = "vanished";
      await given.run("arr_queue_resolve", lost);
      given.wire.fate = "answered";

      const result = await given.run("arr_queue_resolve", {
        ...resolved,
        items: [...resolved.items, ...lost.items, ...pending.items],
      });

      expect(codesOf(result)).toEqual([undefined, "unavailable_application", "invalid_input"]);
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
    });

    it("stays unknown where a third item is still in progress in another call", async () => {
      const given = await upstream();
      const [resolved, running, pending] = [
        await ignoring(given, "502"),
        await ignoring(given, "501"),
        await ignoring(given, "503"),
      ];
      await given.run("arr_queue_resolve", resolved);
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      given.wire.waits = (_route, method) => (method === "DELETE" ? released : undefined);
      const other = given.run("arr_queue_resolve", running);
      await vi.waitFor(() => expect(given.wire.writes).toHaveLength(2));

      const result = await given.run("arr_queue_resolve", {
        ...resolved,
        items: [...resolved.items, ...running.items, ...pending.items],
      });
      release();
      await other;

      expect(codesOf(result)).toEqual([undefined, "conflict", "invalid_input"]);
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501"]);
    });
  });

  it("reports the current state of an item that was only routed to an import before", async () => {
    const given = await upstream();
    const items = [(await queued(given, "502")).reference, (await queued(given, "501")).reference];
    const routing = { intent: "route_to_manual_import", mode: "apply" };
    const routed = await given.run("arr_queue_resolve", { ...routing, items: items.slice(0, 1) });
    expect(itemsOf(routed)).toMatchObject([{ status: "ok" }]);
    const ignored = { ...(await ignoring(given, "502")), items: items.slice(0, 1) };
    const applied = await given.run("arr_queue_resolve", ignored);
    expect(applied.mutation?.receipt?.state).toBe("succeeded");

    const result = await given.run("arr_queue_resolve", { ...routing, items });

    expect(itemsOf(result)[0]).toMatchObject({
      status: "error",
      warnings: [],
      error: { code: "stale_reference" },
    });
  });

  it("repeats that its outcome is not known once its answer was lost", async () => {
    const given = await upstream();
    const alone = await ignoring(given, "502");
    const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "501")).items] };
    given.wire.fate = "vanished";
    await given.run("arr_queue_resolve", alone);
    given.wire.fate = "answered";

    const repeated = await given.run("arr_queue_resolve", both);

    expect(itemsOf(repeated)).toMatchObject([
      {
        status: "error",
        warnings: [
          expect.stringContaining("could not establish what it did"),
          "the outcome of this exact item is not known; its existing receipt is repeated and nothing was sent again",
        ],
        error: {
          code: "unavailable_application",
          remediation: unknownOutcomeAdvice("arr_queue_resolve", "ignore_tracking"),
        },
      },
      { status: "ok" },
    ]);
    expect(given.wire.writes).toHaveLength(2);
  });
});

describe("a library change of which one record's read was answered 503", () => {
  it("sends only that record when a new call names it alone", async () => {
    const given = await upstream();
    const listed = async () =>
      (await library(given, { view: "series", detail: "full" })).map((row) => ({
        id: String(row.id),
        reference: row.reference,
        monitored: (row.monitoring as { monitored: boolean }).monitored,
      }));
    const [one, other] = (await listed()).filter(({ monitored }) => monitored);
    if (one === undefined || other === undefined) throw new Error("Expected two monitored series");
    const args = { intent: "set_monitoring", mode: "apply", monitored: false };
    given.wire.answer = (route, method) =>
      method === "GET" && route === `series/${other.id}`
        ? Promise.resolve(jsonResponse({}, 503))
        : undefined;

    const mixed = await given.run("arr_library_change", {
      ...args,
      items: [one.reference, other.reference],
    });

    expect(onlyOutcome(mixed).items?.map((item) => item.error?.code)).toEqual([
      undefined,
      "unavailable_application",
    ]);
    expect(given.wire.writes).toEqual([`PUT series/${one.id}`]);

    given.wire.answer = undefined;
    const alone = await given.run("arr_library_change", { ...args, items: [other.reference] });
    expect(alone.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual([`PUT series/${one.id}`, `PUT series/${other.id}`]);
    const after = await listed();
    for (const { id } of [one, other]) {
      expect(after.find((row) => row.id === id)?.monitored).toBe(false);
    }
  });
});

describe("a call whose twin applies while it is still being validated", () => {
  it.each(["direct", "planned"])("is answered from the receipt where it is %s", async (how) => {
    const given = await upstream();
    const direct = {
      intent: "ignore_tracking",
      mode: "apply",
      items: [(await queued(given, "502")).reference],
    };
    const planned = await given.run("arr_queue_resolve", { ...direct, mode: "plan" });
    const args = how === "direct" ? direct : { mode: "apply", plan: planned.mutation?.plan };
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    given.wire.waits = (route) => {
      if (held || !route.startsWith("queue")) {
        return undefined;
      }
      held = true;
      return released;
    };
    const validating = given.run("arr_queue_resolve", args);
    await vi.waitFor(() => expect(held).toBe(true));

    const applied = await given.run("arr_queue_resolve", args);
    release();
    const late = await validating;

    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(late.status).toBe("ok");
    expect(late.mutation?.receipt).toEqual(applied.mutation?.receipt);
    expect(given.wire.writes).toHaveLength(1);
  });

  it("is answered from the receipt where its own validation is refused", async () => {
    const given = await upstream();
    const args = await importing(given);
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    given.wire.waits = (route) => {
      if (held || route !== "manualimport") {
        return undefined;
      }
      held = true;
      return released;
    };
    // An imported file is no longer in the folder that is scanned.
    given.wire.answer = (route, method) =>
      route === "manualimport" && method === "GET" && given.wire.writes.length > 0
        ? Promise.resolve(jsonResponse([]))
        : undefined;
    const validating = given.run("arr_import_execute", args);
    await vi.waitFor(() => expect(held).toBe(true));

    const applied = await given.run("arr_import_execute", args);
    release();
    const late = await validating;

    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(onlyOutcome(late)).toMatchObject({
      status: "ok",
      warnings: [expect.stringContaining("already settled as succeeded")],
    });
    expect(late.mutation?.receipt).toEqual(applied.mutation?.receipt);
    expect(given.wire.writes).toEqual(["POST command"]);
  });
});

describe("a repeat while the application cannot serve the call", () => {
  const unreachable = () => Promise.reject(new Error("connection reset"));
  const refused = () => Promise.resolve(jsonResponse({ message: "Unauthorized" }, 401));
  const outdated = () =>
    Promise.resolve(jsonResponse({ appName: "Sonarr", version: "1.0.0.0" }, 200));

  const searching = async (given: Upstream) => ({
    target: "sonarr_series",
    mode: "apply",
    series: (await series(given)).reference,
  });
  /** Notes every request from here on, reads included. */
  const noteRequests = (given: Upstream) => {
    const requests: string[] = [];
    given.wire.waits = (route, method) => {
      requests.push(`${method} ${route}`);
      return undefined;
    };
    return requests;
  };
  const probeAnswers = (given: Upstream, status: () => Promise<Response>) => {
    given.wire.answer = (route) => (route === "system/status" ? status() : undefined);
  };

  it.each([
    ["direct", "answered", "succeeded", "unavailable_application", unreachable],
    ["direct", "vanished", "outcome_unknown", "unavailable_application", unreachable],
    ["planned", "answered", "succeeded", "unavailable_application", unreachable],
    ["planned", "vanished", "outcome_unknown", "unavailable_application", unreachable],
    ["direct", "answered", "succeeded", "upstream_authentication", refused],
    ["direct", "answered", "succeeded", "unsupported_capability", outdated],
  ] as const)(
    "is answered from the receipt without a request: %s, %s, %s, %s",
    async (how, fate, state, code, status) => {
      const given = await upstream();
      const direct = await searching(given);
      const planned = await given.run("arr_search_start", { ...direct, mode: "plan" });
      const args = how === "direct" ? direct : { mode: "apply", plan: planned.mutation?.plan };
      given.wire.fate = fate;
      const applied = await given.run("arr_search_start", args);
      const lost = fate === "vanished" ? "unavailable_application" : undefined;
      expect(applied.mutation?.receipt?.state).toBe(state);
      expect(onlyOutcome(applied).error?.code).toBe(lost);
      expect(applied.mutation?.job !== undefined).toBe(fate === "answered");
      probeAnswers(given, status);
      const requests = noteRequests(given);

      const repeated = await given.run("arr_search_start", args);

      expect(requests).toEqual([]);
      expect(repeated.mutation?.receipt).toEqual(applied.mutation?.receipt);
      expect(repeated.mutation?.job).toBe(applied.mutation?.job);
      expect(onlyOutcome(repeated).status).toBe(state === "succeeded" ? "ok" : "error");
      expect(onlyOutcome(repeated).error?.code).toBe(lost);
      expect(onlyOutcome(repeated).error).toEqual(onlyOutcome(applied).error);
      // A call no receipt answers does meet the injected answer.
      const other = await given.run("arr_search_start", { ...direct, mode: "plan" });
      expect(onlyOutcome(other).error?.code).toBe(code);
      expect(requests).toEqual(["GET system/status"]);
      expect(given.wire.writes).toEqual(["POST command"]);
    },
  );

  it("is told without a request that the first call is still in progress", async () => {
    const given = await upstream();
    const args = await searching(given);
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    given.wire.waits = (_route, method) => (method === "POST" ? released : undefined);
    const running = given.run("arr_search_start", args);
    await vi.waitFor(() => expect(given.wire.writes).toEqual(["POST command"]));
    const requests = noteRequests(given);

    const repeated = await given.run("arr_search_start", args);

    expect(requests).toEqual([]);
    expect(repeated.mutation?.receipt?.state).toBe("applying");
    expect(onlyOutcome(repeated).error?.code).toBe("conflict");
    release();
    expect((await running).mutation?.receipt).toEqual({
      reference: repeated.mutation?.receipt?.reference,
      state: "succeeded",
    });
    expect(given.wire.writes).toEqual(["POST command"]);
  });

  it.each(["direct", "planned"])(
    "is probed, validated and sent again after a failed receipt where it is %s",
    async (how) => {
      const given = await upstream();
      const direct = await searching(given);
      const planned = await given.run("arr_search_start", { ...direct, mode: "plan" });
      const args = how === "direct" ? direct : { mode: "apply", plan: planned.mutation?.plan };
      given.wire.answer = (route, method) =>
        route === "command" && method === "POST"
          ? Promise.resolve(jsonResponse({ message: "refused" }, 400))
          : undefined;
      const failed = await given.run("arr_search_start", args);
      expect(onlyOutcome(failed).error?.code).toBe("upstream_rejection");
      expect(failed.mutation?.receipt?.state).toBe("failed");
      probeAnswers(given, unreachable);

      const stopped = await given.run("arr_search_start", args);

      expect(onlyOutcome(stopped)).toMatchObject({
        status: "unavailable",
        error: { code: "unavailable_application" },
      });
      expect(given.wire.writes).toEqual(["POST command"]);
      given.wire.answer = undefined;
      const requests = noteRequests(given);

      const retried = await given.run("arr_search_start", args);

      expect(retried.mutation?.receipt?.state).toBe("succeeded");
      expect(requests[0]).toBe("GET system/status");
      expect(requests.slice(1, -1)).toContainEqual(expect.stringMatching(/^GET series/u));
      expect(requests.at(-1)).toBe("POST command");
      expect(given.wire.writes).toEqual(["POST command", "POST command"]);
    },
  );

  it("leaves no receipt where the first call could not reach the application", async () => {
    const given = await upstream();
    const args = await searching(given);
    probeAnswers(given, unreachable);

    const stopped = await given.run("arr_search_start", args);

    expect(onlyOutcome(stopped)).toMatchObject({
      status: "unavailable",
      error: { code: "unavailable_application" },
    });
    expect(stopped.mutation?.receipt).toBeUndefined();
    expect(given.wire.writes).toEqual([]);
    given.wire.answer = undefined;

    const sent = await given.run("arr_search_start", args);

    expect(onlyOutcome(sent).status).toBe("ok");
    expect(sent.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual(["POST command"]);
  });
});
