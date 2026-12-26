import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as z4mini from "zod/v4-mini";
import { applicationIds } from "../src/applications.js";
import { findToolDefinition, toolDefinitions } from "../src/tools/definitions.js";
import { toolNames } from "../src/tools/names.js";
import { operationDefinitions } from "../src/tools/operations.js";
import { maxMutationApplications } from "../src/tools/results.js";
import {
  defaultPageSize,
  isReferenceProperty,
  maxBulkItems,
  maxPageSize,
  referenceKinds,
  referencePattern,
  referenceProperties,
} from "../src/tools/schemas/common.js";
import { objectInput, variantUnion } from "../src/tools/schemas/publish.js";
import {
  declaredKeywordPaths,
  declaredPropertyValues,
  fixedValues,
  publishedPropertyNames,
  variantLines,
} from "./support/json-schema.js";
import { sampleBranchInputs, sampleReferences, sampleToolInputs } from "./support/tool-context.js";

/**
 * One schema as the JSON Schema a host receives, converted through the mini
 * build the server SDK itself uses. Shared by every assertion here that reads a
 * published input, so none of them can be measuring a different conversion than
 * the others.
 */
function publishedInput(schema: z.ZodType): Record<string, unknown> {
  return z4mini.toJSONSchema(schema as never, {
    target: "draft-7",
    io: "input",
  }) as unknown as Record<string, unknown>;
}

function inputJsonSchema(name: (typeof toolNames)[number]): Record<string, unknown> {
  const definition = findToolDefinition(name);
  if (definition === undefined) {
    throw new Error(`Missing definition for ${name}`);
  }
  return publishedInput(definition.inputSchema);
}

function parseInput(name: (typeof toolNames)[number], value: unknown) {
  const definition = findToolDefinition(name);
  if (definition === undefined) {
    throw new Error(`Missing definition for ${name}`);
  }
  return definition.inputSchema.safeParse(value);
}

function sampleFor(name: (typeof toolNames)[number]): Record<string, unknown> {
  return structuredClone(sampleToolInputs[name]);
}

/** Property names that would reintroduce a dispatcher through the back door. */
const forbiddenPropertyNames = [
  "path",
  "folderPath",
  "outputPath",
  "downloadUrl",
  "magnetUrl",
  "guid",
  "commandName",
  "command",
  "endpoint",
  "url",
  "baseUrl",
  "apiKey",
  "operation",
  "operationId",
  "method",
];

const referencePatterns = new Set(referenceKinds.map(referencePattern));

function isReferenceNode(node: unknown): boolean {
  if (typeof node !== "object" || node === null) {
    return false;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.pattern === "string" && referencePatterns.has(record.pattern)) {
    return true;
  }
  return (
    isReferenceNode(record.items) || (record.anyOf as unknown[])?.some(isReferenceNode) === true
  );
}

/**
 * Collects the property names whose published schema is a reference.
 *
 * Derived from the JSON Schema a host actually receives rather than from the
 * Zod source, so the dispatcher's allowlist is checked against the contract
 * instead of against the code that produced it.
 */
function collectReferencePropertyNames(node: unknown, found: Set<string>): void {
  if (Array.isArray(node)) {
    for (const child of node) {
      collectReferencePropertyNames(child, found);
    }
    return;
  }
  if (typeof node !== "object" || node === null) {
    return;
  }
  const record = node as Record<string, unknown>;
  const properties = record.properties;
  if (typeof properties === "object" && properties !== null) {
    for (const [key, value] of Object.entries(properties)) {
      if (isReferenceNode(value)) {
        found.add(key);
      }
    }
  }
  for (const value of Object.values(record)) {
    collectReferencePropertyNames(value, found);
  }
}

/**
 * The two properties a caller names applications in.
 *
 * They are what `readApplications` in `src/tools/definitions.ts` reads to decide
 * which instances a call targets. Writing them here rather than importing a
 * reader is safe because of the second assertion below, which checks that no
 * published schema names an application selection under a third spelling — so a
 * property this list misses fails rather than going unguarded.
 */
const applicationSelectionProperties = ["applications", "application"] as const;

/**
 * How many applications one published node admits at once.
 *
 * An array admits as many as its own ceiling allows, and one without a ceiling
 * admits every application there is; a single value admits one. A node that is
 * neither throws rather than answering, because a selection whose shape this
 * cannot count is one the assertion below would silently stop checking.
 *
 * A union answers with its widest alternative, and refuses a union it cannot
 * read: an empty `anyOf` would otherwise reduce to `-Infinity` and an
 * alternative that is not a schema object cannot be counted at all — either one
 * compares as under any ceiling, so the guard would report success over a
 * selection it never looked at.
 */
function admittedApplications(node: Record<string, unknown>): number {
  if (Array.isArray(node.anyOf)) {
    if (node.anyOf.length === 0) {
      throw new Error("An application selection published as an empty anyOf cannot be counted");
    }
    return Math.max(
      ...node.anyOf.map((alternative) => {
        if (typeof alternative !== "object" || alternative === null || Array.isArray(alternative)) {
          throw new Error(
            `An anyOf alternative published as ${JSON.stringify(alternative)} cannot be counted`,
          );
        }
        return admittedApplications(alternative as Record<string, unknown>);
      }),
    );
  }
  if (node.type === "array") {
    return typeof node.maxItems === "number" ? node.maxItems : Number.POSITIVE_INFINITY;
  }
  if (node.type === "string") {
    return 1;
  }
  throw new Error(
    `An application selection published as ${JSON.stringify(node.type ?? null)} cannot be counted`,
  );
}

/**
 * How many applications a published node's own default names, or none where it
 * publishes no default.
 *
 * A default is caller data rather than a schema, so nothing about the node's
 * shape constrains it: a property bounded at one application can still publish
 * a default naming two, and a caller that omits the argument then gets the
 * selection the schema said was accepted.
 *
 * Only the two shapes a selection takes can be counted — a list of application
 * ids, or one id. Any other default throws rather than being read as a single
 * application, because counting `null` or an object as one would report a
 * default this cannot see as being within the ceiling.
 */
function defaultApplications(node: Record<string, unknown>): number {
  const declared = node.default;
  if (declared === undefined) {
    return 0;
  }
  if (Array.isArray(declared)) {
    return declared.length;
  }
  if (typeof declared === "string") {
    return 1;
  }
  throw new Error(
    `An application selection defaulting to ${JSON.stringify(declared ?? null)} cannot be counted`,
  );
}

/**
 * Whether a published node's whole accepted set is applications.
 *
 * Read off the elements where the node has them, so a selection is recognized
 * whichever of the two shapes it takes.
 */
function namesApplications(node: Record<string, unknown>): boolean {
  const items = node.items;
  const values = fixedValues(
    typeof items === "object" && items !== null ? (items as Record<string, unknown>) : node,
  );
  return (
    values.length > 0 &&
    values.every((value) => (applicationIds as readonly string[]).includes(value))
  );
}

/**
 * The keywords whose value is caller data rather than a nested schema.
 *
 * The same exclusion `declaredKeywordPaths` makes, for the same reason: a
 * `default` may be an arbitrary object, and descending into one would read a
 * defaulted *value's* fields as a schema's properties — so a default that
 * happened to hold an `application` field would be swept as though a tool
 * published one.
 */
const dataKeywords = new Set(["const", "default", "enum", "examples"]);

