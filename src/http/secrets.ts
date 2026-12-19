import { randomBytes } from "node:crypto";

/**
 * Keeping the configured API keys out of text this server publishes.
 *
 * Every client is handed every configured key, not only its own, so that any
 * text read through it — a sentence an instance wrote about a command, a
 * health message, a rejection — can be published without any of them, through
 * {@link publishableText}.
 */

/** What a configured secret becomes where it appeared in published text. */
export const redactedSecretMarker = "[redacted key]";

/**
 * The shortest secret a marker may stand in for.
 *
 * Marking where a secret appeared tells a reader where its characters were,
 * and for a short secret that is most of the secret: replacing a three-letter
 * key in an ordinary title leaves the surrounding letters to say what it was.
 * Text carrying a shorter one is withheld whole instead.
 */
export const minimumMarkableSecretLength = 8;

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Takes every occurrence of the given secrets out of a piece of text.
 *
 * This is an exact-value rule, beside the shape rules the upstream text
 * sanitizer applies, because a configured key need not look like one: an
 * operator may have set a short or hand-written key that no credential shape
 * would match. Matching ignores case, since an upstream source may well have
 * changed it. A secret of at least {@link minimumMarkableSecretLength}
 * characters is replaced by `marker`, {@link redactedSecretMarker} unless the
 * caller needs another; text that carries a
 * shorter one, anywhere, is withheld whole and answers `undefined`, for the
 * reason that constant gives. Longer secrets are taken first, so one that
 * contains another is not left half-replaced.
 *
 * Each secret is looked for as configured and in its {@link comparable} form
 * too: text is compared in that form before it is sanitized, so a key holding
 * a tab or a run of spaces has to be found as the sanitizer will have written
 * it. The length that decides between marking and withholding is the form's
 * own.
 */
export function withholdSecrets(
  text: string,
  secrets: readonly string[],
  marker: string = redactedSecretMarker,
): string | undefined {
  let withheld = text;
  const ordered = [
    ...new Set(
      secrets.flatMap((secret) => [secret, comparable(secret)]).filter((secret) => secret !== ""),
    ),
  ].sort((left, right) => right.length - left.length);
  for (const secret of ordered) {
    const pattern = new RegExp(escapePattern(secret), "giu");
    if (!pattern.test(withheld)) {
      continue;
    }
    if (secret.length < minimumMarkableSecretLength) {
      return undefined;
    }
    withheld = withheld.replace(pattern, () => marker);
  }
  return withheld;
}

/** Takes the configured keys out of a piece of text, as {@link withholdSecrets} does. */
export type SecretWithholder = (text: string, marker?: string) => string | undefined;

/**
 * What a configured key becomes while the text is still being sanitized.
 *
 * The visible marker cannot stand in during that pass: it carries a space, and
 * the sanitizer reads whitespace as the end of a token, so a key replaced
 * inside a URL would split it and leave the rest — a password, a host — to be
 * read as ordinary words. This stands in instead. It is letters and digits
 * only, so it stays part of whatever token surrounds it and is redacted with
 * that token: a URL carrying it is still taken whole, and a long run it is
 * glued into is still taken as an identifier. It is short enough to match no
 * identifier rule on its own, and drawn at random once per process, so text an
 * upstream source wrote cannot spell it; and were one ever to, it would only
 * be shown as a redaction.
 */
const keySentinel = `Zq${randomBytes(6).toString("hex")}qZ`;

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
 * Kept here, beside the exact-value rule, because that rule has to compare a
 * key against text exactly as the sanitizer will read it.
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
 * The text a configured key is looked for in: as the upstream-text sanitizer
 * reads it, with the hidden characters it deletes deleted and the whitespace it
 * collapses collapsed, so neither can keep a key apart until the sanitizer has
 * put it back together.
 */
function comparable(value: string): string {
  return normalizeHidden(value).replaceAll(/\s+/gu, " ");
}

/**
 * An upstream value with every configured key taken out of it, or `undefined`
 * where one is too short to mark, before anything is cut out of it.
 *
 * A value that carries no key comes back exactly as it was. One that does
 * comes back in its {@link comparable} form with the key replaced by `marker`,
 * so a caller that extracts part of it — a path's last segment — cannot leave
 * a key behind on the far side of a separator the key itself contained.
 */
export function withholdWhole(
  value: string,
  withhold: SecretWithholder,
  marker: string = redactedSecretMarker,
): string | undefined {
  const normalized = comparable(value);
  const withheld = withhold(normalized, marker);
  return withheld === normalized ? value : withheld;
}

/** A marker the upstream-text sanitizers write, which no key is looked for inside. */
const sanitizerMarker = /\[redacted[^\]]*\]/gu;

/**
 * Takes the configured keys out of sanitized text, everywhere but inside the
 * markers the sanitizers wrote: a short key that happens to spell part of one,
 * `url` in `[redacted url]`, is not in the text an instance wrote.
 */
function withholdOutsideMarkers(text: string, withhold: SecretWithholder): string | undefined {
  let published = "";
  let from = 0;
  for (const match of text.matchAll(sanitizerMarker)) {
    const withheld = withhold(text.slice(from, match.index));
    if (withheld === undefined) {
      return undefined;
    }
    published += withheld + match[0];
    from = match.index + match[0].length;
  }
  const rest = withhold(text.slice(from));
  return rest === undefined ? undefined : published + rest;
}

/**
 * Upstream text as a result may carry it, or `undefined` where nothing
 * publishable is left.
 *
 * Two rules apply and neither is enough alone. `sanitize` — one of the shared
 * upstream-text sanitizers — takes out what looks like a credential, a URL, or
 * a path; `withhold` takes out the API keys actually configured, whatever they
 * look like, and withholds the text outright when one is too short to mark.
 *
 * Text that carries no configured key — looked for as the sanitizer will read
 * it — is handed to `sanitize` untouched and comes out exactly as `sanitize`
 * alone would leave it. Text that carries one is handed over in that read form
 * with each key replaced by the sentinel above, so the sanitizer's length bound
 * cannot cut a key in half and leave a readable prefix, and the token a key sat
 * in is redacted exactly as it would have been with the key in place. Every
 * sentinel that survived then becomes the visible marker — one the length bound
 * cut short shows only random characters — and the exact rule runs once more
 * over what the sanitizer wrote, outside its own markers.
 */
export function publishableText(
  value: string | null | undefined,
  withhold: SecretWithholder,
  sanitize: (text: string) => string | undefined,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const withheld = withholdWhole(value, withhold, keySentinel);
  if (withheld === undefined) {
    return undefined;
  }
  if (withheld === value) {
    return sanitize(value);
  }
  const sanitized = sanitize(withheld);
  return sanitized === undefined
    ? undefined
    : withholdOutsideMarkers(sanitized.replaceAll(keySentinel, redactedSecretMarker), withhold);
}
