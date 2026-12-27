import { z } from "zod";
import type { UpstreamClient } from "../../http/client.js";
import type { ToolError } from "../../tools/errors.js";
import { shownAsWritten } from "../acquisition/parse.js";
import {
  matchOption,
  type NamedOption,
  readLanguageOptions,
  readQualityOptions,
} from "../library/files.js";
import type { MediaApplication } from "../library/model.js";
import { count, parseUpstream, upstreamNumber, upstreamText } from "../library/parse.js";
import { episodesOf, mediaApplicationProfiles } from "../media-application.js";
import {
  type CandidateOrigin,
  reprocessCandidate,
  type UpstreamMappingPatch,
} from "./candidates.js";
import type { ImportCandidate, ImportCandidateContext, ImportRejection } from "./model.js";
import { isRecordIdentifier, unshowableName } from "./model.js";

/**
 * Manual-import corrections and the validation an import runs before it starts.
 *
 * A correction is a caller telling this server that the instance guessed wrong
 * about one of its own files. Three rules follow, and they are what this module
 * is.
 *
 * **The accepted corrections are a closed set, named here.** Five things may be
 * corrected — which series or movie the file belongs to, which episodes, its
 * quality, its languages, its release group — and the compilation below names
 * each one. Nothing is copied from a caller's object into the upstream payload:
 * a media reference becomes an identifier this server resolved, and a quality
 * or a language becomes an object read from the instance's own definitions.
 * Manual import is the surface whose payload names files on disk, so a
 * passthrough here would be the worst place in the project to have one.
 *
 * **Reprocessing is not importing.** The endpoint re-runs the application's
 * decision engine and answers with what it would do; it moves nothing. What a
 * correction produces is a new candidate, still un-imported, whose rejections
 * are the current ones.
 *
 * **Validation before an import is validation.** It re-runs that same
 * reprocessing with the exact mapping the caller selected, and then checks that
 * the file, the queue row, the media record, and the free space are still what
 * the candidate was validated against. A blocking rejection or a moved
 * fingerprint stops it, and neither is inferred from the other.
 */

/**
 * The corrections a caller may make, as they arrive.
 *
 * This mirrors the published schema exactly, and deliberately: the schema
 * decides what may be *asked for*, and this decides what may be *sent*. Both
 * lists are five long and name the same five things, so a field added to one
 * without the other fails to compile rather than quietly widening the surface.
 * The media and episode identifiers are already resolved, because only the tool
 * layer can turn an opaque reference into one; the quality and language names
 * are still names, because only this layer can read what the instance defines.
 */
export interface MappingCorrections {
  readonly mediaId?: number | undefined;
  readonly episodeIds?: readonly number[] | undefined;
  readonly quality?: MappingName | undefined;
  readonly languages?: readonly MappingName[] | undefined;
  readonly releaseGroup?: string | undefined;
}

/** A name the application reported, and the sanitized or withheld form a refusal shows. */
export interface RetainedName {
  readonly original: string;
  readonly shown: string;
}

/** A quality or language: the caller's own text, or a retained name. */
export type MappingName = string | RetainedName;

/** The labels a reference retains, as corrections that send them unchanged. */
export function retainedLabels(
  retained: ImportCandidateContext,
): Pick<MappingCorrections, "quality" | "languages" | "releaseGroup"> {
  const { selected, shownNames } = retained;
  const named = (original: string, shown: string | undefined): RetainedName => ({
    original,
    shown: shown ?? unshowableName,
  });
  return {
    quality:
      selected?.quality === undefined ? undefined : named(selected.quality, shownNames?.quality),
    languages: selected?.languages?.map((name, index) =>
      named(name, shownNames?.languages?.[index]),
    ),
    releaseGroup: selected?.releaseGroup,
  };
}

/** The corrected fields, once each has been resolved against the instance. */
export interface CompiledCorrections {
  readonly patch: UpstreamMappingPatch;
  /** What changed, named for the plan to disclose. Empty when nothing did. */
  readonly corrected: readonly string[];
}