/** Every property a published schema declares, named beside its own node. */
function collectDeclaredProperties(
  node: unknown,
  found: Array<readonly [string, Record<string, unknown>]> = [],
): Array<readonly [string, Record<string, unknown>]> {
  if (Array.isArray(node)) {
    for (const entry of node) {
      collectDeclaredProperties(entry, found);
    }
    return found;
  }
  if (typeof node !== "object" || node === null) {
    return found;
  }
  const record = node as Record<string, unknown>;
  const properties = record.properties;
  if (typeof properties === "object" && properties !== null) {
    for (const [name, declared] of Object.entries(properties as Record<string, unknown>)) {
      if (typeof declared === "object" && declared !== null) {
        found.push([name, declared as Record<string, unknown>]);
      }
    }
  }
  for (const [keyword, value] of Object.entries(record)) {
    if (!dataKeywords.has(keyword)) {
      collectDeclaredProperties(value, found);
    }
  }
  return found;
}

describe("published tool surface", () => {
  it("publishes exactly the fourteen contracted tools", () => {
    expect(toolDefinitions.map((definition) => definition.name)).toEqual([...toolNames]);
    expect(toolNames).toHaveLength(14);
  });

  it("declares an object-rooted input schema and an output schema for every tool", () => {
    for (const definition of toolDefinitions) {
      const schema = inputJsonSchema(definition.name);
      expect(schema.type, `${definition.name} input root type`).toBe("object");

      const output = z4mini.toJSONSchema(definition.outputSchema as never, {
        target: "draft-7",
        io: "output",
      }) as unknown as Record<string, unknown>;
      expect(output.type, `${definition.name} output root type`).toBe("object");
      expect(output.additionalProperties, `${definition.name} output`).toBe(false);
    }
  });

  it("accepts its minimal sample arguments", () => {
    for (const name of toolNames) {
      expect(parseInput(name, sampleFor(name)).success, name).toBe(true);
    }
  });

  it("rejects an unknown property on every tool", () => {
    for (const name of toolNames) {
      const withExtra = { ...sampleFor(name), unexpectedProperty: "value" };
      expect(parseInput(name, withExtra).success, name).toBe(false);
    }
  });

  it("rejects an undeclared variant", () => {
    for (const definition of toolDefinitions) {
      const discriminator = definition.discriminator;
      if (discriminator === undefined) {
        continue;
      }
      const withBadVariant = { ...sampleFor(definition.name), [discriminator]: "not_a_variant" };
      expect(parseInput(definition.name, withBadVariant).success, definition.name).toBe(false);
    }
  });

  it("never accepts an internal operation identifier as a variant", () => {
    for (const definition of toolDefinitions) {
      const discriminator = definition.discriminator;
      if (discriminator === undefined) {
        continue;
      }
      for (const operation of operationDefinitions) {
        const attempt = { ...sampleFor(definition.name), [discriminator]: operation.id };
        expect(parseInput(definition.name, attempt).success, operation.id).toBe(false);
      }
    }
  });

  it("exposes no endpoint, path, command, credential, or operation-name property", () => {
    for (const definition of toolDefinitions) {
      const found = publishedPropertyNames(inputJsonSchema(definition.name));
      for (const forbidden of forbiddenPropertyNames) {
        expect(found.has(forbidden), `${definition.name} exposes ${forbidden}`).toBe(false);
      }
    }
  });

  it("bounds every collection query with a default and a hard maximum page size", () => {
    const collectionSamples = [
      ["arr_library_query", { view: "series" }],
      ["arr_activity_query", { view: "history" }],
      ["arr_config_observe", { domain: "tags" }],
      ["arr_release_search", { target: "prowlarr_aggregate", term: "example" }],
      ["arr_import_inspect", { source: "queue_item", queue: sampleReferences.queue }],
    ] as const;

    for (const [name, base] of collectionSamples) {
      const defaulted = parseInput(name, { ...base });
      expect(defaulted.success, name).toBe(true);
      expect(
        (defaulted.success ? defaulted.data : undefined) as { pageSize: number },
      ).toMatchObject({ pageSize: defaultPageSize, detail: "summary" });

      expect(parseInput(name, { ...base, pageSize: maxPageSize }).success, name).toBe(true);
      expect(parseInput(name, { ...base, pageSize: maxPageSize + 1 }).success, name).toBe(false);
      expect(parseInput(name, { ...base, pageSize: 0 }).success, name).toBe(false);
      expect(parseInput(name, { ...base, pageSize: 1.5 }).success, name).toBe(false);
      expect(parseInput(name, { ...base, detail: "everything" }).success, name).toBe(false);
    }
  });

  it("bounds bulk mutations to a reviewable number of references", () => {
    const references = Array.from(
      { length: maxBulkItems },
      (_, index) => `que_${String(index).padStart(8, "0")}`,
    );

    expect(
      parseInput("arr_queue_resolve", {
        intent: "ignore_tracking",
        mode: "apply",
        items: references,
      }).success,
    ).toBe(true);
    expect(
      parseInput("arr_queue_resolve", {
        intent: "ignore_tracking",
        mode: "apply",
        items: [...references, "que_99999999"],
      }).success,
    ).toBe(false);
    expect(
      parseInput("arr_queue_resolve", { intent: "ignore_tracking", mode: "apply", items: [] })
        .success,
    ).toBe(false);
  });

  it("admits no application selection a mutation could not target", () => {
    // The class rather than the two variants that prompted it: a published
    // schema that advertises a selection the dispatcher refuses for naming more
    // than one instance is the defect, and naming the tools it is known to
    // affect today would pass while the next mutation to publish one repeated
    // it. Read tools are deliberately absent — fanning a query across instances
    // is correct, and only a mutation carries the one plan, job, and receipt
    // that make a second target unreportable.
    //
    // Two halves, because the spec rule has two: a selection must not admit more
    // than one application, and a schema whose default resolves to more than one
    // must not publish that default as accepted. Checking the ceiling alone
    // would pass a selection capped at one but left optional — which is half of
    // the very defect this guard exists for, since omitting it falls through to
    // every application the operation declares.
    const swept: string[] = [];
    const isSelection = (name: string): boolean =>
      (applicationSelectionProperties as readonly string[]).includes(name);

    // Which tools mutate is read off the annotations they publish rather than
    // off a test fixture: that declaration is the same one a host reads to
    // decide whether a call changes anything.
    //
    // But an annotation is a tool's own claim about itself, so the sweep would
    // be one copied line from covering nothing: a mutation that declared
    // `readOnlyHint: true` would drop out of the loop below while still
    // publishing `mode` and a selection, and nothing else here would notice —
    // the completeness assertion reads only the spelling of selection
    // properties, and the anchors at the end name only the tools that exist
    // today, so a new tool has none to fail. Tying the claim to `mode` is what
    // closes that: the plan/apply choice is a property only a write has, it is
    // published in the schema rather than asserted beside it, and a tool cannot
    // drop it to escape the sweep without ceasing to be reachable as a
    // mutation at all.
    const namesMode = (name: (typeof toolNames)[number]): boolean =>
      collectDeclaredProperties(inputJsonSchema(name)).some(([property]) => property === "mode");
    expect(
      toolDefinitions
        .filter((candidate) => candidate.annotations.readOnlyHint === false)
        .map((candidate) => candidate.name)
        .sort(),
    ).toEqual(
      toolDefinitions
        .filter((candidate) => namesMode(candidate.name))
        .map((candidate) => candidate.name)
        .sort(),
    );

    for (const definition of toolDefinitions.filter(
      (candidate) => candidate.annotations.readOnlyHint === false,
    )) {
      const schema = inputJsonSchema(definition.name);

      for (const [property, node] of collectDeclaredProperties(schema)) {
        if (!isSelection(property)) {
          continue;
        }
        swept.push(`${definition.name}.${property}`);
        expect(
          admittedApplications(node),
          `${definition.name} publishes ${property}`,
        ).toBeLessThanOrEqual(maxMutationApplications);
        // A default is a value rather than a schema, so the ceiling above says
        // nothing about it: a property capped at one could still publish a
        // default naming both.
        expect(
          defaultApplications(node),
          `${definition.name} defaults ${property}`,
        ).toBeLessThanOrEqual(maxMutationApplications);
      }

      // The other half, read from the generated documentation, because a flat
      // published root cannot say it: its `required` list is the intersection
      // across forms, so a property required by one form and absent from
      // another is optional at the root. Which form requires what survives only
      // in the prose generated from the same union that validates.
      for (const line of variantLines(schema, definition.discriminator)) {
        for (const property of [...line.names].filter(isSelection)) {
          swept.push(`${definition.name}.${property} required`);
          expect(
            line.required.has(property),
            `${definition.name} form ${line.values.join("|")} leaves ${property} optional`,
          ).toBe(true);
        }
      }
    }

    // The sweep found the selections it is meant to be checking, in both halves.
    // Without this the assertions above would pass just as happily over nothing
    // at all.
    expect(swept).toContain("arr_search_start.application");
    expect(swept).toContain("arr_search_start.application required");
    expect(swept).toContain("arr_library_change.application");
    expect(swept).toContain("arr_library_change.application required");
  });

  it("refuses to count an application selection it cannot read", () => {
    // What keeps the sweep above from passing over a selection it never
    // understood. Both counters answer with a number the sweep compares against
    // a ceiling, so any shape they cannot read has to throw rather than return
    // one: a sentinel that happens to compare as under the ceiling reports
    // success over exactly the defect the sweep exists to catch.
    // Each message is asserted rather than only the throw, so a refusal has to
    // come from the reason under test and not from a later one it fell through
    // to — or from a bare TypeError on the way.
    expect(() => admittedApplications({ anyOf: [] })).toThrow(/empty anyOf cannot be counted/);
    expect(() => admittedApplications({ anyOf: ["sonarr"] })).toThrow(
      /anyOf alternative published as "sonarr"/,
    );
    expect(() => admittedApplications({ anyOf: [null] })).toThrow(
      /anyOf alternative published as null/,
    );
    expect(() => admittedApplications({ type: "object" })).toThrow(
      /selection published as "object" cannot be counted/,
    );

    expect(() => defaultApplications({ default: null })).toThrow(/cannot be counted/);
    expect(() => defaultApplications({ default: {} })).toThrow(/cannot be counted/);
    expect(() => defaultApplications({ default: 1 })).toThrow(/cannot be counted/);

    // And the shapes a selection really does take still count, so refusing
    // above has not cost the sweep the readings it is made of.
    expect(admittedApplications({ type: "string" })).toBe(1);
    expect(admittedApplications({ type: "array", maxItems: 2 })).toBe(2);
    expect(admittedApplications({ type: "array" })).toBe(Number.POSITIVE_INFINITY);
    expect(
      admittedApplications({ anyOf: [{ type: "string" }, { type: "array", maxItems: 3 }] }),
    ).toBe(3);
    expect(defaultApplications({})).toBe(0);
    expect(defaultApplications({ default: "sonarr" })).toBe(1);
    expect(defaultApplications({ default: ["sonarr", "radarr"] })).toBe(2);
  });

  it("counts every published application selection without refusing one", () => {
    // The counters throw on what they cannot read, so this says the published
    // surface is entirely readable to them today: every selection any tool
    // publishes — read tools included, since a read tool's selection is a
    // mutation's one rename away — answers with a real count rather than
    // tripping the refusals above.
    const counted: string[] = [];
    for (const definition of toolDefinitions) {
      for (const [property, node] of collectDeclaredProperties(inputJsonSchema(definition.name))) {
        if (!(applicationSelectionProperties as readonly string[]).includes(property)) {
          continue;
        }
        const admitted = admittedApplications(node);
        expect(admitted, `${definition.name} publishes ${property}`).toBeGreaterThanOrEqual(1);
        expect(Number.isNaN(admitted), `${definition.name} publishes ${property}`).toBe(false);
        expect(
          defaultApplications(node),
          `${definition.name} defaults ${property}`,
        ).toBeGreaterThanOrEqual(0);
        counted.push(`${definition.name}.${property}`);
      }
    }

    expect(counted.length).toBeGreaterThan(0);
  });

  it("names an application selection nothing but applications or application", () => {
    // What keeps the sweep above honest. It looks for two property names, so a
    // selection published under a third would go unchecked — and would also be
    // one the dispatcher never reads, since those two names are exactly what it
    // resolves a call's targets from.
    const named = new Set<string>();
    for (const definition of toolDefinitions) {
      for (const [name, node] of collectDeclaredProperties(inputJsonSchema(definition.name))) {
        if (namesApplications(node)) {
          named.add(name);
        }
      }
    }

    expect([...named].sort()).toEqual([...applicationSelectionProperties].sort());
  });

  it("requires an explicit mode on every mutation tool and rejects it on read tools", () => {
    for (const definition of toolDefinitions) {
      const sample = sampleFor(definition.name);
      const isMutation = "mode" in sample;
      if (isMutation) {
        const { mode: _mode, ...withoutMode } = sample;
        expect(parseInput(definition.name, withoutMode).success, definition.name).toBe(false);
        expect(
          parseInput(definition.name, { ...sample, mode: "plan" }).success,
          definition.name,
        ).toBe(true);
        expect(
          parseInput(definition.name, { ...sample, mode: "apply" }).success,
          definition.name,
        ).toBe(true);
        expect(
          parseInput(definition.name, { ...sample, mode: "force" }).success,
          definition.name,
        ).toBe(false);
      } else {
        expect(
          parseInput(definition.name, { ...sample, mode: "apply" }).success,
          definition.name,
        ).toBe(false);
      }
    }
  });

  it("binds every reference to its own kind", () => {
    expect(parseInput("arr_job_get", { job: sampleReferences.job }).success).toBe(true);
    expect(parseInput("arr_job_get", { job: sampleReferences.release }).success).toBe(false);
    expect(
      parseInput("arr_release_grab", { mode: "apply", releases: [sampleReferences.release] })
        .success,
    ).toBe(true);
    expect(
      parseInput("arr_release_grab", {
        mode: "apply",
        releases: [sampleReferences.importCandidate],
      }).success,
    ).toBe(false);
    expect(
      parseInput("arr_import_execute", {
        mode: "apply",
        candidates: [sampleReferences.release],
        importMode: "auto",
      }).success,
    ).toBe(false);
  });

  it("lists every reference-bearing property the dispatcher has to resolve", () => {
    const published = new Set<string>();
    for (const definition of toolDefinitions) {
      collectReferencePropertyNames(inputJsonSchema(definition.name), published);
    }

    // Equality in both directions: a property the schemas added but the
    // dispatcher does not know about would silently skip resolution, and a
    // property the dispatcher still lists after the schemas dropped it would be
    // dead policy nothing checks.
    expect([...published].sort()).toEqual([...referenceProperties].sort());
    for (const name of published) {
      expect(isReferenceProperty(name), name).toBe(true);
    }
  });

  it("requires the explicit choices the specifications call out", () => {
    expect(
      parseInput("arr_queue_resolve", {
        intent: "blocklist_and_remove",
        mode: "apply",
        items: [sampleReferences.queue],
      }).success,
    ).toBe(false);
    expect(
      parseInput("arr_queue_resolve", {
        intent: "blocklist_and_remove",
        mode: "apply",
        items: [sampleReferences.queue],
        replacementSearch: "suppress",
      }).success,
    ).toBe(true);

    const deleteMedia = {
      intent: "delete_media",
      mode: "apply",
      items: [sampleReferences.media],
      addImportListExclusion: false,
    };
    expect(parseInput("arr_library_change", deleteMedia).success).toBe(false);
    expect(parseInput("arr_library_change", { ...deleteMedia, deleteFiles: false }).success).toBe(
      true,
    );

    const addMedia = {
      intent: "add_media",
      mode: "apply",
      application: "sonarr",
      lookup: sampleReferences.media,
      rootFolder: sampleReferences.configuration,
      qualityProfile: sampleReferences.configuration,
      monitor: "all",
    };
    expect(parseInput("arr_library_change", addMedia).success).toBe(false);
    expect(parseInput("arr_library_change", { ...addMedia, searchOnAdd: false }).success).toBe(
      true,
    );
  });

  it("accepts a plan reference in place of a restated intent on every mutation tool", () => {
    const planApply = { mode: "apply", plan: sampleReferences.plan };
    const mutationTools = toolNames.filter((name) => "mode" in sampleToolInputs[name]);
    expect(mutationTools).toHaveLength(7);

    for (const name of mutationTools) {
      expect(parseInput(name, planApply).success, name).toBe(true);
      // Planning a plan reference has no meaning, so the form fixes the mode.
      expect(parseInput(name, { mode: "plan", plan: sampleReferences.plan }).success, name).toBe(
        false,
      );
      // A plan reference replaces the intent rather than accompanying it.
      expect(
        parseInput(name, { ...sampleFor(name), mode: "apply", plan: sampleReferences.plan })
          .success,
        name,
      ).toBe(false);
      expect(parseInput(name, { mode: "apply", plan: sampleReferences.job }).success, name).toBe(
        false,
      );
      // No tool accepts a transient secret any more, so the resupply form is
      // refused on every one of them rather than on all but the one that used
      // to declare it.
      expect(
        parseInput(name, { ...planApply, secrets: [{ name: "password", value: "resupplied" }] })
          .success,
        name,
      ).toBe(false);
    }
  });

  it("offers no plan-reference form on a read tool", () => {
    const readTools = toolNames.filter((name) => !("mode" in sampleToolInputs[name]));
    for (const name of readTools) {
      expect(parseInput(name, { mode: "apply", plan: sampleReferences.plan }).success, name).toBe(
        false,
      );
    }
  });
});

