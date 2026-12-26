import { z } from "zod";
import { type ReferenceKind, referenceKinds, referencePattern } from "./common.js";
import { isRecord, type JsonSchema, schemaAt } from "./json-schema.js";

function propertiesOf(branch: JsonSchema): JsonSchema {
  return schemaAt(branch, "properties") ?? {};
}

function requiredOf(branch: JsonSchema): readonly string[] {
  const required = branch.required;
  return Array.isArray(required) ? required.filter((name) => typeof name === "string") : [];
}

/**
 * Every leaf variant of a converted union, in the order the union declares
 * them.
 *
 * A union of unions is flattened through as many levels as it has, because the
 * mutation tools are a discriminated union of intents beside the plan-reference
 * form and convert to an `anyOf` whose first member is itself a `oneOf`.
 *
 * A leaf that is not a closed object throws rather than being published, and it
 * throws at module load: a variant this cannot merge is a variant a caller
 * would silently stop being told about, which is the exact failure this whole
 * mechanism exists to prevent.
 */
function collectBranches(node: JsonSchema, into: JsonSchema[]): JsonSchema[] {
  const alternatives = node.anyOf ?? node.oneOf;
  if (Array.isArray(alternatives)) {
    for (const alternative of alternatives) {
      if (!isRecord(alternative)) {
        throw new Error(
          "A published variant union must offer object alternatives; found " +
            `${JSON.stringify(alternative ?? null)}`,
        );
      }
      collectBranches(alternative, into);
    }
    return into;
  }
  if (node.type !== "object" || node.additionalProperties !== false) {
    throw new Error(
      "Every variant of a published union must be a closed object; found " +
        `${JSON.stringify(node.type ?? null)} with additionalProperties ` +
        `${JSON.stringify(node.additionalProperties ?? null)}, ` +
        `on the variant declaring ${describeBranch(node)}`,
    );
  }
  into.push(node);
  return into;
}

/**
 * Every keyword a node may carry and still be nothing but a choice among
 * string values. The three that state the choice, plus `description`, which
 * states nothing about the value at all.
 */
const stringChoiceKeywords: ReadonlySet<string> = new Set(["type", "const", "enum", "description"]);

/**
 * Whether a node is nothing but a choice among string values.
 *
 * Only such nodes collapse into one root `enum`. Anything carrying a further
 * constraint — a pattern, a default — would lose it in the collapse, so it is
 * published as an alternative instead. A length is not among them, because it
 * is gone by the time the branches are merged: that is what makes two forms
 * bounding one property differently collapse into one shape rather than publish
 * two alternatives nothing distinguishes. A `description` is not such a
 * constraint either: it is an annotation, and counting it as one would mean that
 * describing a property on a single variant is enough to bury that property's
 * whole accepted set under a nested `anyOf` — which is the exact combinator a
 * host never inspects, reintroduced one property at a time.
 */
function isStringChoice(node: JsonSchema): boolean {
  if (node.type !== "string") {
    return false;
  }
  if (!Object.keys(node).every((keyword) => stringChoiceKeywords.has(keyword))) {
    return false;
  }
  if (typeof node.const === "string") {
    return true;
  }
  return Array.isArray(node.enum) && node.enum.every((value) => typeof value === "string");
}

function choiceValues(node: JsonSchema): readonly string[] {
  if (typeof node.const === "string") {
    return [node.const];
  }
  return Array.isArray(node.enum) ? node.enum.filter((value) => typeof value === "string") : [];
}

/**
 * How one branch of a union reads, for a message that has to name which branch
 * went wrong.
 *
 * A converted branch carries no name of its own, so what identifies it to a
 * reader is what it declares: its property names, and — for a property it fixes
 * to string values — the values that fix it, which is what a discriminator is.
 * That is enough to find the branch in the source union without bisecting the
 * thirteen this server publishes.
 */
function describeBranch(node: JsonSchema): string {
  const declared = Object.entries(propertiesOf(node)).map(([name, shape]) => {
    if (!isRecord(shape)) {
      return name;
    }
    const values = choiceValues(shape);
    return values.length === 0 ? name : `${name}=${values.join("|")}`;
  });
  return declared.length === 0 ? "no properties" : declared.join(", ");
}

