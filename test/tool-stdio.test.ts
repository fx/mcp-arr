import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { referenceLifetimes } from "../src/state/references.js";
import { findToolDefinition } from "../src/tools/definitions.js";
import { type ToolName, toolNames } from "../src/tools/names.js";
import { isImplementedOperation, operationDefinitions } from "../src/tools/operations.js";
import { maxProjectionPathLength, maxProjectionPaths } from "../src/tools/schemas/projection.js";
import { describePayloadPaths, payloadInventory } from "../src/tools/schemas/publish-results.js";
import {
  assertWellFormed,
  declaredKeywordPaths,
  declaredPropertyValues,
  publishedPropertyNames,
  schemaFailures,
  variantLines,
} from "./support/json-schema.js";
import { assertCleanProtocolStdout, spawnBuiltServer } from "./support/spawned-stdio.js";
import { sampleBranchInputs } from "./support/tool-context.js";

const sonarrApiKey = "sonarr-secret-key";

/**
 * The built server rejects startup without a complete instance pair, and the
 * reserved `.invalid` host guarantees that no request in this file can reach a
 * real instance.
 */
const configuredInstance = {
  SONARR_URL: "https://sonarr.example.invalid/sonarr",
  SONARR_API_KEY: sonarrApiKey,
};

function spawnServer(deadlineMs = 5_000) {
  return spawnBuiltServer(configuredInstance, deadlineMs);
}

interface PublishedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

interface ToolListResult {
  result?: { tools?: PublishedTool[] };
}