/**
 * Every issue message a rejected input produces, sorted.
 *
 * The whole list rather than a distinct set, so an issue that appears twice or
 * an extra one nobody asked for fails rather than collapsing into the expected
 * value; sorted rather than in Zod's own order, because what is pinned here is
 * the wording each mechanism produces and not the sequence it collects them in.
 * What is `added` to the value is what the test expects to be refused.
 */
function rejectionMessages(
  name: (typeof toolNames)[number],
  value: Record<string, unknown>,
  added: Record<string, unknown> = {},
): readonly string[] {
  const parsed = parseInput(name, { ...value, ...added });
  if (parsed.success) {
    throw new Error(`${name} accepted an input this test requires it to reject`);
  }
  return parsed.error.issues.map((issue) => issue.message).sort();
}

/** A `strictObject` refusing a key it does not declare. */
const unrecognizedKey = 'Unrecognized key: "unexpectedProperty"';

/**
 * A plain `z.union` reporting that no member matched. It is the same string
 * for most of what can go wrong inside the members, which is why the eight
 * mutation tools — whose intents are a discriminated union nested inside a
 * union with the plan-reference form — say this where the five read variant
 * tools name the discriminator or a missing property. Two things say more. Since
 * zod 4.6 a union whose members refuse the input only for keys they do not
 * declare reports those keys, as a single `strictObject` does. And where the
 * discriminator value picks a form, the arguments it needs are named after this.
 */
