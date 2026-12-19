/**
 * Keeping the configured API keys out of text this server publishes.
 *
 * Every client is handed every configured key, not only its own, so that any
 * text read through it — a sentence an instance wrote about a command, a
 * health message, a rejection — can be checked against all of them before it
 * is published, through {@link publishableText}.
 */

/**
 * What a text that carried a configured key is published as, in its place.
 *
 * The whole text is withheld rather than the key cut out of it: a key replaced
 * in place still leaves its neighbours to say where it was and what it touched
 * — the half of an overlapping key, the tail of a path the key crossed, the
 * value after a credential name the key spelled — and changes the text the
 * other redaction rules read, so they can miss what they would have caught.
 */
export const withheldTextMarker = "[withheld: contained a configured credential]";

/** The shorter marker published where a configured key is part of the usual one. */
const fallbackMarker = "[withheld]";

/**
 * The marker a withheld text is published as, under the keys `carriesKey`
 * checks for: {@link withheldTextMarker}, unless a key is part of it, then a
 * shorter one, and where a key is part of that too, nothing — a marker must
 * never publish the key it stands in for.
 */
export function withheldMarker(carriesKey: ConfiguredKeyCheck): string {
  if (!carriesKey(withheldTextMarker)) {
    return withheldTextMarker;
  }
  return carriesKey(fallbackMarker) ? "" : fallbackMarker;
}

/** Whether a piece of text carries any configured API key. */
export type ConfiguredKeyCheck = (text: string) => boolean;

/**
 * The character classes upstream text is normalized against.
 *
 * They are named by Unicode general category rather than by a table of ranges,
 * because a hand-written table is wrong the moment it is written: an earlier
 * version of this listed the bidirectional overrides it could think of and
 * still let U+061C ARABIC LETTER MARK through. `Cf` is every format character —
 * the zero-width and word-joining characters, the bidirectional controls,
 * U+061C, and the byte order mark. `Cc` is every C0 and C1 control, which
 * covers NUL and the ANSI escape introducer.
 *
 * The whitespace test is deliberately applied to controls only, and never used
 * to exempt a format character. JavaScript counts U+FEFF as whitespace, so a
 * `\s` guard over both classes would have exempted the byte order mark — the
 * one format character an attacker is most likely to reach for.
 */
const formatPattern = /\p{Cf}/u;
const controlPattern = /\p{Cc}/u;
const whitespacePattern = /\s/u;

/**
 * Removes what can hide inside a token, and spaces what genuinely separates.
 *
 * A format character and a non-whitespace control are **deleted**, not turned
 * into a space, because turning one into a space is itself an attack: a
 * zero-width space or a NUL wedged into the middle of a URL would split it into
 * two tokens, and the redaction rules below would then take only the first,
 * leaving the tail readable. Deleting them puts the token back together before
 * anything tries to match it.
 *
 * A tab or a line break is real layout, so it becomes a space. What survives
 * such a break is a bare word rather than a path fragment — a path fragment is
 * recognizable by the separator it carries, and the upstream-text sanitizer's
 * residual-separator rule takes anything that carries one.
 *
 * Kept here, beside the key check, because that check has to read text exactly
 * as the sanitizer will.
 */
export function normalizeHidden(value: string): string {
  let normalized = "";
  for (const character of value) {
    if (formatPattern.test(character)) {
      continue;
    }
    if (controlPattern.test(character)) {
      normalized += whitespacePattern.test(character) ? " " : "";
      continue;
    }
    normalized += character;
  }
  return normalized;
}

/**
 * The longest text that is checked for a key. A longer one is withheld whole
 * without being read: no instance writes a message that long, and matching
 * one would cost the server more than publishing it is worth.
 */
export const maxCheckedTextLength = 1024 * 1024;

/**
 * What the upstream-text sanitizer deletes from a text: a format character,
 * and a control that is not whitespace. Whitespace controls — a tab, a line
 * break — it turns into a space instead.
 */
const deleted = String.raw`(?:\p{Cf}|(?!\s)\p{Cc})`;