interface PublishedListing {
  readonly tools: readonly PublishedTool[];
  /** What the listing cost on the wire, framing included. */
  readonly bytes: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The bytes one response occupied on the wire, its newline delimiter included.
 *
 * Read off the raw stdout rather than re-serialized from the decoded message,
 * because the number this file pins is what a host actually receives. A
 * re-serialization would be measuring this test's own `JSON.stringify` instead
 * of the server's, and dropping the delimiter would measure the payload rather
 * than the message.
 */
function responseBytes(stdout: string, id: number): number {
  const line = stdout
    .split("\n")
    .find((candidate) => candidate !== "" && (JSON.parse(candidate) as { id?: number }).id === id);
  if (line === undefined) {
    throw new Error(`The spawned server sent no response for request ${id}`);
  }
  return Buffer.byteLength(`${line}\n`, "utf8");
}

async function readPublishedTools(): Promise<PublishedListing> {
  const child = spawnServer();
  try {
    await child.initializeSession(1, LATEST_PROTOCOL_VERSION);
    const listed = (await child.request(2, "tools/list")) as ToolListResult;
    await child.terminateGracefully();
    return {
      tools: listed.result?.tools ?? [],
      bytes: responseBytes(child.stdout, 2),
      stdout: child.stdout,
      stderr: child.stderr,
    };
  } finally {
    await child.forceCleanup().catch(() => undefined);
  }
}

let listing: Promise<PublishedListing> | undefined;

/**
 * The published tool definitions, exactly as a host receives them: read back
 * off the wire from a spawned server rather than converted in process, because
 * an in-process conversion is what hid an empty published schema behind a
 * passing suite.
 *
 * Read once and shared by every assertion in this file that is about the
 * listing. They all ask the same server the same question, so spawning it once
 * per assertion would only spend seconds proving the answer is stable.
 */
function publishedTools(): Promise<PublishedListing> {
  listing ??= readPublishedTools();
  return listing;
}

async function publishedInputSchemas(): Promise<ReadonlyMap<string, Record<string, unknown>>> {
  const { tools } = await publishedTools();
  return new Map(tools.map((tool) => [tool.name, tool.inputSchema ?? {}]));
}

/**
 * The combinators a host drops a tool for carrying at the root of its input
 * schema. All three, and the root only: the same host never inspects a
 * combinator nested under a property.
 */
const rootCombinators = ["anyOf", "oneOf", "allOf"] as const;

/** The property-key shape a host requires of a published schema, at any depth. */
const propertyKeyPattern = /^[a-zA-Z0-9_.-]{1,64}$/u;

/**
 * The most the published listing may cost on the wire, in bytes.
 *
 * Every session pays this before making a single call, so its size is part of
 * the contract rather than an implementation detail. The number is a recorded
 * measurement plus a margin, not a budget somebody chose: it was last read off
 * a spawned server at 54,865 bytes, with the length bounds stripped from every
 * published input schema and restated as one sentence in six of their
 * descriptions, and with the five collection queries each publishing the
 * projection argument and its own sentence describing it. It was re-measured
 * when the shared error vocabulary gained `not_found` and
 * `deployment_configuration`, and did not move: the published envelope carries
 * its errors unconstrained, so no code reaches the listing.
 *
 * Lidarr's reads raised it. Re-measured off a spawned server at 61,443 bytes,
 * up 6,588 from 54,855: 6,077 in `arr_library_query` (5,534 of them the six
 * music views' payload paths in its output documentation, 543 their inputs),
 * 419 in `arr_activity_query` (the album and track associations), 47 for the
 * metadata-profile domain, and 9 in each of five tools whose `application`
 * enumeration names Lidarr. `metadata_unavailable` added nothing, for the reason
 * above. A delay-profile entry's `delayMinutes`, which Lidarr's per-protocol
 * delay policy is observed through, then added 30 in `arr_config_observe`, for
 * 61,473 bytes.
 *
 * Lidarr's release searches, grab, and automatic searches raised it again.
 * Re-measured off a spawned server at 62,272 bytes, up 799 from 61,473: 455 in
 * `arr_release_search` (the album and artist targets and the Lidarr release
 * fields) and 344 in `arr_search_start` (the album and artist targets, and the
 * sentence saying Lidarr refuses a wanted-list search past the monitored set).
 *
 * Lidarr's import inspection raised it again. Re-measured off a spawned server
 * at 62,825 bytes, up 553, every byte of it in `arr_import_inspect`'s output
 * schema: each candidate's artist, album, release, and tracks, and the album
 * groups with their mixed mark and context rows. The ceiling is 63,400: that
 * measurement plus 575 bytes. Lidarr's album reprocess then added 236 in
 * `arr_import_inspect`'s input — the album, release, and track corrections —
 * for 63,061 bytes, which the ceiling still covers.
 *
 * Lidarr's writes to existing records raised it again. Re-measured off a
 * spawned server at 63,283 bytes, up 222 from 63,061, every byte of it in
 * `arr_library_change`: the metadata-profile pointer and new-album monitoring
 * published on `edit_media`, each with the sentence saying only Lidarr accepts
 * it. The ceiling stayed at 63,400, then 117 bytes over the measurement.
 *
 * Lidarr's artist and album adds raised it again. Re-measured off a spawned
 * server at 63,638 bytes, up 355 from 63,283, every byte of it in
 * `arr_library_change`'s `add_media`: the `latest` and `first` monitor
 * selections, the metadata-profile pointer, and new-album monitoring, each with
 * the sentence saying only Lidarr accepts it. The ceiling is 64,200: that
 * measurement plus 562 bytes.
 *
 * The margin is sized against what it has to catch. The cheapest way for the
 * bulk to come back is one tool publishing its payload schema again, and the
 * smallest of those is `arr_job_get`'s at 1,483 bytes — so a margin under that
 * cannot hide even the least expensive regression, while still leaving room for
 * a tool description or a few payload fields. The 562 bytes here are well
 * inside it.
 *
 * The number moves in both directions, and lowering it is as deliberate as
 * raising it: withdrawing a tool shrinks the listing, and a ceiling left at the
 * old measurement would keep the shape of a guard while admitting several times
 * the regression it was written to catch.
 */
const listingByteCeiling = 64_200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ToolCallResult {
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: {
      status?: string;
      errors?: Array<{ code?: string; remediation?: string }>;
      applications?: Array<{
        application: string;
        status: string;
        data?: { state?: string };
        error?: { code?: string; remediation?: string };
      }>;
    };
  };
}