const noAlternativeMatched = "Invalid input";

/** What follows a message about arguments the form named by the call requires. */
const needs = (form: string, ...names: readonly string[]) =>
  ` (${form} needs ${names.map((name) => `"${name}"`).join(", ")})`;

/** A `strictObject` reporting a required string that was not supplied. */
const missingRequiredString = "Invalid input: expected string, received undefined";

/**
 * Zod's own wording for a string longer than its schema allows.
 *
 * Captured by running the cases below against the implementation as it stood
 * before the bound stopped being published, rather than written from what the
 * sanitized publication was expected to produce. The whole promise of removing
 * a length from the schema a host reads is that the refusal a caller reads is
 * untouched, and an expectation derived from the new code would assert that
 * promise against itself.
 */
function tooLong(maximum: number): string {
  return `Too big: expected string to have <=${maximum} characters`;
}

/** `z.discriminatedUnion` reporting a value outside its declared set. */
function discriminatorMismatch(variants: readonly string[]): string {
  return `Invalid discriminator value. Expected ${variants.map((variant) => `'${variant}'`).join(" | ")}`;
}

/**
 * The discriminator values a tool's published schema declares, in the order it
 * declares them.
 *
 * Harvested from the schema rather than written out so that adding a variant
 * extends this test instead of breaking it: the discriminator wording
 * enumerates the accepted set, and the set is not what these assertions are
 * about.
 */
function declaredVariantValues(name: (typeof toolNames)[number]): readonly string[] {
  const discriminator = findToolDefinition(name)?.discriminator;
  return discriminator === undefined
    ? []
    : declaredPropertyValues(inputJsonSchema(name), discriminator);
}

/**
 * A tool whose input is a union of a direct intent and the plan-reference form.
 * Those are the eight mutation tools, and the outer plain union is what decides
 * their rejection wording.
 */
function isPlanReferenceTool(name: (typeof toolNames)[number]): boolean {
  return "mode" in sampleToolInputs[name];
}

/**
 * The exact wording of every class of refused input.
 *
 * These are the messages a caller reads when a call is refused, and they are
 * pinned as literals because the promise attached to any change in how the
 * schemas are *published* is that nothing about what is *accepted* — including
 * how a rejection reads — changes with it. The cases are chosen by the
 * mechanism that produces the message rather than by tool, so each one covers a
 * distinct code path rather than restating a neighbour.
 */
