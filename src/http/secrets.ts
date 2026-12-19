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
 */
export function withholdSecrets(
  text: string,
  secrets: readonly string[],
  marker: string = redactedSecretMarker,
): string | undefined {
  let withheld = text;
  const ordered = [...new Set(secrets.filter((secret) => secret !== ""))].sort(
    (left, right) => right.length - left.length,
  );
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
 * Upstream text as a result may carry it, or `undefined` where nothing
 * publishable is left.
 *
 * Two rules apply and neither is enough alone. `sanitize` — one of the shared
 * upstream-text sanitizers — takes out what looks like a credential, a URL, or
 * a path; `withhold` takes out the API keys actually configured, whatever they
 * look like, and withholds the text outright when one is too short to mark.
 *
 * The exact rule runs on both sides of the sanitizer. Before it, with the
 * sentinel above, so the sanitizer's length bound cannot cut a key in half and
 * leave a readable prefix, and so the token a key sat in is redacted exactly
 * as it would have been with the key in place. After it, every sentinel that
 * survived becomes the visible marker — one the length bound cut short shows
 * only random characters — and the exact rule runs again, so a key split by a
 * hidden character the sanitizer deletes is caught once it is whole again.
 * Text that carries no configured key comes out exactly as `sanitize` alone
 * would leave it.
 */
export function publishableText(
  value: string | null | undefined,
  withhold: SecretWithholder,
  sanitize: (text: string) => string | undefined,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const withheld = withhold(value, keySentinel);
  if (withheld === undefined) {
    return undefined;
  }
  const sanitized = sanitize(withheld);
  return sanitized === undefined
    ? undefined
    : withhold(sanitized.replaceAll(keySentinel, redactedSecretMarker));
}
