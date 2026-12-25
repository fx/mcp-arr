import { z } from "zod";
import type { ApplicationId } from "../../applications.js";
import {
  type ConfiguredKeyCheck,
  comparable,
  publishableText,
  withheldMarker,
} from "../../http/secrets.js";
import type { MessageRedaction } from "../../state/jobs.js";
import {
  identifierPatterns,
  linkScheme,
  safeLabel,
  safeTaxonomyLabel,
  safeText,
} from "../activity/parse.js";
import {
  count,
  customFormatList,
  flag,
  indexerFlagStrings,
  indexerFlagValue,
  languageList,
  optionalUpstreamId,
  present,
  text,
  upstreamFlag,
  upstreamNumber,
  upstreamText,
} from "../library/parse.js";
import { type MediaProtocolWords, protocolOf } from "../media-application.js";
import type {
  ReleaseCacheIdentity,
  ReleaseCandidateBase,
  ReleaseDecision,
  ReleaseDetail,
  ReleaseProtocol,
  ReleaseQuality,
  ReleaseRejection,
  ReleaseRejectionType,
} from "./model.js";
import type { ReleaseDetailLevel } from "./requests.js";

/**
 * Upstream release-payload parsing, shared by all three search adapters.
 *
 * All three applications answer a search with the same `ReleaseResource` shape,
 * so the schema and the mapping of its shared half live here once and each
 * adapter extends them with only the fields its own application adds.
 *
 * The schema is also the redaction boundary. `downloadUrl`, `magnetUrl`,
 * `infoUrl`, and every other protected link an instance returns are simply not
 * declared, and zod drops what it was not asked for — so those values never
 * reach a mapped object, and no later layer has to remember to strip them.
 */

const revisionSchema = z
  .object({ version: upstreamNumber, real: upstreamNumber, isRepack: upstreamFlag })
  .nullish();

const releaseQualitySchema = z
  .object({
    quality: z
      .object({ name: upstreamText, source: upstreamText, resolution: upstreamNumber })
      .nullish(),
    revision: revisionSchema,
  })
  .nullish();

/**
 * One rejection as an instance reports it.
 *
 * Sonarr and Radarr have shipped both forms — a bare reason string, and an
 * object that also says whether the rejection is permanent — so both are
 * accepted rather than pinning the adapters to one release's serialization.
 */
const rejectionSchema = z.union([
  z.string(),
  z.object({ reason: upstreamText, type: upstreamText }),
]);

/** The half of `ReleaseResource` every application returns. */
export const releaseSchema = z.object({
  guid: z.string().min(1),
  title: z.string().min(1),
  indexer: upstreamText,
  indexerId: optionalUpstreamId,
  protocol: upstreamText,
  size: upstreamNumber,
  age: upstreamNumber,
  ageHours: upstreamNumber,
  ageMinutes: upstreamNumber,
  publishDate: upstreamText,
  seeders: upstreamNumber,
  leechers: upstreamNumber,
  releaseGroup: upstreamText,
  approved: upstreamFlag,
  rejected: upstreamFlag,
  temporarilyRejected: upstreamFlag,
  rejections: z.array(rejectionSchema).nullish(),
  quality: releaseQualitySchema,
  languages: languageList,
  customFormats: customFormatList,
  customFormatScore: upstreamNumber,
  indexerFlags: indexerFlagValue,
});

export type UpstreamRelease = z.infer<typeof releaseSchema>;