export type CompileResult =
  | { readonly status: "ok"; readonly compiled: CompiledCorrections }
  | { readonly status: "invalid"; readonly reason: string };

function matchName(options: readonly NamedOption[], name: MappingName): NamedOption | undefined {
  return matchOption(options, typeof name === "string" ? name : name.original);
}

/** The name a refusal quotes, never a retained name's original. */
function quotedName(name: MappingName, client: UpstreamClient): string {
  return shownAsWritten(typeof name === "string" ? name : name.shown, client.carriesConfiguredKey);
}

/**
 * Turns the caller's corrections into the payload fields they stand for.
 *
 * Each list the instance defines is read at most once, and only where the
 * correction names something from it, so correcting a release group costs no
 * request at all. A name the instance does not define is refused rather than
 * sent: these applications would either reject it or store a value nothing
 * recognizes, and both are worse than saying which name was not found.
 */
export async function compileCorrections(
  client: UpstreamClient,
  application: MediaApplication,
  corrections: MappingCorrections,
): Promise<CompileResult> {
  const corrected: string[] = [];
  const patch: {
    mediaId?: number;
    episodeIds?: readonly number[];
    quality?: unknown;
    languages?: readonly unknown[];
    releaseGroup?: string;
  } = {};

  if (corrections.mediaId !== undefined) {
    // Held to the same rule every retained identifier is. A correction naming a
    // record number this project would refuse to store is refused here instead
    // of producing a candidate that can never be named.
    if (!isRecordIdentifier(corrections.mediaId)) {
      return { status: "invalid", reason: "that is not a media record this server can name" };
    }
    patch.mediaId = corrections.mediaId;
    corrected.push("media");
  }

  if (corrections.episodeIds !== undefined) {
    if (!corrections.episodeIds.every(isRecordIdentifier)) {
      return { status: "invalid", reason: "that is not an episode this server can name" };
    }
    if (episodesOf(mediaApplicationProfiles[application]) === undefined) {
      return {
        status: "invalid",
        reason: "only a series application maps a file to episodes",
      };
    }
    patch.episodeIds = [...corrections.episodeIds];
    corrected.push("episodes");
  }

  if (corrections.quality !== undefined) {
    const matched = matchName(await readQualityOptions(client, application), corrections.quality);
    if (matched === undefined) {
      return {
        status: "invalid",
        reason: `this instance defines no quality named “${quotedName(corrections.quality, client)}”`,
      };
    }
    patch.quality = matched.resource;
    corrected.push("quality");
  }

  if (corrections.languages !== undefined) {
    const options = await readLanguageOptions(client, application);
    const resolved: NamedOption[] = [];
    for (const name of corrections.languages) {
      const matched = matchName(options, name);
      if (matched === undefined) {
        return {
          status: "invalid",
          reason: `this instance knows no language named “${quotedName(name, client)}”`,
        };
      }
      resolved.push(matched);
    }
    patch.languages = resolved.map((option) => option.resource);
    corrected.push("languages");
  }

  if (corrections.releaseGroup !== undefined) {
    patch.releaseGroup = corrections.releaseGroup;
    corrected.push("release group");
  }

  return { status: "ok", compiled: { patch, corrected } };
}

/**
 * The rejections that stop an import, as opposed to those that only describe it.
 *
 * A permanent rejection will not pass however many times it is retried, so it
 * blocks. A temporary one may pass later but does not pass now, so it blocks
 * too — the question here is whether *this* import may start, not whether one
 * ever could. An unknown type blocks for the reason every unreadable answer in
 * this project does: it is not evidence that proceeding is safe.
 *
 * In other words every rejection blocks, and this function exists to say so in
 * one place rather than to have each caller decide. The specification is
 * unambiguous — a candidate carrying a blocking rejection is not eligible for
 * execution — and a classification with an exception in it would be the seam
 * where one gets through.
 */