/** Whether a node is any string at all, with nothing but a description beside its type. */
function isPlainString(node: JsonSchema): boolean {
  return (
    node.type === "string" &&
    Object.keys(node).every((keyword) => keyword === "type" || keyword === "description")
  );
}

/**
 * One published node for a property several variants declare differently.
 *
 * String choices collapse into a single `enum` so the accepted set reads as one
 * list — which is also what makes a discriminator's complete value set
 * discoverable at the root. Plain strings that differ only in what they are
 * described as collapse into one string, but only where every variant's line
 * names its own description, so none is lost. Anything else is published as a
 * nested `anyOf`, because a host never inspects a combinator below the root and
 * every shape any variant accepts has to remain admissible. There is no
 * first-branch-wins here: dropping a shape would publish a schema that refuses
 * a call the tool accepts.
 */
function mergeProperty(shapes: readonly JsonSchema[], describeTypes: boolean): JsonSchema {
  const first = shapes[0];
  if (first === undefined) {
    throw new Error("A published property must have at least one variant shape");
  }
  if (shapes.length === 1) {
    return first;
  }
  if (shapes.every(isStringChoice)) {
    const values: string[] = [];
    for (const shape of shapes) {
      for (const value of choiceValues(shape)) {
        if (!values.includes(value)) {
          values.push(value);
        }
      }
    }
    // The collapse builds a node by hand rather than keeping one, so anything
    // the collapsed shapes carried has to be carried across deliberately or it
    // is gone. `description` is the whole of that: a string choice may hold
    // nothing but the three keywords stating the choice — which the collapse
    // reproduces — plus this one annotation, and dropping it would delete text a
    // variant wrote with nowhere else to appear. The first non-empty one wins,
    // in variant order, because the shapes describe the same property and
    // concatenating two phrasings of one sentence reads as neither.
    const description = shapes
      .map((shape) => shape.description)
      .find((text): text is string => typeof text === "string" && text !== "");
    return {
      type: "string",
      enum: values,
      ...(description === undefined ? {} : { description }),
    };
  }
  if (describeTypes && shapes.every(isPlainString)) {
    return { type: "string" };
  }
  // Published verbatim, so each alternative keeps its own annotations; there is
  // nothing to carry across.
  return { anyOf: [...shapes] };
}

interface MergedRoot {
  readonly properties: Record<string, JsonSchema>;
  readonly required: readonly string[];
}

/** A property's distinct shapes, beside the serialized form each was kept by. */
interface DistinctShapes {
  readonly shapes: JsonSchema[];
  readonly keys: Set<string>;
}

/**
 * The variants as one object: every property any of them declares, each
 * published as {@link mergeProperty} merges its distinct shapes.
 */
function mergeBranches(branches: readonly JsonSchema[], describeTypes: boolean): MergedRoot {
  const distinct = new Map<string, DistinctShapes>();
  for (const branch of branches) {
    for (const [name, declared] of Object.entries(propertiesOf(branch))) {
      if (!isRecord(declared)) {
        throw new Error(`The published property ${name} is not a schema`);
      }
      // Serialized once and remembered, rather than once per shape already
      // kept: deep equality here is what decides whether a variant's shape is
      // new, and every variant asks it of every shape before it.
      const key = JSON.stringify(declared);
      let known = distinct.get(name);
      if (known === undefined) {
        known = { shapes: [], keys: new Set() };
        distinct.set(name, known);
      }
      if (!known.keys.has(key)) {
        known.keys.add(key);
        known.shapes.push(declared);
      }
    }
  }

  const properties: Record<string, JsonSchema> = {};
  for (const [name, known] of distinct) {
    properties[name] = mergeProperty(known.shapes, describeTypes);
  }

  // The intersection, so the published root never refuses a call some variant
  // accepts. What each variant requires on its own moves into the generated
  // documentation below.
  const required = branches
    .slice(1)
    .map(requiredOf)
    .reduce<readonly string[]>(
      (kept, next) => kept.filter((name) => next.includes(name)),
      requiredOf(branches[0] ?? {}),
    );

  return { properties, required };
}