/**
 * What a free-form upstream sentence may not carry out.
 *
 * A rejection reason is the one caller-visible field whose text an application
 * composes itself, so it is the one place the values the spec keeps off the
 * model-facing contract — a tracker URL, a magnet link, a canonical server
 * path, a credential, the upstream cache identity — can still appear even
 * though no property holding one is parsed. Each is replaced in place rather
 * than the whole reason dropped: the sentence around it is what tells a caller
 * what to do about it.
 *
 * The three patterns cover the *shapes* those values have, and
 * {@link safeReason} takes the *values* this server already holds — a release's
 * own GUID — as literals to remove, which is what closes the case a shape
 * cannot: an opaque identifier that looks like an ordinary word. Beyond those
 * two, the reason is prose composed by an instance the operator configured and
 * is passed through; a denylist over arbitrary prose has no terminating form,
 * so the boundary is drawn here deliberately rather than extended one phrase at
 * a time.
 *
 * A path run begins where a word does not, so a path an application wrapped in
 * quotes or brackets is redacted like any other, while ordinary prose such as
 * `1080p`, `24/7`, and `Series/Season` is left alone because each of those
 * follows a word character. It ends at {@link pathBoundary} — whitespace, or a
 * delimiter a sentence wraps a path in — and every segment ends there, the last
 * one included, so `("C:\\Media\\file.mkv")` gives up the path and keeps its
 * quote and parenthesis. The one relaxation is that an inner segment may
 * contain spaces, because a server path routinely does; it still stops at a
 * boundary character, so a run cannot leap across prose to a later separator
 * and take the sentence with it.
 *
 * The link and credential patterns deliberately do not share that boundary:
 * both run to whitespace, because a URL query and a cookie value legitimately
 * contain commas and brackets, and stopping early there would leave the tail of
 * a credential in the sentence. So they over-consume a closing bracket rather
 * than under-consume a secret — the safe direction for those two, and the
 * reason a rejection wrapping a link in parentheses keeps only its opening one.
 *
 * The credential pattern goes one step further and follows a `;`-separated run
 * of further `key=value` pairs, because a cookie or authorization header is
 * written that way and its value ends at the space *inside* it; without that a
 * `cookie=a=b; c=secret` reason would publish everything after the first space.
 * The continuation has to look like a pair, so ordinary prose after a semicolon
 * is left alone. A value that is itself a credential's name, as in
 * `password: token: value`, is not where the credential ends: the run goes on
 * to the value after the last name.
 */

/**
 * Where a path run ends, besides whitespace and a separator.
 *
 * Shared by all three segment rules so the first, inner, and final segments
 * cannot drift apart — the asymmetry that let a final segment swallow the
 * punctuation closing the sentence around it.
 *
 * A path segment that itself contains one of these is redacted only up to it,
 * so a bracketed library tag such as `/media/Show [2020]/file.mkv` leaves
 * `[2020]` behind between two redactions. That is the accepted cost of keeping
 * prose balanced: the root and the file name, which are what the spec keeps off
 * the contract, are both removed.
 */
const pathBoundary = `"'()\\[\\],;`;

const protectedPathPattern = new RegExp(
  `(?<!\\w)(?:~|[a-z]:)?[\\\\/]{1,2}` +
    `[^\\s\\\\/${pathBoundary}]+` +
    `(?:[\\\\/][^\\s\\\\/${pathBoundary}][^\\\\/${pathBoundary}]*?(?=[\\\\/]))*` +
    `(?:[\\\\/][^\\s\\\\/${pathBoundary}]*)?`,
  "giu",
);

const linkPattern = new RegExp(String.raw`(?:${linkScheme}|\bmagnet:\?)\S+`, "giu");

/** A credential's name and the sign after it, up to where its value begins. */
const credentialName =
  String.raw`(?<![\w-])(?:api[\s_-]?key|rss[\s_-]?key|passkey|auth(?:orization)?|token|secret|password|passwd|session|cookie)` +
  String.raw`\s*[=:]\s*`;

/** A credential's value, past every further name written before it. */
const credentialValue = String.raw`(?:[^\s;]*?${credentialName})*[^\s;]+`;

const credentialPattern = new RegExp(
  String.raw`${credentialName}${credentialValue}(?:\s*;\s*[^\s;=]+\s*=\s*${credentialValue})*`,
  "giu",
);

const protectedPatterns: readonly RegExp[] = [linkPattern, credentialPattern, protectedPathPattern];

const maxRejectionReasonLength = 300;