export function blockingRejections(candidate: ImportCandidate): readonly ImportRejection[] {
  return candidate.decision.rejections;
}

/** Whether this candidate may be imported at all, as it currently stands. */
export function isImportable(candidate: ImportCandidate): boolean {
  return candidate.decision.importable && blockingRejections(candidate).length === 0;
}

/**
 * The retained facts a re-decided candidate has to still agree with.
 *
 * Each is compared because each decides something about the import: the file
 * digest says it is the same file, the size says the file did not change
 * underneath it, the media and episode mapping says it imports to where the
 * caller was shown, the existing-file identity says whether this is an import
 * at all, and the importability says the instance's own answer has not moved.
 *
 * The scan's *kind* and the row it is re-read through are deliberately not
 * compared: they are what the reprocess was re-derived from, so they cannot
 * disagree, and a check that cannot fail is one that implies a guarantee nobody
 * holds. The media that row is filed under is a different matter — it is read
 * back off the row and a download can be refiled — so it is compared.
 */
export function staleFacts(
  retained: ImportCandidateContext,
  current: ImportCandidate,
): readonly string[] {
  const context = current.context;
  const moved: string[] = [];
  const compare = (name: string, before: unknown, after: unknown): void => {
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
      moved.push(name);
    }
  };

  compare("file", retained.fileIdentity, context.fileIdentity);
  // A size left out is not one that changed; the space check refuses it.
  if (context.sizeBytes !== undefined) {
    compare("size", retained.sizeBytes, context.sizeBytes);
  }
  compare("media", retained.mediaId, context.mediaId);
  compare("season", retained.seasonNumber, context.seasonNumber);
  compare(
    "episodes",
    [...(retained.episodeIds ?? [])].sort((left, right) => left - right),
    [...(context.episodeIds ?? [])].sort((left, right) => left - right),
  );
  compare("existing file", retained.existingFileId, context.existingFileId);
  compare("importable", retained.importable, context.importable);
  compare("queue association", retained.queueMediaId, context.queueMediaId);
  // The three mapping fields no identifier stands for. Retaining and
  // fingerprinting them without comparing them here would have been half a
  // guarantee: the reference would say which quality it was bound to and
  // nothing would check that the import used it.
  compare("quality", retained.selected?.quality, context.selected?.quality);
  compare("languages", sortedLanguages(retained), sortedLanguages(context));
  compare("release group", retained.selected?.releaseGroup, context.selected?.releaseGroup);
  return moved;
}

/**
 * Whether a destination sits under a mount, by path component rather than by
 * prefix.
 *
 * A raw prefix makes `/media` look like the mount for `/media2/show`, which is
 * a different disk entirely — so an import could be approved against the free
 * space of somewhere it will never be written, or refused because of it. Both
 * paths arrive in their comparable form, so `/` is the only separator here.
 */
function isUnderMount(destination: string, root: string): boolean {
  if (root === "") {
    return true;
  }
  if (destination === root) {
    return true;
  }
  return destination.startsWith(`${root}/`);
}

/**
 * A path as it is compared, and never as it is shown: without its trailing
 * separators, so two spellings of one place are equal.
 *
 * These instances run on both kinds of platform. A path from a drive or a
 * network share reads the same in either separator and either case, so it is
 * given one of each; two leading separators, whichever they are, begin a share.
 * On any other path a backslash is part of a name and case tells two names
 * apart, so both stay.
 */
function comparablePath(path: string): string {
  const unified = /^(?:[a-z]:|[\\/]{2})/iu.test(path)
    ? path.replaceAll("\\", "/").toLowerCase()
    : path;
  return unified.replace(/\/+$/u, "");
}

/**
 * A candidate's languages in a fixed order.
 *
 * Sorted here and sorted in the fingerprint, so the two agree about what "the
 * same languages" means. A comparison stricter than the digest would expire
 * plans the digest called equal, and a looser one would accept mappings the
 * digest called different.
 */
