import {
  classifyValue,
  coversValue,
  createIdentifyingNeutralizer,
  factOf,
  identifyingFieldOf,
  insideTagBlock,
  isKeyValuePair,
  isProviderField,
  routeRecordFieldOf,
  tagBlockFieldOf,
} from "./fixture-contract.mjs";

/**
 * Replaces what the fixture screens refuse, keeping the shape intact.
 *
 * The screens decide; this only supplies the replacement, and it takes the
 * decision from the refusal they raise rather than from a second copy of their
 * rules. A key the screens name as secret-bearing or identifying is dropped
 * outright: a credential's field name is what makes it findable, and no fixture
 * needs it. Anything else refused — a value, or a key whose own text is a path
 * or a URL — becomes a neutral stand-in, distinct per original text so that two
 * fields which carried the same text still carry the same text afterwards. What
 * a fixture owes is its field shapes, not its text.
 *
 * A field that identifies the library or the services behind it — a title, an
 * overview, artwork, a metadata id, an indexer's or a client's name, a
 * download's id — is replaced by the stand-in the fixture contract defines
 * for it, whatever it holds, rather than only when a screen refuses its text:
 * the contract refuses any other value there, and it is the one definition of
 * which fields those are. Every date the body holds is moved by the one
 * offset that capture chose, whatever field it is in.
 *
 * Which words a closed list admits depends on the application the body is
 * recorded from, `application`, so a word another application ships is
 * replaced as text rather than kept. `route` is the route the body answers,
 * which decides what a record at the top of the body holds whatever fields sit
 * beside it.
 *
 * It is a module of its own so the contract test can run the capture's own
 * replacement over every rule and field the contract defines, without an
 * instance; `fail` is how the caller stops on a body it cannot write.
 */