describe("input rejection messages", () => {
  it("words an unknown property the way the form that refused it does", () => {
    for (const name of toolNames) {
      const withExtra = { ...sampleFor(name), unexpectedProperty: "value" };
      expect(rejectionMessages(name, withExtra), name).toEqual([unrecognizedKey]);
    }
  });

  /** What is said of a misplaced key; `home` is the form that takes it. */
  const takenBy = (home: string, key: string) =>
    `Only ${home} takes "${key}" at the top level; leave it out there otherwise.`;

  const editMedia = {
    intent: "edit_media",
    mode: "plan",
    items: [sampleReferences.media],
    changes: { monitored: true },
  };
  const applyPlan = { mode: "apply", plan: sampleReferences.plan };

  it("says which form takes a key that the form supplied does not", () => {
    expect(rejectionMessages("arr_library_change", editMedia, { application: "radarr" })).toEqual([
      'Unrecognized key: "application". Only intent=add_media takes "application" at the top level; leave it out there otherwise.',
    ]);

    const cases: ReadonlyArray<
      readonly [
        (typeof toolNames)[number],
        Record<string, unknown>,
        Record<string, unknown>,
        string,
      ]
    > = [
      [
        "arr_library_change",
        editMedia,
        { files: [sampleReferences.mediaFile] },
        `Unrecognized key: "files". ${takenBy("intent=update_file_metadata|delete_file", "files")}`,
      ],
      // A key no form takes stays listed, and only the other one is explained.
      [
        "arr_library_change",
        editMedia,
        { application: "radarr", unexpectedProperty: "value" },
        `Unrecognized keys: "application", "unexpectedProperty". ${takenBy("intent=add_media", "application")}`,
      ],
      [
        "arr_library_change",
        editMedia,
        { application: "radarr", deleteFiles: true },
        'Unrecognized keys: "application", "deleteFiles". ' +
          `${takenBy("intent=add_media", "application")} ${takenBy("intent=delete_media", "deleteFiles")}`,
      ],
      [
        "arr_library_change",
        applyPlan,
        { application: "radarr" },
        `Unrecognized key: "application". ${takenBy("intent=add_media", "application")}`,
      ],
      [
        "arr_library_query",
        { view: "movies" },
        { artist: sampleReferences.media },
        `Unrecognized key: "artist". ${takenBy("view=albums|track_files", "artist")}`,
      ],
    ];
    for (const [name, input, misplaced, expected] of cases) {
      expect(rejectionMessages(name, input, misplaced), expected).toEqual([expected]);
    }
  });

  it("names no form where no discriminator value would tell it apart", () => {
    const plan = { plan: sampleReferences.plan };
    const expected = [`Unrecognized key: "plan". ${takenBy("another form", "plan")}`];
    // The plan form has no intent, and the last three tools have no discriminator.
    expect(rejectionMessages("arr_library_change", editMedia, plan)).toEqual(expected);
    for (const name of ["arr_release_grab", "arr_import_execute", "arr_job_cancel"] as const) {
      expect(rejectionMessages(name, { ...sampleFor(name), mode: "plan" }, plan), name).toEqual(
        expected,
      );
    }

    // The intent named already takes it, so naming the values would not help.
    expect(rejectionMessages("arr_library_change", applyPlan, { intent: "edit_media" })).toEqual([
      `Unrecognized key: "intent". ${takenBy("another form", "intent")}`,
    ]);
  });

  it("keeps the wording of a key no form takes, and of a nested one", () => {
    expect(
      rejectionMessages("arr_library_change", editMedia, {
        constructor: "value",
        toString: "value",
      }),
    ).toEqual(['Unrecognized keys: "constructor", "toString"']);
    expect(
      rejectionMessages("arr_library_change", {
        ...editMedia,
        changes: { monitored: true, application: "radarr" },
      }),
    ).toEqual(['Unrecognized key: "application"']);
  });

  it("repeats no value supplied for a misplaced or unknown key", () => {
    const supplied = "supplied-value";
    const messages = [
      ...rejectionMessages("arr_library_change", editMedia, {
        application: supplied,
        unexpectedProperty: supplied,
      }),
      ...rejectionMessages("arr_library_change", applyPlan, { intent: supplied }),
    ];
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain("leave it out there otherwise");
      expect(message).not.toContain(supplied);
    }
  });

  it("words an undeclared discriminator value by naming the accepted set", () => {
    for (const definition of toolDefinitions) {
      const discriminator = definition.discriminator;
      if (discriminator === undefined) {
        continue;
      }
      const name = definition.name;
      const withBadVariant = { ...sampleFor(name), [discriminator]: "not_a_variant" };
      expect(rejectionMessages(name, withBadVariant), name).toEqual(
        isPlanReferenceTool(name)
          ? [noAlternativeMatched]
          : [discriminatorMismatch(declaredVariantValues(name))],
      );
    }
  });

  it("words a variant-required property that was not supplied", () => {
    // One case per variant tool that has a required argument beyond its own
    // discriminator. `arr_config_observe` is absent because none of its sixteen
    // domains requires anything else, so it has no such case to word.
    const cases: ReadonlyArray<
      readonly [(typeof toolNames)[number], Record<string, unknown>, readonly string[]]
    > = [
      [
        "arr_library_query",
        { view: "seasons" },
        ['Invalid input: expected string, received undefined (view=seasons needs "series")'],
      ],
      [
        "arr_activity_query",
        { view: "queue_details" },
        [missingRequiredString + needs("view=queue_details", "queue")],
      ],
      [
        "arr_release_search",
        { target: "radarr_movie" },
        [missingRequiredString + needs("target=radarr_movie", "movie")],
      ],
      [
        "arr_import_inspect",
        { source: "queue_item" },
        [missingRequiredString + needs("source=queue_item", "queue")],
      ],
      [
        "arr_search_start",
        { target: "sonarr_series", mode: "plan" },
        [noAlternativeMatched + needs("target=sonarr_series", "series")],
      ],
      // Three tools have no discriminator, so nothing tells their forms apart.
      ["arr_release_grab", { mode: "apply" }, [noAlternativeMatched]],
      [
        "arr_queue_resolve",
        { intent: "ignore_tracking", mode: "plan" },
        [noAlternativeMatched + needs("intent=ignore_tracking", "items")],
      ],
      [
        "arr_activity_change",
        { intent: "mark_history_failed", mode: "plan" },
        [noAlternativeMatched + needs("intent=mark_history_failed", "records")],
      ],
      [
        "arr_import_execute",
        { mode: "plan", candidates: [sampleReferences.importCandidate] },
        [noAlternativeMatched],
      ],
      [
        "arr_library_change",
        { intent: "set_monitoring", mode: "plan", items: [sampleReferences.media] },
        [noAlternativeMatched + needs("intent=set_monitoring", "monitored")],
      ],
      ["arr_job_cancel", { mode: "apply" }, [noAlternativeMatched]],
    ];

    for (const [name, input, expected] of cases) {
      expect(rejectionMessages(name, input), name).toEqual(expected);
    }
  });

  const deleteMedia = {
    intent: "delete_media",
    mode: "plan",
    items: [sampleReferences.media],
    deleteFiles: false,
  };

  it("names every argument the intent supplied still needs", () => {
    const { monitor: _monitor, ...addMedia } = sampleBranchInputs.arr_library_change[0] ?? {};
    const { mode: _mode, ...withoutMode } = editMedia;
    const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [deleteMedia, 'Invalid input (intent=delete_media needs "addImportListExclusion")'],
      [addMedia, 'Invalid input (intent=add_media needs "monitor")'],
      [
        { ...deleteMedia, deleteFiles: undefined },
        'Invalid input (intent=delete_media needs "deleteFiles", "addImportListExclusion")',
      ],
      [withoutMode, 'Invalid input (intent=edit_media needs "mode")'],
      // Beside another fault, what is missing is still named.
      [
        { ...deleteMedia, application: "radarr" },
        'Invalid input (intent=delete_media needs "addImportListExclusion")',
      ],
      [
        { ...deleteMedia, items: "not-a-list" },
        'Invalid input (intent=delete_media needs "addImportListExclusion")',
      ],
      // A null was supplied, so it is not missing.
      [{ ...deleteMedia, addImportListExclusion: null }, noAlternativeMatched],
    ];
    for (const [input, expected] of cases) {
      expect(rejectionMessages("arr_library_change", input), expected).toEqual([expected]);
    }
  });

  it("names a read tool's missing argument on its own issue only", () => {
    const missing = missingRequiredString + needs("view=seasons", "series");
    expect(rejectionMessages("arr_library_query", { view: "seasons", term: "x" })).toEqual([
      missing,
      `Unrecognized key: "term". ${takenBy("view=lookup", "term")}`,
    ]);
    expect(rejectionMessages("arr_library_query", { view: "seasons", series: null })).toEqual([
      "Invalid input: expected string, received null",
    ]);
    expect(rejectionMessages("arr_release_search", { target: "sonarr_season" })).toEqual([
      `Invalid input: expected number, received undefined${needs("target=sonarr_season", "seasonNumber")}`,
      missingRequiredString + needs("target=sonarr_season", "series"),
    ]);
  });

  it("names every single argument a form requires when only that one is left out", () => {
    let dropped = 0;
    for (const { name, discriminator } of toolDefinitions) {
      if (discriminator === undefined) {
        continue;
      }
      for (const sample of sampleBranchInputs[name]) {
        const form = `${discriminator}=${sample[discriminator]}`;
        for (const key of Object.keys(sample)) {
          const input = { ...sample, [key]: undefined };
          if (
            !(discriminator in sample) ||
            key === discriminator ||
            parseInput(name, input).success
          ) {
            continue;
          }
          const messages = rejectionMessages(name, input);
          expect(messages, `${name} ${form}`).toHaveLength(1);
          expect(messages[0], `${name} ${form}`).toMatch(/^Invalid /u);
          expect(messages[0]?.endsWith(needs(form, key)), `${messages[0]} ${key}`).toBe(true);
          dropped += 1;
        }
      }
    }
    expect(dropped).toBeGreaterThan(50);
  });

  it("names no missing argument where the call does not tell its form", () => {
    const { intent: _intent, ...withoutIntent } = deleteMedia;
    expect(rejectionMessages("arr_library_change", withoutIntent)).toEqual([noAlternativeMatched]);
    for (const intent of ["unknown", 1, null, ["delete_media"], {}, "__proto__", "toString"]) {
      expect(
        rejectionMessages("arr_library_change", withoutIntent, { intent }),
        JSON.stringify(intent),
      ).toEqual([noAlternativeMatched]);
    }

    // Beside a complete plan reference, the form refused is the plan's.
    expect(rejectionMessages("arr_library_change", applyPlan, { intent: "delete_media" })).toEqual([
      `Unrecognized key: "intent". ${takenBy("another form", "intent")}`,
    ]);
  });

  it("names no missing argument where the call also supplies a plan reference", () => {
    const cases = [
      ["arr_library_change", { intent: "delete_media" }],
      ["arr_queue_resolve", { intent: "ignore_tracking" }],
      ["arr_activity_change", { intent: "mark_history_failed" }],
      ["arr_search_start", { target: "sonarr_series" }],
    ] as const;
    for (const [name, form] of cases) {
      for (const mode of [undefined, "plan"]) {
        const input = { ...form, mode, plan: sampleReferences.plan };
        expect(rejectionMessages(name, input), `${name} ${mode}`).toEqual([noAlternativeMatched]);
        // Without the reference, only the form named is left to mean.
        expect(rejectionMessages(name, { ...input, plan: undefined }).join(), name).toContain(
          " needs ",
        );
      }
    }
  });

  it("repeats no value supplied beside a missing argument", () => {
    const supplied = "supplied-value";
    const messages = [
      ...rejectionMessages("arr_library_change", {
        intent: "delete_media",
        mode: supplied,
        items: [supplied],
        [supplied]: supplied,
      }),
      ...rejectionMessages("arr_library_query", { view: "seasons", cursor: supplied }),
    ];
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain(" needs ");
      expect(message).not.toContain(supplied);
    }
  });

  it("words an over-length value by naming the maximum it exceeds", () => {
    // Every bounded string in the corpus, at each depth and kind it occurs at:
    // a root property of a variant, a property of a nested mapping object, and
    // the elements of an array inside one. These are the values whose bound the
    // published schema no longer states, so they are the ones whose refusal has
    // to be shown to be unchanged.
    const cases: ReadonlyArray<
      readonly [(typeof toolNames)[number], Record<string, unknown>, string]
    > = [
      ["arr_library_query", { view: "lookup", term: "x".repeat(201) }, tooLong(200)],
      ["arr_library_query", { view: "series", cursor: "c".repeat(513) }, tooLong(512)],
      ["arr_activity_query", { view: "history", cursor: "c".repeat(513) }, tooLong(512)],
      ["arr_release_search", { target: "prowlarr_aggregate", term: "x".repeat(201) }, tooLong(200)],
      ["arr_config_observe", { domain: "tags", cursor: "c".repeat(513) }, tooLong(512)],
      [
        "arr_import_inspect",
        {
          source: "candidate_reprocess",
          candidate: sampleReferences.importCandidate,
          mapping: { releaseGroup: "x".repeat(121) },
        },
        tooLong(120),
      ],
      [
        "arr_import_inspect",
        {
          source: "candidate_reprocess",
          candidate: sampleReferences.importCandidate,
          mapping: { quality: "x".repeat(121) },
        },
        tooLong(120),
      ],
      [
        "arr_import_inspect",
        {
          source: "candidate_reprocess",
          candidate: sampleReferences.importCandidate,
          mapping: { languages: ["x".repeat(61)] },
        },
        tooLong(60),
      ],
      [
        "arr_library_change",
        {
          intent: "update_file_metadata",
          mode: "plan",
          files: [sampleReferences.mediaFile],
          changes: { releaseGroup: "x".repeat(121) },
        },
        tooLong(120),
      ],
      [
        "arr_library_change",
        {
          intent: "update_file_metadata",
          mode: "plan",
          files: [sampleReferences.mediaFile],
          changes: { quality: "x".repeat(121) },
        },
        tooLong(120),
      ],
      [
        "arr_library_change",
        {
          intent: "update_file_metadata",
          mode: "plan",
          files: [sampleReferences.mediaFile],
          changes: { languages: ["x".repeat(61)] },
        },
        tooLong(60),
      ],
    ];

    for (const [name, input, expected] of cases) {
      expect(rejectionMessages(name, input), `${name} ${expected}`).toEqual([expected]);
    }
  });

  it("words a reference of the wrong kind by naming the kind it wanted", () => {
    expect(rejectionMessages("arr_job_get", { job: sampleReferences.release })).toEqual([
      "must be a job reference",
    ]);
    expect(
      rejectionMessages("arr_job_cancel", { mode: "apply", job: sampleReferences.release }),
    ).toEqual(["must be a job reference"]);
  });

  it("words a plan reference restated alongside its intent", () => {
    const mutationTools = toolNames.filter(isPlanReferenceTool);
    expect(mutationTools).toHaveLength(7);

    for (const name of mutationTools) {
      const both = { ...sampleFor(name), mode: "apply", plan: sampleReferences.plan };
      expect(rejectionMessages(name, both), name).toEqual([noAlternativeMatched]);
    }
  });

  it("carries a refinement's own message out of the variant it belongs to", () => {
    expect(
      rejectionMessages("arr_library_query", {
        view: "calendar",
        start: "2026-08-31",
        end: "2026-08-01",
      }),
    ).toEqual([
      "start and end must be real dates, in order, and cover at most 366 days including both bounds",
    ]);
    expect(
      rejectionMessages("arr_library_change", {
        intent: "update_file_metadata",
        mode: "plan",
        files: [sampleReferences.mediaFile],
        changes: {},
      }),
    ).toEqual(["at least one file metadata field must be supplied"]);
  });
});