function sortedLanguages(context: ImportCandidateContext): readonly string[] | undefined {
  const languages = context.selected?.languages;
  return languages === undefined ? undefined : [...languages].sort();
}

const diskSpaceRoute = "diskspace";

const diskSpaceSchema = z.object({
  path: upstreamText,
  freeSpace: upstreamNumber,
  totalSpace: upstreamNumber,
});

/**
 * Whether the destination has room for the file, and by how much.
 *
 * The margin is bytes rather than a path: what a caller needs to know is
 * whether the import fits, and naming the mount it would land on would disclose
 * a server location for no gain. An instance that reports no disk space at all,
 * or none for the mount the file would land on, yields `unknown` rather than a
 * pass — this is a precondition, and a precondition nobody checked has not been
 * met.
 */
export interface FreeSpaceCheck {
  readonly status: "sufficient" | "insufficient" | "unknown";
  /** Free bytes on the mount the file would land on, where one was reported. */
  readonly freeBytes?: number | undefined;
  readonly requiredBytes?: number | undefined;
  /** Where there is no room: whether any file asked about apart fits its own mount by itself. */
  readonly oneFits?: boolean | undefined;
}

/** One file and where it would go. */
export interface FileDemand {
  readonly destination: string;
  readonly sizeBytes?: number | undefined;
}

/**
 * Reads the free space on the mount a candidate would import to.
 *
 * The mount is chosen by the longest reported path that the destination starts
 * with, which is how a nested mount is distinguished from the root it sits
 * under. Both the destination and the mount paths stay inside this function:
 * what comes out is a verdict and two byte counts. Where there is no
 * room, the files `apart` names are each judged against their own mount by the
 * same reading.
 */
export async function checkFreeSpace(
  client: UpstreamClient,
  application: MediaApplication,
  destination: string,
  requiredBytes: number | undefined,
  apart?: () => Promise<readonly FileDemand[]>,
): Promise<FreeSpaceCheck> {
  if (requiredBytes === undefined) {
    return { status: "unknown" };
  }

  const mounts = await readMounts(client, application);
  const best = mountOf(mounts, destination);
  if (best === undefined) {
    return { status: "unknown", requiredBytes };
  }
  const stated = { freeBytes: best.free, requiredBytes };
  if (best.free >= requiredBytes) {
    return { status: "sufficient", ...stated };
  }
  if (apart === undefined) {
    return { status: "insufficient", ...stated };
  }
  const oneFits = (await apart()).some(
    (file) => (file.sizeBytes ?? Infinity) <= (mountOf(mounts, file.destination)?.free ?? -1),
  );
  return { status: "insufficient", ...stated, oneFits };
}

/**
 * One mount as the instance reports it: its path in comparable form, so two
 * spellings of one mount are equal, and its free bytes where it says.
 */
interface ReportedMount {
  readonly root: string;
  readonly free: number | undefined;
}

/** A mount whose free bytes are known, zero included. */
interface Mount extends ReportedMount {
  readonly free: number;
}

/**
 * A path from one `/`, from a drive's root, or from a network share named with
 * its server after two separators, whichever they are. A drive letter alone, a
 * lone backslash, and a server alone say where no mount is.
 */