/**
 * The shortest literal worth removing from a sentence.
 *
 * A very short identifier is indistinguishable from an ordinary word, and
 * removing every occurrence of one would mangle the sentence it was meant to
 * keep readable.
 */
const minimumRedactableSecretLength = 8;

/**
 * The parts of a text outside its hidden spans, in order and never empty. They
 * are made one at a time, because a long message can have very many.
 */
function* shownParts(length: number, hidden: Span[]): Generator<Span> {
  let from = 0;
  for (const { start, end } of hidden.sort((one, other) => one.start - other.start)) {
    if (start > from) {
      yield { start: from, end: start };
    }
    from = Math.max(from, end);
  }
  if (length > from) {
    yield { start: from, end: length };
  }
}

/**
 * A text with every run of it that is protected written as one `[redacted]`.
 *
 * Each secret is looked for twice. In the text as it was written, because a
 * pattern stops at a space and can take only the first part of a secret that
 * has one. And in each part still shown, because where occurrences of one
 * secret overlap, hiding the first by another rule uncovers the next.
 * Overlapping occurrences are not looked for otherwise: each search goes on
 * from the end of the one it found.
 */
function redactProtected(value: string, secrets: readonly string[]): string {
  const hidden: Span[] = [];
  // Each pattern reads what the ones before it left. What they took is
  // overwritten one for one, which keeps every position, with a character that
  // ends a path as the marker's own bracket does.
  protectedPatterns.reduce(
    (rest, pattern) =>
      rest.replaceAll(pattern, (match: string, start: number) => {
        hidden.push({ start, end: start + match.length });
        return "]".repeat(match.length);
      }),
    value,
  );
  for (const secret of secrets) {
    if (secret.length < minimumRedactableSecretLength) {
      continue;
    }
    const found: Span[] = [];
    // Literal search, so nothing a caller or an instance supplied is ever
    // compiled as a pattern.
    const find = (part: string, offset: number) => {
      let at = part.indexOf(secret);
      while (at >= 0) {
        found.push({ start: offset + at, end: offset + at + secret.length });
        at = part.indexOf(secret, at + secret.length);
      }
    };
    find(value, 0);
    if (hidden.length > 0) {
      for (const { start, end } of shownParts(value.length, hidden)) {
        find(value.slice(start, end), start);
      }
    }
    for (const span of found) {
      hidden.push(span);
    }
  }
  let shown = "";
  let from = 0;
  for (const { start, end } of shownParts(value.length, hidden)) {
    shown += (start > from ? "[redacted]" : "") + value.slice(start, end);
    from = end;
  }
  return from < value.length ? `${shown}[redacted]` : shown;
}

/**
 * An upstream sentence without what {@link protectedPatterns} describe and
 * without the `secrets` this server holds, each hidden whole from
 * {@link minimumRedactableSecretLength} characters on. It is not bounded in
 * length: a rule that runs after it has to read each value whole, because the
 * start of an identifier cut short no longer has an identifier's shape.
 */
function cleanedReason(
  value: string | null | undefined,
  secrets: readonly string[],
): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  // Trimmed only afterwards, because a secret may begin or end with a space.
  return text(redactProtected(value, secrets));
}

function boundedReason(reason: string | undefined): string | undefined {
  if (reason === undefined) {
    return undefined;
  }
  // The ellipsis replaces a character rather than being appended, so the bound
  // holds for what the caller actually receives.
  return reason.length > maxRejectionReasonLength
    ? `${reason.slice(0, maxRejectionReasonLength - 1)}…`
    : reason;
}

/** {@link cleanedReason}, bounded in length. */
export function safeReason(
  value: string | null | undefined,
  secrets: readonly string[] = [],
): string | undefined {
  return boundedReason(cleanedReason(value, secrets));
}

/**
 * {@link safeReason} with every rule of the activity sanitizer as well, which
 * also hides long identifiers. The length bound comes after both.
 */
export function scrubReason(
  value: string | null | undefined,
  known: readonly string[],
): string | undefined {
  return boundedReason(safeText(cleanedReason(value, known), Number.POSITIVE_INFINITY));
}