describe("built stdio tool surface", () => {
  it("publishes the fourteen tools with their schemas and keeps stdout clean", async () => {
    const { tools, stdout, stderr } = await publishedTools();

    expect(tools.map((tool) => tool.name)).toEqual([...toolNames]);
    for (const tool of tools) {
      expect(tool.inputSchema?.type, tool.name).toBe("object");
      // A root combinator is not a style question. A host that filters tool
      // definitions drops the tool outright when it finds one, so publishing
      // alternatives at the root costs a caller the whole tool rather than
      // some of its detail — and the object root the protocol asks for is
      // satisfied at the same time as the combinator is present, which is how
      // thirteen tools passed the assertion above while being unusable.
      for (const combinator of rootCombinators) {
        expect(
          tool.inputSchema?.[combinator],
          `${tool.name} publishes a root ${combinator}`,
        ).toBeUndefined();
      }
      // Closed at the root as well: a caller reading the schema has to be
      // able to tell that a property it does not find there is one the tool
      // does not accept.
      expect(tool.inputSchema?.additionalProperties, tool.name).toBe(false);
      assertWellFormed(tool.inputSchema ?? {}, tool.name);
      // An object root satisfied on its own is what let every variant tool
      // publish `{"type":"object","properties":{}}`, so the arguments have to
      // be asserted here rather than beside this: a tool that publishes no
      // argument name tells a caller nothing it can send.
      const published = [...publishedPropertyNames(tool.inputSchema)];
      expect(published, `${tool.name} publishes no argument`).not.toHaveLength(0);
      expect(
        published.filter((key) => !propertyKeyPattern.test(key)),
        `${tool.name} property key shape`,
      ).toEqual([]);
      const discriminator = findToolDefinition(tool.name as ToolName)?.discriminator;
      if (discriminator !== undefined) {
        expect(published, tool.name).toContain(discriminator);
      }

      expect(tool.outputSchema?.type, tool.name).toBe("object");
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.annotations, tool.name).toBeDefined();
    }

    assertCleanProtocolStdout(stdout);
    expect(stderr).toBe("");
  });

  it("keeps the whole listing under its recorded byte ceiling", async () => {
    const { bytes } = await publishedTools();

    expect(bytes, `tools/list is ${bytes} bytes`).toBeLessThanOrEqual(listingByteCeiling);
  });

  it("says how long a library reference works where one is returned or searched with", async () => {
    const { tools } = await publishedTools();
    const description = (name: string) => tools.find((tool) => tool.name === name)?.description;
    const minutes = String(referenceLifetimes.media / 60_000);

    // The library query returns file references as well, under the same words.
    expect(referenceLifetimes.media_file).toBe(referenceLifetimes.media);
    expect(description("arr_library_query")).toContain(
      `Library references stop working after ${minutes} minutes and when this server restarts; then read the records again, parents first.`,
    );
    expect(description("arr_release_search")).toContain(
      `The library references it takes stop working after ${minutes} minutes and when this server restarts; then read the records again with arr_library_query, parents first.`,
    );
  });

  it("declares no string length bound in any published input schema", async () => {
    const published = await publishedInputSchemas();

    for (const [name, schema] of published) {
      // A host that compiles a published input schema into a decoding grammar
      // expands a bounded repeat once per admissible character, and the schema
      // it then cannot compile costs the caller the whole tool rather than the
      // bound. Read off the wire and at every depth, because the bound that
      // caused it was three levels down inside a variant.
      expect(declaredKeywordPaths(schema, "maxLength"), `${name} publishes a length bound`).toEqual(
        [],
      );
    }
  });

  it("publishes the projection's count bound and keeps its path-length bound in validation", async () => {
    const published = await publishedInputSchemas();

    // Derived from what each tool published rather than from a list: the
    // projection is declared once, on the shape every bounded collection query
    // spreads, so which tools offer it is a fact about that shape.
    const projecting = [...published].filter(([, schema]) => {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      return isRecord(properties.projection);
    });
    expect(
      projecting.map(([name]) => name),
      "tools accepting a projection",
    ).toEqual([
      "arr_library_query",
      "arr_activity_query",
      "arr_release_search",
      "arr_import_inspect",
      "arr_config_observe",
    ]);

    for (const [name, schema] of projecting) {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const projection = isRecord(properties.projection) ? properties.projection : {};
      // The count bound is the half 0017 keeps: an item count is the bound a
      // caller acts on, so it stays on the wire.
      expect(projection.maxItems, `${name} projection count bound`).toBe(maxProjectionPaths);
      expect(projection.minItems, `${name} projection minimum`).toBe(1);
      // The path-length bound is the half it strips, and this is where a caller
      // learns it instead. Both still validate — `tool-projection.test.ts`
      // sends a call past each of them and watches it be refused.
      expect(String(schema.description ?? ""), `${name} projection length bound`).toContain(
        `projection elements ${maxProjectionPathLength}`,
      );
      // The paths are described where a caller can act on them, which is what
      // makes a projection writable straight out of the listing.
      expect(String(projection.description ?? ""), `${name} projection description`).toContain(
        "applications[].data",
      );
    }
  });

  it("restates every bound it stripped in the published description", async () => {
    const published = await publishedInputSchemas();

    // Pinned by name for the two shapes a bound occurs in — a property of the
    // merged root, and a property of a nested object — because the stripped
    // schema no longer holds anything to derive them from. That is the whole
    // point of generating the sentence before stripping rather than after.
    expect(published.get("arr_library_query")?.description, "arr_library_query bounds").toContain(
      "Maximum lengths in characters, enforced but not published: cursor 512, projection " +
        "elements 64, term 200.",
    );
    expect(published.get("arr_import_inspect")?.description, "arr_import_inspect bounds").toContain(
      "Maximum lengths in characters, enforced but not published: cursor 512, projection " +
        "elements 64, mapping.quality 120, mapping.languages elements 60, " +
        "mapping.releaseGroup 120.",
    );

    // And nowhere does the sentence name a property the root does not publish,
    // which is what a path generated from the pre-strip shape could drift into
    // if the merge later renamed or dropped one.
    let restating = 0;
    for (const [name, schema] of published) {
      const stated = /^Maximum lengths in characters, enforced but not published: (.*)\.$/mu.exec(
        String(schema.description ?? ""),
      )?.[1];
      if (stated === undefined) {
        continue;
      }
      restating += 1;
      const entries = stated.split(", ");
      // Every entry ends in the length it states. This is what stops the check
      // below being satisfied by a capture that ran past the list and into
      // prose: a fragment of a sentence has no number at the end of it, where
      // every real entry does. Anything appended to this line — a note, a
      // second sentence — fails here rather than quietly being split on ", "
      // and mined for property names.
      expect(
        entries.filter((entry) => !/ \d+$/u.test(entry)),
        `${name} states a bound entry that does not end in a length`,
      ).toEqual([]);
      const roots = entries.map((entry) => entry.split(" ")[0]?.split(".")[0] ?? "");
      const declared = publishedPropertyNames(schema);
      expect(
        roots.filter((property) => !declared.has(property)),
        `${name} names a bound on a property it does not publish`,
      ).toEqual([]);
    }

    // A loop is only a check if it ran. Skipping a tool whose description
    // carries no sentence is correct — eight of them declare no bound — but a
    // capture that stopped matching would skip all fourteen and assert nothing,
    // which is the shape of guard that agrees with the defect it exists to
    // catch.
    expect(restating, "tools restating a stripped bound").toBe(6);
  });

  it("publishes no variant the operation registry refuses unconditionally", async () => {
    const published = await publishedInputSchemas();
    const unimplemented = operationDefinitions.filter(
      (operation) => !isImplementedOperation(operation),
    );

    for (const name of toolNames) {
      const schema = published.get(name) ?? {};
      const discriminator = findToolDefinition(name)?.discriminator;
      const advertised =
        discriminator === undefined ? [] : declaredPropertyValues(schema, discriminator);

      // Checked against the registry rather than a list somebody maintains, so
      // a future unimplemented operation fails here the moment it is
      // registered. A tool with no discriminator has no variant to withhold, so
      // an unimplemented operation behind one condemns the whole tool.
      const refused = unimplemented
        .filter((operation) => operation.tool === name)
        .filter(
          (operation) => operation.variant === undefined || advertised.includes(operation.variant),
        )
        .map((operation) => operation.id);
      expect(refused, `${name} publishes an intent the server always refuses`).toEqual([]);
    }
  });

  it("publishes a broadened envelope carrying each payload's generated paths", async () => {
    const { tools } = await publishedTools();

    for (const tool of tools) {
      const schema = tool.outputSchema ?? {};
      assertWellFormed(schema, `${tool.name} output`);
      // Open at the root, so `mutation` — which every mutation tool returns
      // and this schema does not declare — stays valid for a host that checks
      // structured content against what was published.
      expect(schema.additionalProperties, `${tool.name} closed output root`).not.toBe(false);

      const outcomes = isRecord(schema.properties) ? schema.properties.applications : undefined;
      const outcome = isRecord(outcomes) && isRecord(outcomes.items) ? outcomes.items : {};
      const declared = isRecord(outcome.properties) ? outcome.properties : {};
      // Where `data` sits is the one thing below the root that is published,
      // because a path into a payload is written relative to it.
      expect(Object.keys(declared), `${tool.name} outcome`).toEqual(["data"]);
      // And nothing below it: the payload's fields are the generated prose.
      expect(declared.data, `${tool.name} data`).toEqual({});

      // The inventory a caller reads is the one this process generates, so
      // what is advertised and what a projection will resolve cannot be two
      // different things.
      const definition = findToolDefinition(tool.name as ToolName);
      const inventory =
        definition === undefined ? undefined : payloadInventory(definition.outputSchema);
      expect(schema.description, `${tool.name} inventory`).toBe(
        inventory === undefined ? undefined : describePayloadPaths(inventory),
      );
    }
  });

  it("publishes a schema that admits every variant each tool accepts and refuses what it rejects", async () => {
    const published = await publishedInputSchemas();

    for (const name of toolNames) {
      const schema = published.get(name);
      expect(schema, name).toBeDefined();
      if (schema === undefined) {
        continue;
      }
      const definition = findToolDefinition(name);
      expect(definition, name).toBeDefined();

      const discriminator = definition?.discriminator;
      if (discriminator !== undefined) {
        // The variant is the half that never reached the wire. A published
        // schema carrying no alternative admits any value here. Asserted once
        // per tool rather than once per branch: the claim is about the value
        // set the root publishes for one property, which is the same set
        // whichever form the rest of the object came from.
        const undeclaredVariant = {
          ...sampleBranchInputs[name][0],
          [discriminator]: "not_a_variant",
        };
        expect(schemaFailures(schema, undeclaredVariant), `${name} undeclared variant`).not.toEqual(
          [],
        );
      }

      for (const branch of sampleBranchInputs[name]) {
        // One variant per entry, rather than one sample per tool: a flat
        // published root no longer names the variants, so whether it admits
        // what the tool accepts is a question about each of them separately.
        const accepted = structuredClone(branch) as Record<string, unknown>;
        const where = `${name} ${JSON.stringify(accepted)}`;
        expect(schemaFailures(schema, accepted), `${where} published`).toEqual([]);
        // Both directions of the same claim. The published schema being looser
        // than validation is the accepted trade-off; being looser in a way that
        // admits something validation refuses would make it a false contract.
        expect(definition?.inputSchema.safeParse(accepted).success, `${where} validated`).toBe(
          true,
        );

        // The same object with one property the tool does not declare. The tool
        // refuses it at runtime, so a published schema that admits it would tell
        // a host something untrue about the call.
        const rejected = { ...accepted, unexpectedProperty: "value" };
        expect(schemaFailures(schema, rejected), `${where} unknown property`).not.toEqual([]);
      }
    }
  });

  it("carries a sample for every variant the published schema declares", async () => {
    const published = await publishedInputSchemas();

    for (const name of toolNames) {
      const schema = published.get(name);
      const properties = isRecord(schema?.properties) ? schema.properties : {};
      const branches = sampleBranchInputs[name];
      const discriminator = findToolDefinition(name)?.discriminator;

      if (discriminator !== undefined) {
        // The set the samples exercise against the set the schema advertises.
        // Without this the table above is a list somebody has to remember to
        // extend, and the variant nobody extends it for is the one that goes
        // unchecked.
        const sampled = branches
          .map((branch) => branch[discriminator])
          .filter((value) => value !== undefined);
        expect([...new Set(sampled)].sort(), `${name} sampled variants`).toEqual(
          [...declaredPropertyValues(schema ?? {}, discriminator)].sort(),
        );
      }

      // A tool that publishes `plan` accepts the apply-from-plan form, which
      // carries no discriminator value and so is invisible to the check above.
      // Exactly one, because two would mean a form was counted twice; at least
      // one direct form beside it, because a tool whose only sample is the plan
      // reference exercises none of its intents.
      if ("plan" in properties) {
        expect(
          branches.filter((branch) => "plan" in branch),
          `${name} plan-reference samples`,
        ).toHaveLength(1);
        expect(
          branches.filter((branch) => !("plan" in branch)).length,
          `${name} direct-form samples`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it("documents every variant it merged away in the published description", async () => {
    const published = await publishedInputSchemas();

    for (const name of toolNames) {
      const schema = published.get(name);
      const properties = isRecord(schema?.properties) ? schema.properties : {};
      const branches = sampleBranchInputs[name];
      const discriminator = findToolDefinition(name)?.discriminator;

      // A tool with one form merged nothing away and has nothing to recover.
      if (branches.length < 2) {
        expect(schema?.description, `${name} documents a variant it does not have`).toBeUndefined();
        continue;
      }

      const description = schema?.description;
      expect(typeof description, `${name} description`).toBe("string");
      if (typeof description !== "string") {
        continue;
      }
      // The one thing a flat root cannot say for itself, and the reason the
      // rest of the description is not merely helpful: the published properties
      // are the union of the forms, so a caller has to be told not to combine
      // two of them.
      expect(description, name).toContain(
        "Supply exactly one of these forms in full; do not combine properties from two forms.",
      );

      const lines = variantLines(schema ?? {}, discriminator);
      expect(lines.length, `${name} documented forms`).toBeGreaterThan(0);

      if (discriminator !== undefined) {
        // Every advertised value is reachable from the prose, so a caller
        // reading the enum can always find the form that goes with it.
        const documented = new Set(lines.flatMap((line) => line.values));
        expect([...documented].sort(), `${name} documented variants`).toEqual(
          [...declaredPropertyValues(schema ?? {}, discriminator)].sort(),
        );
      }

      // Every published property is attributed to at least one form, and every
      // name the prose uses is a property the root really publishes. The root
      // properties are the union of the forms', so these two sets are the same
      // set — which makes this the check that a form's optional arguments are
      // documented too, something minimal per-branch samples cannot show.
      expect([...new Set(lines.flatMap((line) => [...line.names]))].sort(), name).toEqual(
        Object.keys(properties).sort(),
      );

      for (const branch of branches) {
        const argumentNames = Object.keys(branch);
        const value = discriminator === undefined ? undefined : branch[discriminator];
        const line =
          value === undefined
            ? lines.find((candidate) => argumentNames.every((key) => candidate.names.has(key)))
            : lines.find((candidate) => candidate.values.includes(value as string));
        expect(line, `${name} ${JSON.stringify(branch)} has no documented form`).toBeDefined();
        // Every argument this variant is accepted with is named on its own
        // line, so what a form needs is readable without sending a call and
        // reading the rejection.
        expect([...(line?.names ?? [])], `${name} ${JSON.stringify(branch)}`).toEqual(
          expect.arrayContaining(argumentNames),
        );
      }

      if ("plan" in properties) {
        // The replacement for the published-schema assertion that used to live
        // in the arr_library_change stdio suite: a plan reference replaces the
        // intent rather than accompanying it, and a flat root publishes both as
        // independent optional properties, so the prose is now the only place
        // that says so.
        const planLines = lines.filter((line) => line.required.has("plan"));
        expect(planLines, `${name} plan-reference form`).toHaveLength(1);
        if (discriminator !== undefined) {
          expect(planLines[0]?.names.has(discriminator), `${name} plan-reference form`).toBe(false);
        }
      }
    }

    // Pinned by name, and the only expectation here that is: the narrowest
    // correlation the merge discards, and the one no derived check above can
    // make. `arr_activity_change`'s two intents name the same arguments and
    // differ only in the kind of reference `records` takes, so the reference
    // annotation is the whole of what tells them apart. Lose it — by the
    // published pattern drifting out from under the reverse lookup that
    // produces it, say — and the two signatures become identical, the forms
    // collapse onto one line, and the distinction disappears from the published
    // documentation rather than failing anywhere.
    const recordAnnotations = String(published.get("arr_activity_change")?.description ?? "")
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .map((line) => /\brecords=([^,;]+)/u.exec(line)?.[1])
      .filter((annotation): annotation is string => annotation !== undefined);
    expect(new Set(recordAnnotations).size, "arr_activity_change records annotations").toBe(2);
  });

  it("documents the wanted search as naming the one application it mutates", async () => {
    const published = await publishedInputSchemas();
    const schema = published.get("arr_search_start") ?? {};
    const lines = variantLines(schema, "target");

    // The two wanted targets take the same arguments, so they document as one
    // form; finding it by discriminator value rather than by position is what
    // keeps this reading the server's own prose.
    const wanted = lines.filter((line) =>
      line.values.some((value) => value === "missing" || value === "cutoff_unmet"),
    );
    expect(wanted).toHaveLength(1);
    expect([...(wanted[0]?.values ?? [])].sort()).toEqual(["cutoff_unmet", "missing"]);

    // Required rather than optional, and named in the singular. Both halves are
    // generated from the union that validates — the first from the form's own
    // required list, the second from the property it declares — so what the
    // documentation states and what the tool accepts cannot come apart. This is
    // what a caller could previously learn only by making the call the
    // documentation described and being refused.
    expect(wanted[0]?.required.has("application"), "wanted search names its application").toBe(
      true,
    );
    expect(wanted[0]?.names.has("applications"), "wanted search takes no application list").toBe(
      false,
    );

    // And the property itself admits one application rather than a list bounded
    // at one, so a second is unstatable rather than merely refused.
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const application = isRecord(properties.application) ? properties.application : {};
    expect(application.type).toBe("string");
    // The declared media application set, which this enumeration is derived
    // from; the wanted search's own support list is what refuses Lidarr.
    expect(application.enum).toEqual(["sonarr", "radarr", "lidarr"]);
  });

  it("returns the unsupported_capability error without contacting an instance", async () => {
    const child = spawnServer();

    try {
      await child.initializeSession(1, LATEST_PROTOCOL_VERSION);
      const called = (await child.request(2, "tools/call", {
        name: "arr_library_query",
        arguments: { view: "movies", applications: ["sonarr"] },
      })) as ToolCallResult;

      expect(called.result?.isError).toBe(true);
      expect(called.result?.structuredContent?.status).toBe("error");
      const outcomes = called.result?.structuredContent?.applications ?? [];
      expect(outcomes.map((outcome) => [outcome.application, outcome.error?.code])).toEqual([
        ["sonarr", "unsupported_capability"],
      ]);
      expect(outcomes[0]?.error?.remediation).toBeTruthy();
      expect(called.result?.content?.[0]?.type).toBe("text");

      await child.terminateGracefully();
      assertCleanProtocolStdout(child.stdout);
      expect(child.stderr).toBe("");
      expect(child.stdout).not.toContain(sonarrApiKey);
    } finally {
      await child.forceCleanup().catch(() => undefined);
    }
  });

  it("answers both job tools locally with clean stdout and no upstream request", async () => {
    const child = spawnServer();

    try {
      await child.initializeSession(1, LATEST_PROTOCOL_VERSION);
      // A freshly started server holds no job, so a syntactically valid
      // reference is by definition one this process never issued. Answering it
      // is entirely process-local: nothing is probed, and the envelope still
      // conforms to the tool's published output schema.
      const read = (await child.request(2, "tools/call", {
        name: "arr_job_get",
        arguments: { job: "job_00000001" },
      })) as ToolCallResult;
      const cancelled = (await child.request(3, "tools/call", {
        name: "arr_job_cancel",
        arguments: { mode: "apply", job: "job_00000001" },
      })) as ToolCallResult;

      for (const called of [read, cancelled]) {
        expect(called.result?.isError).toBe(true);
        expect(called.result?.structuredContent?.status).toBe("error");
        expect(called.result?.structuredContent?.errors?.map((error) => error.code)).toEqual([
          "stale_reference",
        ]);
        expect(called.result?.structuredContent?.errors?.[0]?.remediation).toBeTruthy();
        expect(called.result?.content?.[0]?.type).toBe("text");
      }

      await child.terminateGracefully();
      assertCleanProtocolStdout(child.stdout);
      expect(child.stderr).toBe("");
      expect(child.stdout).not.toContain(sonarrApiKey);
    } finally {
      await child.forceCleanup().catch(() => undefined);
    }
  });

  it("answers arr_capabilities with structured content for every application", async () => {
    const child = spawnServer(20_000);

    try {
      await child.initializeSession(1, LATEST_PROTOCOL_VERSION);
      // Only Sonarr is configured and its reserved `.invalid` host cannot
      // resolve, so the report is deterministic: one unreachable instance and
      // three unconfigured ones, with the whole result still succeeding.
      const called = (await child.request(2, "tools/call", {
        name: "arr_capabilities",
        arguments: {},
      })) as ToolCallResult;

      expect(called.result?.isError).toBe(false);
      expect(called.result?.structuredContent?.status).toBe("ok");
      expect(
        (called.result?.structuredContent?.applications ?? []).map((outcome) => [
          outcome.application,
          outcome.status,
          outcome.data?.state,
        ]),
      ).toEqual([
        ["sonarr", "ok", "unavailable"],
        ["radarr", "ok", "unconfigured"],
        ["lidarr", "ok", "unconfigured"],
        ["prowlarr", "ok", "unconfigured"],
      ]);
      // The summary has to agree with the structured half. Asserting only that
      // it mentions the tool name is what let it claim "sonarr ok" while the
      // report beside it said the instance was unreachable.
      expect(called.result?.content?.[0]?.text).toBe(
        "arr_capabilities: no application available; sonarr unavailable, radarr unconfigured, lidarr unconfigured, prowlarr unconfigured",
      );

      await child.terminateGracefully();
      assertCleanProtocolStdout(child.stdout);
      expect(child.stderr).toBe("");
      expect(child.stdout).not.toContain(sonarrApiKey);
      expect(child.stdout).not.toContain("sonarr.example.invalid");
    } finally {
      await child.forceCleanup().catch(() => undefined);
    }
  }, 30_000);
});