const absolutePath = /^(?:\/(?![\\/])|[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/iu;

/**
 * The mounts the instance reports.
 *
 * Sonarr 4.0.19.2979, Radarr 6.3.0.10514, and Lidarr 3.1.6.5079 write the path
 * and the free bytes of every mount they list, a full one's zero included. So a
 * mount without a figure is kept, since leaving it out would let the mount
 * above it answer in its place; and a list holding one without an absolute path
 * answers for no destination, since that one could be the mount itself.
 */
async function readMounts(
  client: UpstreamClient,
  application: MediaApplication,
): Promise<readonly ReportedMount[]> {
  const mounts = parseUpstream(
    z.array(diskSpaceSchema),
    await client.get(diskSpaceRoute),
    application,
    diskSpaceRoute,
  );
  const reported = mounts.flatMap(({ path, freeSpace }) =>
    path && absolutePath.test(path)
      ? [{ root: comparablePath(path), free: freeBytes(freeSpace) }]
      : [],
  );
  return reported.length === mounts.length ? reported : [];
}

/**
 * The free bytes a mount states, or nothing where what it states is no byte
 * count. A count past 2^53 is one, though not read to the byte: a very large
 * volume may report it, so this does not ask for a safe integer.
 */
function freeBytes(value: number | null | undefined): number | undefined {
  const free = count(value);
  return free !== undefined && Number.isInteger(free) && free >= 0 ? free : undefined;
}

/**
 * The mount a destination sits on: the longest reported path it is under, by
 * path component, which is how a nested mount is told from the root under it.
 * Nothing where that mount states no free bytes, whatever the ones above it say.
 *
 * Where several rows name that one mount, the first with the smallest figure
 * answers, and one with no figure counts as smaller than any. So the order of
 * the rows decides nothing, and every destination on the mount gets one object.
 */
function mountOf(mounts: readonly ReportedMount[], destination: string): Mount | undefined {
  const path = comparablePath(destination);
  let best: ReportedMount | undefined;
  for (const mount of mounts) {
    if (!isUnderMount(path, mount.root)) {
      continue;
    }
    if (
      best === undefined ||
      mount.root.length > best.root.length ||
      (mount.root === best.root && (mount.free ?? -1) < (best.free ?? -1))
    ) {
      best = mount;
    }
  }
  return best !== undefined && statesFreeBytes(best) ? best : undefined;
}

function statesFreeBytes(mount: ReportedMount): mount is Mount {
  return mount.free !== undefined;
}

/**
 * Whether several destinations have room for what each is to receive, counted
 * together per mount.
 *
 * Two destinations on one filesystem share its free space, so what both are to
 * receive is summed onto the one mount each resolves to before it is compared
 * — two albums that each fit can still not fit together. A destination on no
 * reported mount, or on one that states no free bytes, answers `unknown`, which
 * is not room enough.
 */
export async function checkFreeSpaceTogether(
  client: UpstreamClient,
  application: MediaApplication,
  demands: readonly { readonly destination: string; readonly bytes: number }[],
): Promise<FreeSpaceCheck> {
  const mounts = await readMounts(client, application);
  const totals = new Map<Mount, number>();
  for (const demand of demands) {
    const mount = mountOf(mounts, demand.destination);
    if (mount === undefined) {
      return { status: "unknown", requiredBytes: demand.bytes };
    }
    totals.set(mount, (totals.get(mount) ?? 0) + demand.bytes);
  }
  for (const [mount, bytes] of totals) {
    if (mount.free < bytes) {
      return { status: "insufficient", freeBytes: mount.free, requiredBytes: bytes };
    }
  }
  return { status: "sufficient" };
}

/** Why an import may not start, or nothing where it may. */
export type ImportRefusal =
  /** Carries the typed error the rest of this surface gives for a gone target. */
  | { readonly kind: "absent"; readonly error: ToolError }
  | { readonly kind: "unmapped"; readonly error: ToolError }
  | { readonly kind: "existing_file" }
  | { readonly kind: "rejected"; readonly rejections: readonly ImportRejection[] }
  | { readonly kind: "stale"; readonly moved: readonly string[] }
  | { readonly kind: "no_space"; readonly space: FreeSpaceCheck }
  /** The space could not be established, which is not the same as fitting. */
  | { readonly kind: "unverified_space"; readonly space: FreeSpaceCheck };

export interface ImportValidation {
  /** The candidate as the instance decides it now, not as it was inspected. */
  readonly candidate: ImportCandidate;
  readonly space: FreeSpaceCheck;
  /** Set when this candidate may not be imported, and says which check refused. */
  readonly refusal?: ImportRefusal | undefined;
}

export type ImportValidationResult =
  | { readonly status: "ok"; readonly validation: ImportValidation }
  | { readonly status: "refused"; readonly refusal: ImportRefusal };

export interface ImportValidationRequest {
  readonly retained: ImportCandidateContext;
  /** The mapping the caller selected, re-sent exactly as it will be imported. */
  readonly patch: UpstreamMappingPatch;
  /**
   * The path the file would import to, for the space check. Never published.
   *
   * Required rather than optional: free space is an apply-time precondition, so
   * a caller that could omit the destination could skip the check by omission —
   * and the type is the place to make that impossible rather than the place to
   * document that it would be bad.
   */
  readonly destination: string;
  /** The other files of the same import, asked for only where this one has no room. */
  readonly apart?: (() => Promise<readonly FileDemand[]>) | undefined;
}

/**
 * Validates one candidate immediately before its import is submitted.
 *
 * The order is the contract. Reprocessing runs first, because every later check
 * is about what it returned rather than about what was inspected earlier — a
 * validation that trusted the retained candidate would be checking a memory. A
 * file that is gone stops here. Then the retained facts are compared, so a file
 * swapped underneath a validated candidate is stale rather than imported. Then
 * the instance's own decision is honoured: a candidate carrying any rejection
 * does not import, whatever the caller asked for. Then, and only for a
 * candidate that has passed all of that, the destination is checked for room.
 *
 * Nothing here submits anything. It is the gate an import passes through, and
 * the import itself is a later step.
 */
export async function validateForImport(
  client: UpstreamClient,
  application: MediaApplication,
  request: ImportValidationRequest,
): Promise<ImportValidationResult> {
  const retained = request.retained;
  const origin: CandidateOrigin = {
    sourceKind: retained.sourceKind,
    queueItemId: retained.queueItemId,
    scanMediaId: retained.scanMediaId,
    seasonNumber: retained.seasonNumber,
    // The queue row's own association rather than the mapping's. A correction
    // moves the mapping and cannot move where the download is filed, so
    // scoping the queue read by the corrected value would look for the row
    // under a series it was never under — and report the file as gone.
    mediaId: retained.queueMediaId,
  };

  const reprocessed = await reprocessCandidate(
    client,
    application,
    origin,
    retained.fileIdentity,
    request.patch,
  );
  if (reprocessed.status !== "ok") {
    // The reason it gives is carried rather than restated: a target that has
    // gone already has a typed error with a remedy, and inventing a second one
    // here would tell a caller something the rest of the surface does not.
    return {
      status: "refused",
      refusal: { kind: reprocessed.status, error: reprocessed.error },
    };
  }
  const candidate = reprocessed.candidate;

  // Checked before the rejections, because a candidate that is not an import at
  // all has a different remedy than one the instance refused: the caller is
  // directed to the library-file workflow rather than told to fix a mapping.
  if (candidate.existingLibraryFile) {
    return { status: "refused", refusal: { kind: "existing_file" } };
  }

  const moved = staleFacts(retained, candidate);
  if (moved.length > 0) {
    return { status: "refused", refusal: { kind: "stale", moved } };
  }

  const rejections = blockingRejections(candidate);
  if (rejections.length > 0 || !candidate.decision.importable) {
    return { status: "refused", refusal: { kind: "rejected", rejections } };
  }

  const space = await checkFreeSpace(
    client,
    application,
    request.destination,
    candidate.sizeBytes,
    request.apart,
  );
  if (space.status === "insufficient") {
    return { status: "refused", refusal: { kind: "no_space", space } };
  }
  // A precondition nobody could check has not been met. Falling through here
  // would let an unreachable or unreported mount read as room enough, which is
  // the one reading this check exists to prevent.
  if (space.status === "unknown") {
    return { status: "refused", refusal: { kind: "unverified_space", space } };
  }

  return { status: "ok", validation: { candidate, space } };
}