/**
 * The property whose value identifies which variant a caller is supplying.
 *
 * Inferred from the converted union rather than declared beside it, so the
 * documentation cannot name a property the schema does not actually
 * discriminate on. A property qualifies when at least two variants declare it,
 * every variant that declares it fixes it to string values, and no two of those
 * value sets overlap — which is exactly what makes the value answer "which
 * variant is this". `mode` never qualifies, because the plan-reference form
 * fixes it to a value the direct forms also accept.
 *
 * With `allowShared`, variants may declare the same value set, as two forms of
 * one kind do, so a value answers "which group of variants" instead. At least
 * two different sets are still needed, or the value would tell nothing apart.
 */
function inferDiscriminator(
  branches: readonly JsonSchema[],
  merged: MergedRoot,
  allowShared = false,
): string | undefined {
  let best: { readonly name: string; readonly declaring: number } | undefined;

  for (const name of Object.keys(merged.properties)) {
    const declared = branches
      .map((branch) => propertiesOf(branch)[name])
      .filter((node): node is JsonSchema => isRecord(node));
    if (declared.length < 2 || !declared.every(isStringChoice)) {
      continue;
    }
    const declaredSets = declared.map((node) => [...choiceValues(node)]);
    const sets = allowShared
      ? [...new Map(declaredSets.map((set) => [JSON.stringify(set), set])).values()]
      : declaredSets;
    const values = sets.flat();
    const disjoint = sets.length > 1 && new Set(values).size === values.length;
    // Strictly greater, so a tie resolves to the first qualifying property in
    // the merged root's key order — which is the order the converted union
    // declares its properties in, and so is deterministic for a given union
    // rather than merely arbitrary.
    if (disjoint && (best === undefined || declared.length > best.declaring)) {
      best = { name, declaring: declared.length };
    }
  }

  return best?.name;
}

/** The reference pattern each reference kind publishes, reversed to its kind. */
const referenceKindsByPattern: ReadonlyMap<string, ReferenceKind> = new Map(
  referenceKinds.map((kind) => [referencePattern(kind), kind]),
);

function referenceKindOf(node: JsonSchema): ReferenceKind | undefined {
  const pattern = node.pattern ?? schemaAt(node, "items")?.pattern;
  return typeof pattern === "string" ? referenceKindsByPattern.get(pattern) : undefined;
}

/**
 * How one argument reads on one variant's line.
 *
 * A variant that accepts exactly what the root publishes for a property needs
 * no annotation; one that accepts less has to say so, or the narrowing would be
 * discoverable only by triggering a validation error. Fixed values and value
 * sets are named outright, and a reference-typed argument names the kind of
 * reference it takes. With `describeType`, any other narrowing is named by its
 * description or primitive type, which is the only place a description survives
 * once {@link mergeProperty} has collapsed the strings that differ by it.
 *
 * The root's shape arrives already serialized, because it is the same shape for
 * every variant that declares the property and only the variant's own side of
 * the comparison changes.
 */
function describeArgument(
  name: string,
  branchNode: JsonSchema,
  publishedRoot: string,
  describeType: boolean,
): string {
  if (JSON.stringify(branchNode) === publishedRoot) {
    return name;
  }
  const values = choiceValues(branchNode);
  if (values.length > 0) {
    return `${name}=${values.join("|")}`;
  }
  const kind = referenceKindOf(branchNode);
  if (kind !== undefined) {
    return `${name}=${kind} ${branchNode.type === "array" ? "references" : "reference"}`;
  }
  // The root may publish several types, or one string for several forms.
  if (describeType) {
    const label = branchNode.description ?? branchNode.type;
    if (typeof label === "string") return `${name} (${label})`;
  }
  return name;
}

/**
 * The one thing the flattened root cannot say for itself.
 *
 * Merging the variants into a single object discards which arguments go
 * together: the root requires only what every variant requires, and a property
 * two variants narrow differently is published as the union of both. This
 * sentence is constant, and the lines below it are generated from the same
 * converted union that validates the input, so what the description promises
 * and what the tool accepts cannot come apart.
 */
const exclusivityHeader =
  "Supply exactly one of these forms in full; do not combine properties from two forms. " +
  "The root properties above are the union of every form, so a property optional at the " +
  "root may be required by the form chosen, and a form may accept fewer values than the " +
  "root property lists.";