export function createSanitizer(screen, fail, application, route = undefined) {
  const replacements = new Map();
  const keyReplacements = new Map();
  const identifying = createIdentifyingNeutralizer({ application });

  /** `keep`, `drop` — the name itself is the disclosure — or `rename`. */
  const keyDisposition = (key) => {
    try {
      // Probed with no value, so only the name is judged: an identifying
      // field holding nothing is neutral, and its name is not a disclosure.
      screen({ [key]: null }, "value");
      return "keep";
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return /^(?:Secret-bearing|Identifying) key/u.test(message) ? "drop" : "rename";
    }
  };

  // Only the screens that refuse a credential, a host, a path, or an address
  // decide this; which text identifies a library is decided by its field.
  // Where the value sits is passed on, so a word a closed list holds there is
  // judged as that word rather than as free text that looks like a host.
  const refusesValue = (value, context) => {
    try {
      screen(
        value,
        "value",
        undefined,
        context.classified === true
          ? { classified: true }
          : {
              key: context.key,
              parent: context.parent,
              container: context.container,
              application,
            },
      );
      return false;
    } catch {
      return true;
    }
  };

  const replace = (value) => {
    const existing = replacements.get(value);
    if (existing !== undefined) {
      return existing;
    }
    const ordinal = replacements.size + 1;
    // A value that reads as an absolute path stays one, so a path field keeps
    // describing a path. `/media/example` is the one prefix the screens allow.
    const isPath =
      value.startsWith("/") || /^[a-z]:[\\/]/iu.test(value) || value.startsWith("\\\\");
    const fresh = isPath ? `/media/example/example-${ordinal}` : `example-value-${ordinal}`;
    replacements.set(value, fresh);
    return fresh;
  };

  /**
   * A key's stand-in: a field name, since a key the screens refuse may be
   * replaced only by one they accept, and the same for every recurrence.
   */
  const replaceKey = (key) => {
    const existing = keyReplacements.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const fresh = `exampleKey${keyReplacements.size + 1}`;
    keyReplacements.set(key, fresh);
    return fresh;
  };

  /**
   * The two texts a provider field's value carries as meaning, not as content.
   *
   * A blank value is how these applications say a credential is unset, and a
   * run of asterisks is what they substitute for one that is set — the
   * configuration adapter reads both as state rather than as text. Replacing
   * either would make a recaptured fixture claim the opposite of what the
   * instance said, which is the class of defect this whole change exists to
   * end. Neither can carry a credential: one is empty and the other is the
   * applications' own stand-in for the secret they are not disclosing.
   */
  const statesRatherThanCarries = (value) => value.trim() === "" || /^\*+$/u.test(value.trim());

  /** Replaces every string inside a value, however it is nested. */
  /**
   * An object rebuilt from its entries, each key kept, dropped, or renamed as
   * the screens decide — the one way this capture writes an object's keys,
   * whichever walk reached it.
   */
  const objectOf = (value, sanitizeChild, keyOf = keyDisposition) => {
    const entries = [];
    for (const [key, child] of Object.entries(value)) {
      const disposition = keyOf(key);
      if (disposition === "drop") {
        continue;
      }
      // A key is text the instance chose too. Where a payload is a dictionary
      // its keys carry paths, URLs, and file names, and one held only to the
      // name lists would be written verbatim — so such a key is replaced
      // with a field name of its own rather than dropped, which would take
      // its value with it and lose a field the shape has.
      entries.push([
        disposition === "rename" ? replaceKey(key) : key,
        sanitizeChild(key, child, disposition),
      ]);
    }
    // A replaced key could land on one the object already has, and building
    // the object would then drop a field rather than record it. This tool
    // refuses rather than writing something the instance did not answer.
    const keys = entries.map(([key]) => key);
    if (new Set(keys).size !== keys.length) {
      fail("A sanitized key collided with another. Nothing was written.");
    }
    // Built as entries rather than assigned: `result.__proto__ = …` invokes
    // the prototype setter, so an upstream key of that name would silently
    // take its whole subtree out of the fixture.
    return Object.fromEntries(entries);
  };

  /**
   * A provider field's value, redacted. Its own number, or a list of them —
   * a category, an id the schema selects — is kept as the setting's state;
   * inside an object it holds, everything is the operator's: every key is
   * renamed however it is spelled, a key-value entry keeping its own two,
   * and every number is zeroed, since a renamed key no longer says what it
   * held.
   */
  const redact = (value, insideObject = false) => {
    if (Array.isArray(value)) {
      return value.map((item) => redact(item, insideObject));
    }
    if (typeof value === "object" && value !== null) {
      const pair = isKeyValuePair(value);
      return objectOf(
        value,
        (_key, child) => redact(child, true),
        () => (pair ? "keep" : "rename"),
      );
    }
    if (typeof value === "number") {
      return insideObject ? 0 : value;
    }
    if (typeof value !== "string" || statesRatherThanCarries(value)) {
      return value;
    }
    return replace(value);
  };

  /**
   * `context` is where a value sits: the key it is under, the object that key
   * is in, and the key that object sits under, which decide what some fields
   * name. A list's items, however deeply lists nest, sit where the list does.
   * Called with none, the value is the body itself, whose direct items are
   * its route's records.
   */
  const sanitize = (value, context = { body: true }) => {
    if (Array.isArray(value)) {
      // Only a list's direct items are covered by the field that named it.
      return value.map((item) =>
        sanitize(
          item,
          Array.isArray(item)
            ? { ...context, classified: false }
            : context.body === true
              ? { ...context, body: false, record: true }
              : context,
        ),
      );
    }
    if (typeof value === "object" && value !== null) {
      // These applications describe a provider's settings as a list of
      // `{ name, value }` pairs, so a credential arrives under the property
      // name `value` with its real name as a sibling. Screening the property
      // name alone sees `value`, finds nothing to object to, and writes the
      // credential — the one shape where what a field holds is stated beside
      // it rather than by the key it is under.
      //
      // Every such value is replaced, not only those whose sibling name the
      // secret list happens to spell. That list cannot be the test here: a
      // private tracker calls its credential `passkey`, `authkey`, `rssKey`
      // or `torrent_pass`, a Cardigann definition may call it anything at
      // all, and adding `key` or `pass` to the list instead would refuse
      // `sortKey` in every paged fixture. A provider field's value is instance
      // configuration that no fixture's shape depends on — the shape is the
      // field's presence, its name and its type, and all three survive — so
      // the safe rule is the one that does not need to recognize the
      // credential to protect it. A tag shaped like one is the file's, and is
      // judged as its tags are; an object a fact holds is the fact's.
      const redactSiblingValue =
        context.tags === undefined && context.fact === undefined && isProviderField(value);
      return objectOf(value, (key, child, disposition) => {
        // A record its route returns is judged by what the route says it holds.
        const field =
          disposition === "keep" && context.fact === undefined
            ? ((context.record === true || context.body === true
                ? routeRecordFieldOf(route, key)
                : undefined) ?? identifyingFieldOf(key, value, context.key))
            : undefined;
        // A fact's context passes to every descendant, whatever its key.
        const fact = context.fact ?? factOf(field);
        const at = {
          key,
          parent: value,
          container: context.key,
          // A file's own tags pass their context to every descendant.
          tags: insideTagBlock(context.tags, key),
        };
        return fact !== undefined
          ? sanitize(child, { ...at, fact })
          : field !== undefined
            ? // Screened as well, for what a stand-in leaves in place, such as
              // the text beside a rating's numbers or a rejection's own fields;
              // a value the field does not cover as it is is judged leaf by leaf.
              sanitize(identifying.neutralize(field, child), {
                ...at,
                classified: coversValue(field, child),
              })
            : redactSiblingValue && key === "value"
              ? redact(child)
              : sanitize(child, at);
      });
    }
    if (context.fact !== undefined && typeof value !== "object") {
      return identifying.neutralizeFactLeaf(context.fact, context.key, value);
    }
    if (typeof value === "number" && context.classified !== true) {
      // A number is structural unless a named field holds it, however deeply,
      // or a file's own tags hold it.
      const named = identifyingFieldOf(context.key, context.parent ?? {}, context.container);
      const field =
        context.tags !== undefined ? tagBlockFieldOf(named, context.tags, value) : named;
      return field === undefined ? value : identifying.neutralize(field, value);
    }
    if (typeof value === "string" && context.classified !== true) {
      // Every string is identifying unless a rule recognizes it as
      // structure, wherever it sits; a named field's was replaced with it.
      const classified = classifyValue(
        context.key,
        context.parent ?? {},
        context.container,
        value,
        application,
      );
      // Inside a file's own tags, no shape and no listed word is structure.
      const field =
        context.tags !== undefined ? tagBlockFieldOf(classified, context.tags, value) : classified;
      if (field !== undefined) {
        return identifying.neutralize(field, value);
      }
    }
    const shifted = identifying.shiftDate(value);
    if (shifted !== undefined) {
      return shifted;
    }
    if (typeof value === "string" && refusesValue(value, context)) {
      return replace(value);
    }
    return value;
  };

  return { sanitize, replacements, keyReplacements };
}
