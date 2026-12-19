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
 * A text as the upstream-text sanitizer reads it, with the hidden characters it
 * deletes deleted and the whitespace it collapses collapsed: neither can keep a
 * key apart until the sanitizer has put it back together.
 */
function comparable(value: string): string {
  return normalizeHidden(value).replaceAll(/\s+/gu, " ");
}

/**
 * A string with each character lowercased on its own, and the final sigma
 * written as the medial one: a casing that does not depend on a character's
 * neighbours, so a key compares the same wherever it sits in the text.
 */
function folded(value: string): string {
  let fold = "";
  for (const character of value) {
    fold += character.toLowerCase();
  }
  return fold.replaceAll("\u03c2", "\u03c3");
}

/** A string in each casing a key is compared in. */
interface Casings {
  readonly exact: string;
  readonly lower: string;
  readonly upper: string;
  readonly folded: string;
}

function casings(value: string): Casings {
  return {
    exact: value,
    lower: value.toLowerCase(),
    upper: value.toUpperCase(),
    folded: folded(value),
  };
}

/**
 * Whether a text holds a secret exactly, or once both are lowercased, once
 * both are uppercased, or once both are {@link folded}: an upstream source may
 * well have changed a key's case, and no one casing of a whole string finds
 * every key — a Greek capital sigma lowercases differently at the end of a word
 * than inside one, and a capital sharp s lowercases to a letter that uppercases
 * to two.
 */
function holds(text: Casings, secret: Casings): boolean {
  return (
    secret.exact.trim() !== "" &&
    (text.exact.includes(secret.exact) ||
      text.lower.includes(secret.lower) ||
      text.upper.includes(secret.upper) ||
      text.folded.includes(secret.folded))
  );
}

/**
 * Whether a text carries any of the given secrets.
 *
 * An exact-value rule, beside the shape rules the upstream-text sanitizers
 * apply, because a configured key need not look like one: an operator may have
 * set a short or hand-written key that no credential shape would match. Each
 * secret is looked for as configured in the text as written, and in its
 * {@link comparable} form in the text read that way, so a key holding a tab or
 * a run of spaces is found as the sanitizer will have written it.
 */
export function carriesSecret(text: string, secrets: readonly string[]): boolean {
  // The text as written is cased once and checked against every key first;
  // only where none is found is it read as the sanitizer reads it, and that
  // once too, since a long reply costs several times its size to normalize.
  const written = casings(text);
  if (secrets.some((secret) => holds(written, casings(secret)))) {
    return true;
  }
  const read = casings(comparable(text));
  return secrets.some((secret) => holds(read, casings(comparable(secret))));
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
  return carriesKey(value) ? withheldTextMarker : sanitize(value);
}