/**
 * A run of whitespace as the sanitizer collapses it: what it reads as
 * whitespace — never a format character, which it deletes, though JavaScript
 * counts the byte order mark as whitespace — with anything it deletes before
 * or inside the run.
 */
const spaced = String.raw`${deleted}*[^\S\p{Cf}][\s\p{Cf}\p{Cc}]*`;

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}

/**
 * The pattern a key is found by in a text as written, matching it as the
 * upstream-text sanitizer would read both: any character it deletes may sit
 * between two of the key's, a whitespace run in the key matches any run of
 * whitespace, and case is matched by Unicode case folding — so a final and a
 * medial sigma, a capital and a small sharp s, are one letter. The text is
 * never copied to be normalized or recased.
 */
function keyPattern(secret: string): RegExp | undefined {
  const normalized = normalizeHidden(secret);
  // A key the sanitizer would delete whole is looked for exactly as written.
  if (normalized === "" && secret !== "") {
    return new RegExp(escapePattern(secret), "u");
  }
  const characters = [...normalized.replaceAll(/\s+/gu, " ")];
  if (characters.every((character) => character === " ")) {
    return undefined;
  }
  // A key that starts with whitespace matches only from the start of a run of
  // whitespace and deleted characters, so a miss reads each run once rather
  // than again from each of its characters.
  let source = characters[0] === " " ? String.raw`(?<![\s\p{Cf}\p{Cc}])` : "";
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index] as string;
    if (character === " ") {
      source += spaced;
      continue;
    }
    if (index > 0 && characters[index - 1] !== " ") {
      source += `${deleted}*`;
    }
    // A double s also matches a sharp s, as an uppercased sharp s is a double s.
    if (character.toLowerCase() === "s" && characters[index + 1]?.toLowerCase() === "s") {
      source += `(?:s${deleted}*s|\u00df|\u1e9e)`;
      index += 1;
      continue;
    }
    source += escapePattern(character);
  }
  return new RegExp(source, "iu");
}

/** The patterns of one set of keys, compiled once for as long as the set is held. */
const compiled = new WeakMap<readonly string[], readonly RegExp[]>();

function patternsFor(secrets: readonly string[]): readonly RegExp[] {
  let patterns = compiled.get(secrets);
  if (patterns === undefined) {
    patterns = secrets.flatMap((secret) =>
      // Case folding maps one character to one, so a key whose full casing
      // changes its length — a sharp s uppercases to two letters — is also
      // looked for in that casing.
      [
        secret,
        ...[secret.toUpperCase(), secret.toLowerCase()].filter(
          (cased) => cased.length !== secret.length,
        ),
      ].flatMap((form) => {
        const pattern = keyPattern(form);
        return pattern === undefined ? [] : [pattern];
      }),
    );
    compiled.set(secrets, patterns);
  }
  return patterns;
}

/**
 * Whether a text carries any of the given secrets.
 *
 * An exact-value rule, beside the shape rules the upstream-text sanitizers
 * apply, because a configured key need not look like one: an operator may have
 * set a short or hand-written key that no credential shape would match. Each
 * secret is looked for as {@link keyPattern} describes. A text longer than
 * {@link maxCheckedTextLength} counts as carrying one, unread.
 */
export function carriesSecret(text: string, secrets: readonly string[]): boolean {
  if (text.length > maxCheckedTextLength) {
    return true;
  }
  return patternsFor(secrets).some((pattern) => pattern.test(text));
}

/**
 * Upstream text as a result may carry it, or `undefined` where nothing
 * publishable is left.
 *
 * Text that carries a configured key, anywhere, is withheld whole and published
 * as {@link withheldTextMarker}, so a field that had something to say still
 * says that something was there. Every other text is handed to `sanitize` —
 * one of the shared upstream-text sanitizers — untouched, and comes out exactly
 * as that sanitizer alone would leave it.
 */
export function publishableText(
  value: string | null | undefined,
  carriesKey: ConfiguredKeyCheck,
  sanitize: (text: string) => string | undefined,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return carriesKey(value) ? withheldMarker(carriesKey) : sanitize(value);
}