function discriminatorValues(branch: JsonSchema, discriminator: string | undefined): string[] {
  if (discriminator === undefined) {
    return [];
  }
  const node = propertiesOf(branch)[discriminator];
  return isRecord(node) ? [...choiceValues(node)] : [];
}

/**
 * Prose naming every variant, what it requires, and what it narrows.
 *
 * Variants whose arguments read identically collapse onto one line listing all
 * their discriminator values — sixteen configuration domains that differ only
 * by name are sixteen repetitions of one sentence, and repeating it teaches a
 * reader nothing. A variant that carries no discriminator value at all is named
 * by what it requires rather than by a position in a list the reader cannot
 * see, which is what the plan-reference form is.
 */
function describeVariants(
  branches: readonly JsonSchema[],
  merged: MergedRoot,
  discriminator: string | undefined,
  options: VariantOptions,
): string {
  // One serialization of each published shape for the whole union: every
  // variant compares its own node against the same root node, so serializing
  // the root inside that comparison would repeat it once per variant.
  const publishedRoots = new Map(
    Object.entries(merged.properties).map(([name, node]) => [name, JSON.stringify(node)]),
  );

  interface VariantGroup {
    readonly values: string[];
    readonly required: readonly string[];
    readonly optional: readonly string[];
  }

  const groups = new Map<string, VariantGroup>();

  for (const branch of branches) {
    const properties = propertiesOf(branch);
    const required = requiredOf(branch);
    const argument = (name: string): string => {
      const branchNode = properties[name];
      const publishedRoot = publishedRoots.get(name);
      return isRecord(branchNode) && publishedRoot !== undefined
        ? describeArgument(name, branchNode, publishedRoot, options.describeTypes === true)
        : name;
    };

    const requiredArguments = required.filter((name) => name !== discriminator).map(argument);
    const optionalArguments = Object.keys(properties)
      .filter((name) => name !== discriminator && !required.includes(name))
      .map(argument);

    // Both lists, structurally, so no separator character can appear inside an
    // argument and make two different variants look alike.
    const signature = JSON.stringify([requiredArguments, optionalArguments]);
    const group = groups.get(signature);
    if (group !== undefined) {
      for (const value of discriminatorValues(branch, discriminator)) {
        if (!group.values.includes(value)) {
          group.values.push(value);
        }
      }
      continue;
    }

    groups.set(signature, {
      values: discriminatorValues(branch, discriminator),
      required: requiredArguments,
      optional: optionalArguments,
    });
  }

  // Assembled once, from the two lists rather than from a half-built string.
  // Whether a form has required arguments decides both how its label joins on
  // and where the optional ones go, and that is a fact about the lists — an
  // annotation that happened to begin with the word this used to look for would
  // otherwise relabel the line it appears on.
  const lines = [...groups.values()].map(({ values, required, optional }) => {
    const tail = optional.length === 0 ? "" : `optional ${optional.join(", ")}`;
    const body =
      required.length === 0 ? tail : `${required.join(", ")}${tail === "" ? "" : `; ${tail}`}`;
    if (discriminator === undefined || values.length === 0) {
      // A form that takes nothing is a form too, and has to be named as one,
      // or the line that offers it reads as a stray bullet.
      return `- ${body === "" ? "no arguments" : body}`;
    }
    const label = `${discriminator}=${values.join("|")}`;
    if (required.length > 0) {
      return `- ${label}: ${body}`;
    }
    return body === "" ? `- ${label}` : `- ${label}; ${body}`;
  });

  return [options.header ?? exclusivityHeader, ...lines].join("\n");
}

/**
 * What a bound applies to, where the named property's own value is not the
 * answer.
 *
 * A path alone cannot say this. An array, a tuple and a map all publish their
 * contents under a keyword rather than a property name, so the bound on those
 * contents has nowhere of its own to be named and would otherwise read as a
 * bound on the property — which for a map is doubly wrong, since its keys and
 * its values are bounded separately and would arrive as two unlabelled numbers
 * against one name.
 */
type BoundSubject = "elements" | "keys" | "values";

/** The keyword each subject arrives under, in the converted schema. */
const boundSubjects: ReadonlyMap<string, BoundSubject> = new Map([
  ["items", "elements"],
  ["additionalItems", "elements"],
  ["propertyNames", "keys"],
  ["additionalProperties", "values"],
]);

