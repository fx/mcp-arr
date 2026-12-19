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
const deletedPattern = /\p{Cf}|(?!\s)\p{Cc}/gu;
const controlPattern = /\p{Cc}/gu;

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
  // Two linear passes over the whole text, rather than a rebuild one
  // character at a time: every format character and every control that is not
  // whitespace is deleted, and then each control left — only whitespace ones
  // are — becomes a space. Each pattern matches a single character, so neither
  // can backtrack.
  return value.replaceAll(deletedPattern, "").replaceAll(controlPattern, " ");
}

/**
 * Whether a text, read with its hidden characters removed, carries a URL or a
 * user and password: a `://` anywhere — conservative on purpose, so a name
 * containing one is caught too — or an `@` after a `:` with no whitespace,
 * `/`, or `\\` between them. One pass over the text, with no pattern that can
 * backtrack.
 */
export function carriesUrlOrUserinfo(value: string): boolean {
  const text = normalizeHidden(value);
  if (text.includes("://")) {
    return true;
  }
  let colon = false;
  for (const character of text) {
    if (character === "@") {
      if (colon) {
        return true;
      }
    } else if (character === ":") {
      colon = true;
    } else if (character === "/" || character === "\\" || character.trim() === "") {
      colon = false;
    }
  }
  return false;
}

/**
 * The longest text that is checked for a key. A longer one is withheld whole
 * without being read: no instance writes a message that long, and matching
 * one would cost the server more than publishing it is worth.
 */
export const maxCheckedTextLength = 1024 * 1024;

/**
 * A text as the upstream-text sanitizer reads it, with the hidden characters it
 * deletes deleted and each run of whitespace collapsed to one space: neither
 * can keep a key apart until the sanitizer has put it back together.
 */
function comparable(value: string): string {
  // Most text already reads as written — no hidden character, and no
  // whitespace but single plain spaces — and is then not copied at all.
  return changedByReading.test(value)
    ? normalizeHidden(value).replaceAll(collapsedWhitespace, " ")
    : value;
}

/**
 * Each run of whitespace but a lone plain space, which already reads as
 * itself: the same text as every run made one space, with no work spent on
 * the spaces between words.
 */
const collapsedWhitespace = /[^\S ]\s*| \s+/gu;

/** What the sanitizer's reading changes: a hidden character, or any whitespace but a single space. */
const changedByReading = /[\p{Cf}\p{Cc}]|[^\S ]| {2}/u;

/**
 * Whether a text carries any of the given secrets.
 *
 * An exact-value rule, beside the shape rules the upstream-text sanitizers
 * apply, because a configured key need not look like one: an operator may have
 * set a short or hand-written key that no credential shape would match. A key
 * is carried where the text holds it exactly as configured, or where the text
 * read as the sanitizer reads it holds the key read the same way — so a hidden
 * character or a run of whitespace cannot keep it apart. A key that reads as
 * nothing but whitespace is looked for only as configured, since read that way
 * it would be found in any text with a space. Matching is exact and
 * case-sensitive, as an API key is and as an instance echoes one. The text is
 * read that way once, and only where no key is found as configured; a text
 * longer than {@link maxCheckedTextLength} counts as carrying one, unread.
 */
export function carriesSecret(text: string, secrets: readonly string[]): boolean {
  if (text.length > maxCheckedTextLength) {
    return true;
  }
  if (secrets.some((secret) => secret !== "" && text.includes(secret))) {
    return true;
  }
  const keys = secrets.map(comparable).filter((key) => key.trim() !== "");
  if (keys.length === 0) {
    return false;
  }
  const read = comparable(text);
  return keys.some((key) => read.includes(key));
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