/**
 * The merge itself, over a union written here rather than over a shipped tool.
 *
 * The flattening's whole purpose is that the accepted set of every property
 * reaches the root, where a host will read it. Whether that survives a property
 * being *documented* is not a question any shipped tool can answer today —
 * none of them describes a variant's discriminator — so it is asked of a union
 * built for the purpose, which is also the form the regression would first take.
 * The same goes for a union the merge must refuse: every shipped one conforms,
 * so the wording of that refusal can only be pinned against one written here.
 */
describe("published variant merge", () => {
  it("collapses a described choice into one root enum rather than a nested anyOf", () => {
    const union = variantUnion(
      z.union([
        z.strictObject({
          mode: z.enum(["plan"]).describe("Validates without changing anything."),
          items: z.string(),
        }),
        z.strictObject({
          mode: z.enum(["apply"]),
          items: z.string(),
        }),
      ]),
    );

    const published = publishedInput(union);
    const properties = published.properties as Record<string, unknown>;

    // A description asserts nothing about the value, so it cannot be the reason
    // a property stops advertising what it accepts. Publishing the alternatives
    // instead would put the accepted set under the one combinator a host never
    // inspects — the same failure the flat root exists to prevent, reintroduced
    // one property at a time.
    //
    // And the collapse has to carry the description with it. The collapsed node
    // is built by hand, so text a variant wrote survives only by being copied
    // across; nothing else republishes it, and losing it here would delete it
    // from the published schema outright rather than merely relocate it.
    expect(properties.mode).toEqual({
      type: "string",
      enum: ["plan", "apply"],
      description: "Validates without changing anything.",
    });
  });

  it("keeps each alternative's own description where the shapes cannot collapse", () => {
    const union = variantUnion(
      z.union([
        z.strictObject({
          target: z.string().describe("The single item to act on."),
          items: z.string(),
        }),
        z.strictObject({
          target: z.array(z.string()).describe("Every item to act on."),
          items: z.string(),
        }),
      ]),
    );

    const published = publishedInput(union);
    const properties = published.properties as Record<string, unknown>;

    // Distinct shapes are published verbatim as alternatives, so there is
    // nothing to carry: each keeps the description it was declared with.
    expect(properties.target).toEqual({
      anyOf: [
        { type: "string", description: "The single item to act on." },
        { type: "array", items: { type: "string" }, description: "Every item to act on." },
      ],
    });
  });

  /** Two variants whose `target` is a string, told apart only by its description. */
  const describedStrings = () =>
    z.union([
      z.strictObject({ kind: z.literal("near"), target: z.string().describe("a short name") }),
      z.strictObject({ kind: z.literal("far"), target: z.string().describe("a full address") }),
    ]);

  it("publishes strings that differ only by description as one, where the lines name each", () => {
    const published = publishedInput(variantUnion(describedStrings(), { describeTypes: true }));

    expect((published.properties as Record<string, unknown>).target).toEqual({ type: "string" });
    expect(published.description).toContain(
      "- kind=near: target (a short name)\n- kind=far: target (a full address)",
    );
  });

  it("keeps those strings apart where the lines would not name their descriptions", () => {
    const published = publishedInput(variantUnion(describedStrings()));

    expect((published.properties as Record<string, unknown>).target).toEqual({
      anyOf: [
        { type: "string", description: "a short name" },
        { type: "string", description: "a full address" },
      ],
    });
    expect(published.description).not.toContain("a short name");
  });

  it("keeps a string that carries a constraint apart from a plain one", () => {
    const published = publishedInput(
      variantUnion(
        z.union([
          z.strictObject({ kind: z.literal("near"), target: z.string() }),
          z.strictObject({ kind: z.literal("far"), target: z.string().regex(/^x/u) }),
        ]),
        { describeTypes: true },
      ),
    );

    expect((published.properties as Record<string, unknown>).target).toEqual({
      anyOf: [{ type: "string" }, { type: "string", pattern: "^x" }],
    });
  });

  it("asks for a refusal only once the union has refused, and reports what else is wrong", () => {
    const asked: unknown[] = [];
    const reworded = variantUnion(describedStrings(), {
      refusal: (input) => {
        asked.push(input);
        return (input as { target?: unknown }).target === 1
          ? { message: "target takes text", corrected: { ...(input as object), target: "x" } }
          : undefined;
      },
    });

    expect(reworded.safeParse({ kind: "near", target: "x" }).success).toBe(true);
    expect(asked).toEqual([]);

    const refused = reworded.safeParse({ kind: "near", target: 1 });
    expect(refused.error?.issues).toEqual([
      { code: "custom", message: "target takes text", path: [] },
    ]);

    // Without a refusal the union's own issues stand; with one, they follow it.
    const other = { kind: "near", target: "x", extra: true };
    const own = describedStrings().safeParse(other).error?.issues ?? [];
    expect(own.length).toBeGreaterThan(0);
    expect(reworded.safeParse(other).error?.issues).toEqual(own);
    expect(reworded.safeParse({ ...other, target: 1 }).error?.issues).toEqual([
      { code: "custom", message: "target takes text", path: [] },
      ...own,
    ]);
    expect(asked).toHaveLength(3);
  });

  it("names only the missing arguments that every form sharing the value needs", () => {
    const form = (kind: string, ...names: readonly string[]) =>
      z.strictObject({
        kind: z.literal(kind),
        ...Object.fromEntries(names.map((name) => [name, z.string()])),
      });
    const messages = (input: unknown) =>
      variantUnion(
        z.union([
          form("near", "target", "left"),
          form("near", "right", "target"),
          form("far", "north"),
          form("far", "south"),
        ]),
      )
        .safeParse(input)
        .error?.issues.map((issue) => issue.message);

    expect(messages({ kind: "near" })).toEqual(['Invalid input (kind=near needs "target")']);
    expect(messages({ kind: "near", target: "x" })).toEqual(["Invalid input"]);
    expect(messages({ kind: "far" })).toEqual(["Invalid input"]);
  });

  it("names nothing missing where an argument belongs to a form without a value", () => {
    const union = variantUnion(
      z.union([
        z.strictObject({ kind: z.literal("near"), target: z.string(), note: z.string() }),
        z.strictObject({ kind: z.literal("far"), north: z.string() }),
        z.strictObject({ token: z.string(), note: z.string() }),
      ]),
    );
    const messages = (input: unknown) =>
      union.safeParse(input).error?.issues.map((issue) => issue.message);

    expect(messages({ kind: "near", token: "x" })).toEqual(["Invalid input"]);
    // An argument the form named takes too, or one of another named form, leaves no doubt.
    for (const added of [{ note: "x" }, { note: "x", north: "x" }]) {
      expect(messages({ kind: "near", ...added })).toEqual([
        'Invalid input (kind=near needs "target")',
      ]);
    }
  });

  it("reads what is missing from the input a refusal corrected", () => {
    const union = z.union([
      z.strictObject({ kind: z.literal("near"), id: z.string(), target: z.string() }),
      z.strictObject({ kind: z.literal("far"), id: z.string() }),
    ]);
    const reworded = variantUnion(union, {
      refusal: (input) => ({
        message: "id is needed",
        corrected: { ...(input as object), id: "x" },
      }),
    });
    expect(
      reworded.safeParse({ kind: "near" }).error?.issues.map((issue) => issue.message),
    ).toEqual(["id is needed", 'Invalid input (kind=near needs "target")']);
  });

  it("names the offending variant when one is not a closed object", () => {
    // A module-load throw aborts the whole server, not one tool, so the message
    // is the only thing a reader has to go on. It has to say which variant of
    // which union it means, and what identifies a converted variant is what it
    // declares — its property names, and the values fixing its discriminator.
    expect(() =>
      variantUnion(
        z.union([
          z.strictObject({ mode: z.literal("plan"), items: z.string() }),
          z.object({ mode: z.literal("apply"), plan: z.string() }),
        ]),
      ),
    ).toThrow(
      'Every variant of a published union must be a closed object; found "object" with ' +
        "additionalProperties null, on the variant declaring mode=apply, plan",
    );
  });
});