/**
 * One string length bound the publication drops, and where it was declared.
 *
 * The path is written the way the payload path inventory writes one: neither an
 * array nor a map contributes a segment, so what distinguishes a bound on the
 * contents from a bound on the property is {@link subject} rather than a
 * longer path.
 */
interface LengthBound {
  readonly path: string;
  readonly maxLength: number;
  /** What it bounds, or `undefined` for the named property's own value. */
  readonly subject: BoundSubject | undefined;
}

/** One nested schema, beside the path and subject it inherits. */
interface ChildSchema {
  readonly node: JsonSchema;
  readonly path: string;
  readonly subject: BoundSubject | undefined;
}

/**
 * The keywords whose value is caller data rather than a nested schema.
 *
 * They are the reason this walk cannot be entirely generic. A `default` or an
 * `examples` entry may be an arbitrary object, and descending into one would
 * treat a *value's* field names as schema keywords — so a default whose object
 * happened to hold a field called `maxLength` would have it deleted.
 */
const dataKeywords: ReadonlySet<string> = new Set(["const", "default", "enum", "examples"]);

/**
 * The keywords whose value maps a name to a nested schema, rather than being
 * one. Only `properties` names a path a caller can write, so it is the only one
 * that extends the path; a pattern or a definition name reaches nothing a caller
 * addresses.
 */
const schemaMapKeywords: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "dependencies",
  "definitions",
  "$defs",
]);

/**
 * Every schema nested inside one node.
 *
 * Deliberately generic over keywords rather than a list of the ones this
 * server's schemas happen to use today: the whole point of sanitizing at the
 * publication site is that a bound written into a future schema is handled
 * without anyone remembering the rule, and a walk that knows only about
 * `properties`, `items` and the combinators fails exactly that promise. A
 * tuple publishes its elements as an `items` *list*, a record publishes its
 * keys under `propertyNames`, and a tuple rest publishes under
 * `additionalItems` — three shapes a keyword list written from the current
 * corpus would have missed.
 *
 * The two exceptions are what a generic sweep cannot get right on its own:
 * {@link dataKeywords}, whose values are not schemas at all, and {@link
 * schemaMapKeywords}, whose keys are names rather than keywords — which matters
 * because the keyword {@link takeLengthBounds} removes is one a property could
 * legitimately be called.
 */
function childSchemas(
  node: JsonSchema,
  path: string,
  subject: BoundSubject | undefined,
): ChildSchema[] {
  const children: ChildSchema[] = [];
  const collect = (
    value: unknown,
    childPath: string,
    childSubject: BoundSubject | undefined,
  ): void => {
    if (isRecord(value)) {
      children.push({ node: value, path: childPath, subject: childSubject });
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (isRecord(entry)) {
          children.push({ node: entry, path: childPath, subject: childSubject });
        }
      }
    }
  };

  for (const [keyword, value] of Object.entries(node)) {
    if (dataKeywords.has(keyword)) {
      continue;
    }
    if (schemaMapKeywords.has(keyword)) {
      if (isRecord(value)) {
        for (const [name, declared] of Object.entries(value)) {
          if (keyword !== "properties") {
            collect(declared, path, subject);
            continue;
          }
          // A named property below a container answers for itself: the path now
          // names it, exactly as a payload path names a field on every element,
          // so the container's subject has been said and is not inherited.
          collect(declared, path === "" ? name : `${path}.${name}`, undefined);
        }
      }
      continue;
    }
    collect(value, path, boundSubjects.get(keyword) ?? subject);
  }
  return children;
}

/** The one keyword publication drops. */
const lengthKeyword = "maxLength";