/**
 * The ordinary words download folders are commonly called and messages
 * commonly use. They name nothing private, and hiding them would garble a
 * message such as "Import is complete".
 */
const commonFolderNames: ReadonlySet<string> = new Set([
  "complete",
  "completed",
  "incomplete",
  "download",
  "downloads",
  "importing",
  "imported",
  "finished",
]);

/**
 * What the shape rules stop a path at. A path is read from past an opening
 * bracket, to keep the bracket.
 */
const unbrokenRun = /[^\s"'([][^\s"']*/gu;
const separator = /[\\/]/u;
/** The rest of a path's last part, without the punctuation that ends it. */
const pathTail = /(?:[^\s"']*[\p{L}\p{M}\p{N}])?/uy;

/**
 * Whether the text goes on with the same word or number across a cut, told from
 * the characters on either side of it.
 *
 * Only a letter with case, of any script, or an accent written apart from its
 * letter continues a word. A script without case, such as Chinese or Japanese,
 * writes its words without spaces between them, so a value beside another of
 * its letters may well stand by itself and has to be hidden.
 */
function continues(before: string, after: string): boolean {
  return (
    (/[\p{Cased}\p{M}]$/u.test(before) && /^[\p{Cased}\p{M}]/u.test(after)) ||
    (/\p{Nd}$/u.test(before) && /^\p{Nd}/u.test(after))
  );
}

interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * Where a literal stands in a text by itself, rather than inside a longer word
 * or number. Occurrences that overlap or touch are one span, grown each time by
 * the last one that begins within it, so a text that repeats a literal at every
 * character is neither read nor remembered once for each.
 */
function occurrences(message: string, literal: string): readonly Span[] {
  // Two units on each side of a cut hold the whole character there.
  const head = literal.slice(0, 2);
  const tail = literal.slice(-2);
  const standsAlone = (start: number) => {
    const end = start + literal.length;
    const after = message.slice(end, end + 2);
    // An accent of any script belongs to the literal's last character.
    return (
      !/^\p{M}/u.test(after) &&
      !continues(message.slice(Math.max(0, start - 2), start), head) &&
      !continues(tail, after)
    );
  };
  const spans: Span[] = [];
  let start = message.indexOf(literal);
  while (start >= 0) {
    if (!standsAlone(start)) {
      start = message.indexOf(literal, start + 1);
      continue;
    }
    let last = start;
    let next = message.lastIndexOf(literal, last + literal.length);
    while (next > last) {
      if (standsAlone(next)) {
        last = next;
        next = message.lastIndexOf(literal, last + literal.length);
      } else {
        next = message.lastIndexOf(literal, next - 1);
      }
    }
    const end = last + literal.length;
    spans.push({ start, end });
    start = message.indexOf(literal, end);
  }
  return spans;
}

/**
 * A step that hides the literal values a scan knew in a message an application
 * wrote, for the shape rules to run after.
 *
 * It has to run first, because those rules stop at a space:
 * `/downloads/Example Series` would lose its first word to them and leave
 * `Series`, which no longer matches anything. So that hiding a value never
 * uncovers what they would have hidden, a value is hidden together with all of
 * the link, credential, long identifier, or run holding a path separator it is
 * in or touches, and a path also with the rest of its last part; an ordinary
 * suffix, as in `Example Folder-based`, stays.
 * Literals are matched as a scan matches them, case-sensitively and from
 * {@link minimumRedactableSecretLength} characters on, counted as the
 * application reported the value, but not inside a longer word or number. A
 * message that repeats none is returned as it was.
 */
export function literalRedaction(literals: readonly string[]): MessageRedaction {
  const known = [
    ...new Set(
      literals
        .filter((literal) => literal.trim().length >= minimumRedactableSecretLength)
        .map((literal) => comparable(literal).trim()),
    ),
  ].filter((literal) => literal !== "" && !commonFolderNames.has(literal.toLowerCase()));
  return (message) => {
    const read = comparable(message);
    const found = known.flatMap((literal) => occurrences(read, literal));
    if (found.length === 0) {
      return message;
    }
    // The marker ends a word where the value did not, so a link or a credential
    // may begin right after it that did not before: look for those as well.
    const cut = read.split("");
    for (const { start, end } of found) {
      cut.fill("]", start, end);
    }
    const marked = cut.join("");
    const protectedRuns = [
      ...[linkPattern, credentialPattern, ...identifierPatterns].flatMap((pattern) => [
        ...read.matchAll(pattern),
      ]),
      ...[linkPattern, credentialPattern].flatMap((pattern) => [...marked.matchAll(pattern)]),
      ...[...read.matchAll(unbrokenRun)].filter(([run]) => separator.test(run)),
    ].map((match) => [match.index, match.index + match[0].length] as const);

    // Spans that overlap or touch are hidden as one, where a literal is among them.
    const spans = [
      ...found.map((span) => ({ ...span, hidden: true })),
      ...protectedRuns.map(([start, end]) => ({ start, end, hidden: false })),
    ]
      .map((span) => ({ ...span, path: separator.test(read.slice(span.start, span.end)) }))
      .sort((left, right) => left.start - right.start);
    const merged: typeof spans = [];
    for (const span of spans) {
      let last = merged.at(-1);
      if (last !== undefined && span.start <= last.end) {
        last.end = Math.max(last.end, span.end);
        last.hidden ||= span.hidden;
        last.path ||= span.path;
      } else {
        last = span;
        merged.push(last);
      }
      // Before the next span is compared, so one that begins in the rest joins.
      if (last.hidden && last.path) {
        pathTail.lastIndex = last.end;
        last.end += pathTail.exec(read)?.[0].length ?? 0;
      }
    }

    let result = "";
    let shownTo = 0;
    for (const { start, end, path } of merged.filter((span) => span.hidden)) {
      result += `${read.slice(shownTo, start)}[redacted ${path ? "path" : "id"}]`;
      shownTo = end;
    }
    return result + read.slice(shownTo);
  };
}

/**
 * One upstream label, with the caller's own literals removed before the rest.
 *
 * Defined here, beside {@link safeReason}, because it is that sanitizer plus a
 * label's rules and bound, and because both the acquisition and the import adapter
 * need it: each of them publishes lists of names an operator or an indexer
 * chose, and the two must not disagree about whether such a name is scrubbed.
 */
export function scrubLabel(
  value: string | null | undefined,
  known: readonly string[],
): string | undefined {
  return safeLabel(cleanedReason(value, known));
}

/**
 * {@link scrubLabel} for a label that is shown and nothing else — never
 * matched, translated, or sent back upstream — withheld whole where it quotes a
 * configured API key. The key is looked for in the label as it was written:
 * sanitizing or shortening it first could leave part of a key to read.
 */
export function scrubShownLabel(
  value: string | null | undefined,
  known: readonly string[],
  withhold: ConfiguredKeyCheck,
): string | undefined {
  return publishableText(value, withhold, (label) => scrubLabel(label, known));
}

/**
 * A text shown exactly as it is written, withheld whole where it quotes a
 * configured API key.
 *
 * For a release's title and a name a refusal repeats, which take the key check
 * and no other rule: a scene name such as
 * `Artist-Album_Name-WEB-FLAC-2020-GROUP` has the shape of an identifier and a
 * title such as `Example/Zero` that of a path, and the label rules would empty
 * the field a caller chooses by.
 */
export function shownAsWritten(value: string, withhold: ConfiguredKeyCheck): string {
  return withhold(value) ? withheldMarker(withhold) : value;
}

/**
 * {@link scrubLabel}, for the two fields whose values carry a path separator by design.
 *
 * A Prowlarr category is `TV/HD` and a custom format can be `Repack/Proper`, so
 * {@link scrubLabel} empties exactly the half of those fields that carries the
 * information. This is the only sanitizer in the project that publishes a
 * separator, and it is deliberately not the default: `safeTaxonomyLabel` cannot
 * tell a two-word name from a two-part path fragment, so every field that has no
 * documented separator in its values keeps {@link scrubLabel}.
 */
export function scrubTaxonomyLabel(
  value: string | null | undefined,
  known: readonly string[],
): string | undefined {
  return safeTaxonomyLabel(cleanedReason(value, known));
}

/**
 * Every marker either sanitizer can leave behind.
 *
 * {@link safeReason} writes a bare `[redacted]`, and `safeLabel` writes kinded
 * ones — `[redacted url]`, `[redacted path]`, `[redacted id]` — so the shape has
 * to be matched rather than a single literal.
 */
const redactionMarker = /\[redacted[^\]]*\]/gu;

/** Whether a scrubbed label has nothing left but the markers of what it lost. */
function namesNothing(label: string): boolean {
  return label.replaceAll(redactionMarker, "").trim() === "";
}

/**
 * A list of upstream labels, each sanitized rather than merely trimmed.
 *
 * `textList` normalizes; it does not scrub. Every member of these lists is a
 * name an operator or an indexer chose — a custom format, a language, an
 * indexer flag, an indexer category — so any of them can carry a path, a URL,
 * or an identifier, and on these surfaces that is the one thing that must not
 * travel.
 *
 * A member that is *entirely* redacted is dropped rather than returned as a
 * marker, because a label that says only "[redacted]" names nothing a caller
 * can use. A member that is only partly redacted is kept: {@link scrubLabel}
 * has already replaced the protected run, so the words around it disclose
 * nothing and are the half that told the caller something. Where the sensitive
 * substring happened to sit inside the name is not a reason to publish
 * "Freeleech, see [redacted]" and discard "[redacted] Freeleech" — they carry
 * the same information and now meet the same fate.
 *
 * The list is shown and nothing else, so a member quoting a configured API key
 * is withheld whole. Its marker stays in the list, so the list still says that
 * something was there.
 */
export function shownLabelList(
  values: readonly (string | null | undefined)[] | null | undefined,
  known: readonly string[],
  withhold: ConfiguredKeyCheck,
): readonly string[] | undefined {
  return publishedList(values, (value) => scrubLabel(value, known), withhold);
}

/**
 * A list of labels drawn from a slash-delimited taxonomy.
 *
 * The two callers are the only fields in the project whose published values
 * carry a path separator by construction: Prowlarr's indexer categories and the
 * custom formats an operator configures. Every other list stays on
 * the strict rule, because tolerance that is not needed is only exposure. Each
 * is only ever shown, so a member is withheld as {@link shownLabelList}'s is.
 */
export function safeTaxonomyList(
  values: readonly (string | null | undefined)[] | null | undefined,
  known: readonly string[],
  withhold: ConfiguredKeyCheck,
): readonly string[] | undefined {
  return publishedList(values, (value) => scrubTaxonomyLabel(value, known), withhold);
}

function publishedList(
  values: readonly (string | null | undefined)[] | null | undefined,
  scrub: (value: string) => string | undefined,
  withhold: ConfiguredKeyCheck,
): readonly string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  const named = (value: string): string | undefined => {
    const label = scrub(value);
    return label === undefined || namesNothing(label) ? undefined : label;
  };
  const cleaned = values
    .map((value) => publishableText(value, withhold, named))
    .filter((value): value is string => value !== undefined);
  return cleaned.length === 0 ? undefined : cleaned;
}

function rejectionType(value: string | null | undefined): ReleaseRejectionType {
  const name = text(value)?.toLowerCase();
  return name === "permanent" || name === "temporary" ? name : "unknown";
}

/**
 * Maps one release's rejections, keeping its own cache identity out of its own
 * reasons — an application that names the release it refused would otherwise
 * publish the GUID this server deliberately holds beside the candidate. A
 * reason quoting a configured API key is withheld whole, and kept: a rejection
 * dropped for what its reason said would leave the release looking approved.
 */
function releaseRejections(
  record: UpstreamRelease,
  withhold: ConfiguredKeyCheck,
): readonly ReleaseRejection[] {
  return (record.rejections ?? []).flatMap((rejection): ReleaseRejection[] => {
    const raw = typeof rejection === "string" ? rejection : rejection.reason;
    const reason = publishableText(raw, withhold, (text) => safeReason(text, [record.guid]));
    if (reason === undefined) {
      return [];
    }
    return [
      { reason, type: typeof rejection === "string" ? "unknown" : rejectionType(rejection.type) },
    ];
  });
}

/**
 * Whether the application would accept this release as it stands.
 *
 * The instance's own answer wins whenever it states one, so a release an
 * application approved despite reporting an advisory rejection is not silently
 * re-judged here. Only when it states none is the answer derived, and then both
 * rejection flags are consulted before the list is: an instance that reports a
 * release as temporarily rejected without listing a reason has still refused
 * it, and reading an empty list as approval would offer the caller a release
 * the application will not take.
 */
function releaseApproved(
  record: UpstreamRelease,
  rejections: readonly ReleaseRejection[],
): boolean {
  const approved = flag(record.approved);
  if (approved !== undefined) {
    return approved;
  }
  const rejected = flag(record.rejected);
  if (rejected === true || flag(record.temporarilyRejected) === true) {
    return false;
  }
  return rejected === false || rejections.length === 0;
}

export function releaseDecision(
  record: UpstreamRelease,
  withhold: ConfiguredKeyCheck,
): ReleaseDecision {
  const rejections = releaseRejections(record, withhold);
  return { approved: releaseApproved(record, rejections), rejections };
}

/**
 * The release's protocol in the server's words.
 *
 * Where the application writes those words itself the word is read as it
 * stands; where it writes words of its own — Lidarr's protocol class names —
 * they are mapped through the application's own table first, and a word that
 * table does not list, such as a plug-in's protocol, is `unknown`.
 */
function releaseProtocol(
  value: string | null | undefined,
  words: MediaProtocolWords,
): ReleaseProtocol {
  const name = protocolOf(words, text(value))?.toLowerCase();
  return name === "torrent" || name === "usenet" ? name : "unknown";
}

/**
 * How old a release is, in minutes.
 *
 * The applications report age in three units and populate whichever ones they
 * please, so the most precise present one wins. Zero is a real answer — a
 * release published moments ago — which is why each unit is tested for absence
 * rather than for falsiness.
 */
function releaseAgeMinutes(record: UpstreamRelease): number | undefined {
  const minutes = count(record.ageMinutes);
  if (minutes !== undefined) {
    return Math.round(minutes);
  }
  const hours = count(record.ageHours);
  if (hours !== undefined) {
    return Math.round(hours * 60);
  }
  const days = count(record.age);
  return days === undefined ? undefined : Math.round(days * 1440);
}

function releaseQuality(
  quality: UpstreamRelease["quality"],
  known: readonly string[],
  withhold: ConfiguredKeyCheck,
): ReleaseQuality | undefined {
  if (quality === null || quality === undefined) {
    return undefined;
  }
  const version = count(quality.revision?.version);
  return present({
    name: scrubShownLabel(quality.quality?.name, known, withhold),
    source: scrubShownLabel(quality.quality?.source, known, withhold),
    resolution: count(quality.quality?.resolution),
    proper: version === undefined ? undefined : version > 1,
    repack: flag(quality.revision?.isRepack),
  });
}

/**
 * The advisory half of a release, which only a full-detail search asks for.
 *
 * Every name here is one an operator or an indexer chose — a custom format an
 * operator wrote, a flag an indexer declares, a category an indexer publishes —
 * so any of them can carry a tracker URL, a credential, or a server path
 * exactly as a rejection reason can, and all of them are scrubbed on the way
 * out against the same literals, the release's own cache identity included, and
 * withheld whole where it quotes a configured API key.
 * That is also what the import adapter does with the same fields, so one
 * concept cannot be scrubbed on one surface and published verbatim on the
 * other. The categories arrive already scrubbed because only Prowlarr reports
 * them, and it is the adapter that declares them.
 */
function releaseDetail(
  record: UpstreamRelease,
  detail: ReleaseDetailLevel,
  categories: readonly string[] | undefined,
  known: readonly string[],
  withhold: ConfiguredKeyCheck,
): ReleaseDetail | undefined {
  if (detail !== "full") {
    return undefined;
  }
  return present({
    // A custom format is the one operator-authored name with a documented
    // separator in it — TRaSH Guides ships one called `Repack/Proper` — so it
    // takes the taxonomy rule. An indexer flag has no such shape: `Freeleech`,
    // `Internal`, `Scene`. It keeps the strict one.
    customFormats: safeTaxonomyList(
      (record.customFormats ?? []).map((format) => format.name),
      known,
      withhold,
    ),
    customFormatScore: count(record.customFormatScore),
    indexerFlags: shownLabelList(indexerFlagStrings(record.indexerFlags), known, withhold),
    categories,
  });
}

export interface ReleaseBaseOptions {
  readonly detail: ReleaseDetailLevel;
  /**
   * Whether this application judges a release. Passed rather than inferred so
   * that an application which reports no decision publishes none, instead of an
   * empty rejection list that would read as an approval.
   */
  readonly decided: boolean;
  /** Whether a title, a rejection's reason, or a shown label quotes a configured API key. */
  readonly withhold: ConfiguredKeyCheck;
  readonly categories?: readonly string[] | undefined;
  /** The application's own protocol words, where it does not write the normalized ones. */
  readonly protocols?: MediaProtocolWords;
}

/**
 * Maps the half of a release every application describes the same way.
 *
 * Every label on the result is scrubbed, and against the same literals the
 * rejection reasons are — the release's own cache identity included. The
 * indexer's name is the operator's own wording, the quality and the language
 * are names an application publishes and an operator may rename, and the
 * release group is a fragment the application parsed out of the indexer's
 * title: none of them is prose this server composed, so each can carry a link,
 * a credential, or a canonical path, and each is held to the same rule as the
 * indexer flags and the custom formats. The activity and import adapters
 * already scrub their counterparts of these fields; publishing one of them
 * verbatim here is the divergence, not the scrubbing.
 *
 * The title is held to the same configured-key check and to nothing else. It is
 * the one field a caller reads to choose between two offers, and the one this
 * schema requires, so it is published exactly as it is written or withheld
 * whole. Whatever compares two releases reads the original title the search
 * item keeps beside this result, never the published one.
 */
export function mapReleaseBase(
  record: UpstreamRelease,
  options: ReleaseBaseOptions,
): ReleaseCandidateBase {
  const known = [record.guid];
  const withhold = options.withhold;
  return {
    title: shownAsWritten(record.title, withhold),
    indexer: {
      id: count(record.indexerId),
      name: scrubShownLabel(record.indexer, known, withhold),
    },
    protocol: releaseProtocol(record.protocol, options.protocols),
    quality: releaseQuality(record.quality, known, withhold),
    languages: shownLabelList(
      (record.languages ?? []).map((language) => language.name),
      known,
      withhold,
    ),
    sizeBytes: count(record.size),
    publishedAt: text(record.publishDate),
    ageMinutes: releaseAgeMinutes(record),
    seeders: count(record.seeders),
    leechers: count(record.leechers),
    releaseGroup: scrubShownLabel(record.releaseGroup, known, withhold),
    decision: options.decided ? releaseDecision(record, withhold) : undefined,
    detail: releaseDetail(record, options.detail, options.categories, known, withhold),
  };
}

/**
 * The upstream cache identity for one release.
 *
 * It is built here, next to the schema that decided which fields exist at all,
 * so the two facts stay together: the identity carries the GUID and indexer the
 * application files its own cache under, and the protected link the same
 * payload contained was never parsed in the first place.
 */
export function cacheIdentity(
  application: ApplicationId,
  record: UpstreamRelease,
): ReleaseCacheIdentity {
  return { application, guid: record.guid, indexerId: count(record.indexerId) };
}