/**
 * The sanitizing, over inputs written here rather than over a shipped tool.
 *
 * Two of the three questions it has to answer cannot be asked of the shipped
 * corpus at all. No plain-object tool declares a length bound today, and that
 * is the one publication path with no variant documentation for the sentence to
 * join — so the mechanism is proven on a bound added here, which is also the
 * form the regression would first take. Nor does any tool bound one property
 * differently in two forms, which is what decides whether stripping before the
 * merge or after it is the same thing.
 */
describe("published length bounds", () => {
  it("names a bound stripped from a plain object, which publishes no variant prose", () => {
    const input = objectInput(
      z.strictObject({
        token: z.string().min(4).max(64),
        tags: z.array(z.string().max(16)).max(3),
      }),
    );
    const published = publishedInput(input);

    expect(declaredKeywordPaths(published, "maxLength")).toEqual([]);
    // The whole of the description, not a fragment of it: a plain object has
    // nothing else generated for it, so what a caller reads about the ceiling
    // is exactly this sentence or nothing at all.
    expect(published.description).toBe(
      "Maximum lengths in characters, enforced but not published: token 64, tags elements 16.",
    );

    // What the length is traded for stays published. A pattern or a minimum
    // constrains the admissible alphabet far more usefully than a ceiling, and
    // an item count is the half a caller acts on.
    expect(declaredKeywordPaths(published, "minLength")).toEqual(["token declares minLength 4"]);
    expect(declaredKeywordPaths(published, "maxItems")).toEqual(["tags declares maxItems 3"]);

    // And the bound still refuses what it always refused. Removing it from
    // publication is the whole change; removing it from validation would be a
    // different one.
    expect(input.safeParse({ token: "x".repeat(65), tags: [] }).success).toBe(false);
    expect(input.safeParse({ token: "x".repeat(64), tags: ["short"] }).success).toBe(true);
    expect(input.safeParse({ token: "abcd", tags: ["x".repeat(17)] }).success).toBe(false);
  });

  it("names a bound stripped from a variant union beneath its variant prose", () => {
    const union = variantUnion(
      z.union([
        z.strictObject({ view: z.literal("search"), term: z.string().max(200) }),
        z.strictObject({ view: z.literal("page"), cursor: z.string().max(512) }),
      ]),
    );
    const published = publishedInput(union);

    expect(declaredKeywordPaths(published, "maxLength")).toEqual([]);
    const description = String(published.description);
    expect(description).toContain("Supply exactly one of these forms in full");
    // Last, so the variant lines stay a contiguous block a reader — and the
    // wire test's line parser — can read as one list.
    expect(description.split("\n").at(-1)).toBe(
      "Maximum lengths in characters, enforced but not published: term 200, cursor 512.",
    );
  });

  it("keeps the element half of a bound a later form applies to elements", () => {
    // The scalar form comes first deliberately. Two forms bounding one property
    // at the same length are still two things to say when one of them bounds
    // the elements instead of the value, so collapsing them on path and length
    // alone would leave the description silent about the second.
    const union = variantUnion(
      z.union([
        z.strictObject({ view: z.literal("one"), thing: z.string().max(5) }),
        z.strictObject({ view: z.literal("many"), thing: z.array(z.string().max(5)) }),
      ]),
    );
    const published = publishedInput(union);

    expect(declaredKeywordPaths(published, "maxLength")).toEqual([]);
    expect(String(published.description).split("\n").at(-1)).toBe(
      "Maximum lengths in characters, enforced but not published: thing 5, thing elements 5.",
    );
  });

  it("reaches every nesting a converted bound can sit in, not the ones in use today", () => {
    // The three shapes a walk written from the current corpus misses. A tuple
    // publishes its elements as an `items` *list* rather than one schema, a
    // record publishes its keys under `propertyNames`, and a tuple rest under
    // `additionalItems` — and a bound the walk never visits is one that reaches
    // a host's grammar compiler while CI stays green, which is the whole
    // failure this change exists to prevent.
    const input = objectInput(
      z.strictObject({
        pair: z.tuple([z.string().max(5), z.string().max(9)]),
        rest: z.tuple([z.string().max(7)], z.string().max(11)),
        dict: z.record(z.string().max(6), z.string().max(12)),
      }),
    );
    const published = publishedInput(input);

    expect(declaredKeywordPaths(published, "maxLength")).toEqual([]);
    // Each bound says what it bounds. A record's keys and its values are two
    // separate ceilings against one property name, so two unlabelled numbers
    // would leave a caller to guess which was which.
    expect(published.description).toBe(
      "Maximum lengths in characters, enforced but not published: pair elements 5 or 9, " +
        "rest elements 7 or 11, dict keys 6, dict values 12.",
    );
    expect(input.safeParse({ pair: ["x".repeat(6), "y"], rest: ["z"], dict: {} }).success).toBe(
      false,
    );
  });

  it("collapses two forms that bound one property differently, and names both bounds", () => {
    const union = variantUnion(
      z.union([
        z.strictObject({ view: z.literal("short"), term: z.string().max(20) }),
        z.strictObject({ view: z.literal("long"), term: z.string().max(200) }),
      ]),
    );
    const published = publishedInput(union);
    const properties = published.properties as Record<string, unknown>;

    // This is why the stripping runs before the branches are merged. Merged
    // first, the two shapes differ only in the bound and would be published as
    // a nested `anyOf` of two strings — the one combinator a host never
    // inspects — and stripping it afterwards would leave two identical
    // alternatives behind. Stripped first, they are one shape.
    expect(properties.term).toEqual({ type: "string" });
    expect(String(published.description).split("\n").at(-1)).toBe(
      "Maximum lengths in characters, enforced but not published: term 20 or 200.",
    );
  });
});