/**
 * Removes every length bound from the converted schema, answering the bounds it
 * removed in declaration order.
 *
 * A host that compiles a published schema into a constrained-decoding grammar
 * expands a bounded repeat once per admissible character, and a schema it
 * cannot compile costs the caller the whole tool rather than the bound. The
 * bound itself is untouched: this runs on the converted JSON Schema at the one
 * publication site, so the Zod schema still refuses an over-length value with
 * the message it always did, and a bound added to a future schema is handled
 * without anyone remembering the rule.
 *
 * Each node is read before it is stripped, and the whole document before the
 * branches are merged, because the answer is the only record of the bounds
 * afterwards: a generator reading the stripped shape has nothing left to name.
 * The same bound is recorded once rather than once per variant that declares
 * it — thirteen views bounding `cursor` at 512 are one bound a caller has to
 * know about, not thirteen. What makes two sightings the same is the path, the
 * length and the subject together: a form bounding a property's own value and
 * one bounding its elements at the same length are two different things to say,
 * and collapsing them would lose whichever was seen second.
 *
 * `minLength`, `pattern`, `minItems`, and `maxItems` are deliberately retained.
 * A pattern constrains the admissible alphabet far more usefully than a length
 * ever did, and the item counts are the half a caller acts on.
 */
function takeLengthBounds(
  node: JsonSchema,
  path: string,
  subject: BoundSubject | undefined,
  into: LengthBound[],
): LengthBound[] {
  const declared = node[lengthKeyword];
  if (
    typeof declared === "number" &&
    !into.some(
      (known) => known.path === path && known.maxLength === declared && known.subject === subject,
    )
  ) {
    into.push({ path, maxLength: declared, subject });
  }
  delete node[lengthKeyword];
  for (const child of childSchemas(node, path, subject)) {
    takeLengthBounds(child.node, child.path, child.subject, into);
  }
  return into;
}

const lengthBoundHeader = "Maximum lengths in characters, enforced but not published:";

/**
 * The bounds as the sentence the published root carries, or `undefined` for a
 * schema that declared none.
 *
 * This is the same bargain the variant documentation strikes: what publication
 * cannot carry, generated prose must, or a caller discovers the ceiling by
 * being rejected. It is generated for every published root rather than folded
 * into the variant lines, because a plain-object input publishes no variant
 * documentation for it to join.
 *
 * Each entry names what it bounds where the property's own value is not it, so
 * a reader is never left to infer from the shape which of two numbers against
 * one name belongs to a map's keys and which to its values.
 */
function describeLengthBounds(bounds: readonly LengthBound[]): string | undefined {
  if (bounds.length === 0) {
    return undefined;
  }
  const byLabel = new Map<string, number[]>();
  for (const bound of bounds) {
    const label = bound.subject === undefined ? bound.path : `${bound.path} ${bound.subject}`;
    const values = byLabel.get(label);
    if (values === undefined) {
      byLabel.set(label, [bound.maxLength]);
      continue;
    }
    values.push(bound.maxLength);
  }
  // "or" rather than one number, because two forms may bound one property
  // differently and naming only the first would understate the narrower one.
  const listed = [...byLabel]
    .map(([label, values]) => `${label} ${values.join(" or ")}`)
    .join(", ");
  return `${lengthBoundHeader} ${listed}.`;
}

/** The published root's description, from the parts that have something to say. */
function joinDescription(...parts: ReadonlyArray<string | undefined>): string | undefined {
  const stated = parts.filter((part): part is string => part !== undefined && part !== "");
  return stated.length === 0 ? undefined : stated.join("\n");
}

/**
 * The schema as JSON Schema, with its length bounds taken out of it.
 *
 * Before anything else reads the shape: every publication path below builds
 * what it publishes from the stripped schema, and the sentence naming the
 * bounds from what this answers.
 */
function convertForPublication(schema: z.ZodType): {
  readonly converted: JsonSchema;
  readonly bounds: readonly LengthBound[];
} {
  // The document keyword belongs to the published root, which the server SDK
  // emits for the wrapper itself; carrying a second one in the metadata would
  // only restate it.
  const { $schema: _dialect, ...converted } = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
  });
  return {
    converted: converted as JsonSchema,
    bounds: takeLengthBounds(converted as JsonSchema, "", undefined, []),
  };
}

/**
 * Publishes a plain object input through the same site a union goes through.
 *
 * Two tools take a plain object rather than a variant union, and neither
 * declares a length bound today. Routing them here is a guard against the next
 * one rather than a fix for a present defect: the sanitizing belongs to
 * publication, not to the shape of any one input, and a tool that publishes no
 * variant documentation is exactly the one where a silently dropped bound would
 * have nothing left stating it.
 *
 * Unlike a union, a plain object publishes as itself, so this attaches the
 * sanitized shape as metadata rather than wrapping the schema. Validation is
 * therefore not merely equivalent but literally the same schema.
 */
export function objectInput<TSchema extends z.ZodType>(object: TSchema): TSchema {
  const { converted, bounds } = convertForPublication(object);
  const description = joinDescription(
    typeof converted.description === "string" ? converted.description : undefined,
    describeLengthBounds(bounds),
  );
  return object.meta({
    ...converted,
    ...(description === undefined ? {} : { description }),
  }) as TSchema;
}

/**
 * The union's message for undeclared root keys, and where another form takes one.
 *
 * The published root merges every form, so a caller cannot tell from "Unrecognized
 * key" alone that the key is real but belongs to another form. A key no form
 * declares adds nothing. The caller's own discriminator value is only compared,
 * never repeated: no value a caller supplies reaches the message.
 */
function describeMisplacedKeys(
  message: string,
  keys: readonly string[],
  branches: readonly JsonSchema[],
  discriminator: string | undefined,
  input: Readonly<Record<string, unknown>>,
): string {
  const sentences = keys.flatMap((key) => {
    const homes = branches.filter((branch) => Object.hasOwn(propertiesOf(branch), key));
    if (homes.length === 0) {
      return [];
    }
    const valuesByHome = homes.map((branch) => discriminatorValues(branch, discriminator));
    const values = [...new Set(valuesByHome.flat())];
    const identified =
      discriminator !== undefined &&
      valuesByHome.every((home) => home.length > 0) &&
      !values.some((value) => value === input[discriminator]);
    const home = identified ? `${discriminator}=${values.join("|")}` : "another form";
    return [`Only ${home} takes "${key}" at the top level; leave it out there otherwise.`];
  });
  return sentences.length === 0 ? message : [`${message}.`, ...sentences].join(" ");
}

/**
 * The union's message for an issue about arguments left out, and which ones.
 *
 * A plain union whose members all refuse says only "Invalid input", and a
 * missing property is reported by its type alone. The caller's discriminator
 * value picks the forms to read, and only what each of them requires is named.
 * The form is written from the schema, so no value a caller supplies reaches the
 * message. Where no form is picked the message stays as it was, and so it does
 * where the call also supplies an argument that only a form without a
 * discriminator value takes: the caller may have meant that form.
 */
function describeMissingArguments(
  issue: z.core.$ZodIssue,
  branches: readonly JsonSchema[],
  discriminator: string | undefined,
  input: unknown,
): string {
  if (discriminator === undefined || !isRecord(input)) {
    return issue.message;
  }
  const candidates = branches.filter((branch) =>
    discriminatorValues(branch, discriminator).some((value) => value === input[discriminator]),
  );
  const [form, ...others] = candidates;
  const mixesForms = branches
    .filter((branch) => discriminatorValues(branch, discriminator).length === 0)
    .flatMap((branch) => Object.keys(propertiesOf(branch)))
    .some(
      (name) =>
        input[name] !== undefined &&
        !candidates.some((branch) => Object.hasOwn(propertiesOf(branch), name)),
    );
  if (form === undefined || mixesForms) {
    return issue.message;
  }
  const missing = requiredOf(form).filter(
    (name) =>
      input[name] === undefined && others.every((other) => requiredOf(other).includes(name)),
  );
  const named =
    issue.code === "invalid_union" && issue.path.length === 0
      ? missing
      : missing.filter((name) => issue.path.length === 1 && issue.path[0] === name);
  if (named.length === 0) {
    return issue.message;
  }
  const label = `${discriminator}=${discriminatorValues(form, discriminator).join("|")}`;
  return `${issue.message} (${label} needs ${named.map((name) => `"${name}"`).join(", ")})`;
}

/** One fault of a refused input, worded by the tool rather than by the union. */
export interface Refusal {
  readonly message: string;
  /** The same input with that fault repaired, so what else is wrong is still reported. */
  readonly corrected: unknown;
}

interface VariantOptions {
  readonly header?: string;
  /**
   * Name each narrower type beside the argument that takes it, and publish
   * strings that differ only by description as one.
   */
  readonly describeTypes?: boolean;
  /**
   * The fault to word in place of the union, or `undefined` to leave the refusal
   * to the union's issues. The issues the union still raises for the corrected input
   * follow the message. Asked only once the union has refused the input, so it
   * can reword a refusal but never cause one.
   */
  readonly refusal?: (input: unknown) => Refusal | undefined;
}

/**
 * Publishes a variant union as the one flat object a host will accept.
 *
 * The protocol requires a published tool input schema to be an object at its
 * root, and a host additionally drops any tool whose input schema carries
 * `anyOf`, `oneOf`, or `allOf` there. Between them, a union cannot be published
 * as alternatives at all: not as the root, and not under a root that merely
 * wraps them. A tool that publishes alternatives is not a tool with a
 * lower-fidelity schema — it is a tool the caller never sees.
 *
 * So the variants are merged into one object. Its properties are the union of
 * every variant's, a property several variants shape differently keeps every
 * shape (as one `enum` where they are all string choices, as one string where
 * they differ only by a description the prose names, otherwise as a nested
 * `anyOf`, which a host never inspects), and its `required` list is the
 * intersection, so the published root refuses no call the tool accepts. What
 * merging discards — which arguments belong to which variant, and which values
 * a variant narrows to — is regenerated as prose from the same converted union,
 * carried in the published root's own `description`.
 *
 * Every string length bound is dropped on the way, for the reason {@link
 * takeLengthBounds} gives, and restated in the same description.
 *
 * The published schema is therefore deliberately looser than what validates,
 * and that prose is what closes the gap. Merging never makes it narrower; only
 * a variant that publishes less than it accepts, as a `media` title id does,
 * can. Validation itself is untouched: the wrapper still parses by handing the
 * caller's object to the union and re-raising the union's own finalized issues,
 * and the server SDK validates an incoming call against this Zod schema rather
 * than against the JSON Schema it publishes. Every accepted input and every
 * parsed result is therefore exactly the union's own, and so is every rejection
 * message except for the one fault {@link VariantOptions.refusal} words and what
 * {@link describeMisplacedKeys} and {@link describeMissingArguments} add after the
 * union's own message.
 */
export function variantUnion<TSchema extends z.ZodType>(
  union: TSchema,
  options: VariantOptions = {},
): TSchema {
  const { converted, bounds } = convertForPublication(union);

  const branches = collectBranches(converted, []);
  const merged = mergeBranches(branches, options.describeTypes === true);
  const discriminator = inferDiscriminator(branches, merged);
  // Only a refusal may name a value that several forms share: the published
  // lines need one that names a single form.
  const refusalDiscriminator = discriminator ?? inferDiscriminator(branches, merged, true);

  const published = z
    .looseObject({})
    .check((context) => {
      const parsed = union.safeParse(context.value);
      if (parsed.success) {
        context.value = parsed.data as Record<string, unknown>;
        return;
      }
      const refusal = options.refusal?.(context.value);
      if (refusal !== undefined) {
        context.issues.push({ code: "custom", message: refusal.message, input: context.value });
      }
      const input = refusal === undefined ? context.value : refusal.corrected;
      const remaining = refusal === undefined ? parsed.error : union.safeParse(input).error;
      // Each issue is already finalized, message included, so re-raising it
      // reproduces the union's own wording; only the raw-issue input field has
      // to be restored. Only the root is merged, so only a key refused or
      // missing there can be explained by form.
      for (const issue of remaining?.issues ?? []) {
        const message =
          issue.code === "unrecognized_keys" && issue.path.length === 0
            ? describeMisplacedKeys(
                issue.message,
                issue.keys,
                branches,
                refusalDiscriminator,
                context.value,
              )
            : describeMissingArguments(issue, branches, refusalDiscriminator, input);
        context.issues.push({ input: context.value, ...issue, message } as z.core.$ZodRawIssue);
      }
    })
    .meta({
      type: "object",
      properties: merged.properties,
      ...(merged.required.length === 0 ? {} : { required: [...merged.required] }),
      additionalProperties: false,
      description: joinDescription(
        describeVariants(branches, merged, discriminator, options),
        describeLengthBounds(bounds),
      ),
    });

  // The wrapper parses to whatever the union parses to, so it stands in for the
  // union at the type level as well as at runtime.
  return published as unknown as TSchema;
}
