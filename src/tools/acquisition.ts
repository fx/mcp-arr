import {
  observationForJob,
  readSearchTargets,
  searchCommandName,
  startSearchCommand,
  wantedSearchOf,
} from "../adapters/acquisition/commands.js";
import {
  type ReleaseGrabOutcome,
  type ReleaseGrabRequest,
  runReleaseGrab,
  upstreamSearchCacheMs,
} from "../adapters/acquisition/grab.js";
import {
  type ReleaseCacheIdentity,
  type ReleaseCandidate,
  type ReleaseIndexer,
  type ReleaseProtocol,
  type ReleaseSearchItem,
  releaseProtocols,
} from "../adapters/acquisition/model.js";
import {
  digestPartsFor,
  type ReleaseSearchRequest,
  type ReleaseSearchTarget,
  releaseSearchTargets,
  type SearchStartRequest,
  type SearchStartTarget,
} from "../adapters/acquisition/requests.js";
import { type ReleaseSearchData, runReleaseSearch } from "../adapters/acquisition/service.js";
import { mediaRef, mediaRefKey, seasonRef } from "../adapters/library/model.js";
import { queryDigest } from "../adapters/library/paging.js";
import type { ApplicationId } from "../applications.js";
import type { PreconditionRead } from "../state/plans.js";
import { type ReferenceEntry, referenceLifetimes } from "../state/references.js";
import { type ReleaseGrabHold, releaseKey } from "../state/release-grabs.js";
import {
  createSummaryError,
  createToolError,
  type ToolError,
  toolErrorForReferenceFailure,
  toolErrorProvesNoEffect,
} from "./errors.js";
import { projectJob } from "./jobs.js";
import { type Resolved, resolveUpstreamId, resolveUpstreamIds } from "./library.js";
import type { OperationHandler, OperationInvocation, PreconditionReader } from "./operations.js";
import type { Effect, ItemOutcome } from "./results.js";
import {
  type ReleaseGrabInput,
  type ReleaseSearchInput,
  releaseGrabInputSchema,
  releaseSearchInputSchema,
  type SearchStartInput,
  searchStartInputSchema,
} from "./schemas/acquisition.js";
import type {
  PublishedReleaseCandidate,
  ReleaseGrabResultData,
  ReleaseSearchResult,
  SearchStartResultData,
} from "./schemas/acquisition-results.js";
import { heldGrabRemediation, withUnknownOutcomeAdvice } from "./unknown-outcome.js";

/**
 * The `arr_release_search` and `arr_release_grab` operation handlers.
 *
 * Together they are one short-lived transaction, and the reference is what
 * joins its two halves. Search resolves the caller's media references into
 * upstream identifiers, runs the bounded search, and publishes each result
 * behind a freshly minted opaque release reference; grab accepts nothing but
 * such a reference and turns it back into the upstream cache identity the
 * application files its own search cache under. Neither half lets the caller
 * name a download URL, a magnet link, a GUID, or an indexer cache key, and
 * neither builds an envelope or normalizes an error — the shared dispatcher
 * owns both.
 */

/**
 * How long a release reference stays usable, restated here as an invariant
 * rather than as a comment.
 *
 * The spec requires a release reference to expire no later than the upstream
 * search cache it stands for; a reference that outlived that cache would offer
 * a caller a grab this server already knows cannot resolve. The lifetime lives
 * with every other reference kind in `state/references.ts`, so the check is
 * made here, at module load, where the two facts finally meet.
 */
if (referenceLifetimes.release > upstreamSearchCacheMs) {
  throw new Error("A release reference must expire no later than the upstream search cache");
}

function invalid(invocation: OperationInvocation, message: string): ToolError {
  return createToolError({
    code: "invalid_input",
    message: `${invocation.application}: ${message}`,
    application: invocation.application,
  });
}

/** Copies a readonly list into the mutable form the published schemas declare. */
function list<TValue>(values: readonly TValue[] | undefined): TValue[] | undefined {
  return values === undefined ? undefined : [...values];
}

/**
 * What a release reference stands for, beyond the upstream cache key itself.
 *
 * Everything here is process-local and reached only through the reference
 * store: a caller receives the random token and nothing else, so none of these
 * values is readable from, or forgeable into, a reference. `search` and `media`
 * are the binding the change document calls for — the search cache identity and
 * the application-and-media context the result came from — and they are digests
 * or normalized identifiers rather than free text an instance or a caller
 * composed.
 */
interface ReleaseSnapshotDetail {
  readonly kind: "release";
  readonly target: ReleaseSearchTarget;
  /** The digest of the search that produced this result. */
  readonly search: string;
  /** The media identity the search ran for, as a stable normalized key. */
  readonly media: string;
  readonly title: string;
  readonly protocol: ReleaseProtocol;
  readonly indexerId?: number | undefined;
  readonly indexerName?: string | undefined;
  /** How many grabs of the release had lost their answer when this was minted. */
  readonly knownLosses: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The member of a closed set a value equals, or `undefined` for none of them. */
function memberOf<TValue extends string>(
  values: readonly TValue[],
  candidate: unknown,
): TValue | undefined {
  return values.find((value) => value === candidate);
}

/**
 * Reads a stored release snapshot back out of the reference store.
 *
 * The store's detail is deliberately untyped — every domain change attaches its
 * own — so it is narrowed here rather than asserted: an entry that is not a
 * release snapshot yields `undefined` and the caller reports it as the wrong
 * kind of reference instead of grabbing whatever the fields happened to hold.
 */
function readReleaseDetail(entry: ReferenceEntry): ReleaseSnapshotDetail | undefined {
  if (entry.payload.kind !== "domain") {
    return undefined;
  }
  const detail = entry.payload.snapshot.detail;
  if (!isRecord(detail) || detail.kind !== "release") {
    return undefined;
  }

  // Every closed field is matched against its own declared set rather than
  // asserted. The values were written by this server, so a mismatch is a bug
  // here rather than caller input — but a snapshot that has drifted must fail
  // as an unusable reference, not as a payload the published output schema
  // quietly rejects one layer later.
  const target = memberOf(releaseSearchTargets, detail.target);
  const protocol = memberOf(releaseProtocols, detail.protocol);
  if (
    target === undefined ||
    protocol === undefined ||
    typeof detail.search !== "string" ||
    typeof detail.media !== "string" ||
    typeof detail.title !== "string" ||
    typeof detail.knownLosses !== "number"
  ) {
    return undefined;
  }

  return {
    kind: "release",
    target,
    search: detail.search,
    media: detail.media,
    title: detail.title,
    protocol,
    indexerId: typeof detail.indexerId === "number" ? detail.indexerId : undefined,
    indexerName: typeof detail.indexerName === "string" ? detail.indexerName : undefined,
    knownLosses: detail.knownLosses,
  };
}

/**
 * The media context one search ran for, as a stable key.
 *
 * The three library targets reuse the library model's own identity key, so a
 * release found for an episode is bound to exactly the identity a media
 * reference for that episode resolves to. A Prowlarr aggregate search has no
 * library identity at all, so its term is bound as a digest — enough to tell
 * two searches apart, and not the caller's free text kept in server state.
 */
function mediaContextKey(request: ReleaseSearchRequest): string {
  switch (request.target) {
    case "sonarr_episode":
      return mediaRefKey(mediaRef("sonarr", "episode", request.episodeId));
    case "sonarr_season":
      return mediaRefKey(seasonRef("sonarr", request.seriesId, request.seasonNumber));
    case "radarr_movie":
      return mediaRefKey(mediaRef("radarr", "movie", request.movieId));
    case "lidarr_album":
      return mediaRefKey(mediaRef("lidarr", "album", request.albumId));
    case "lidarr_artist":
      return mediaRefKey(mediaRef("lidarr", "artist", request.artistId));
    case "prowlarr_aggregate":
      return `prowlarr:term:${queryDigest([request.term])}`;
  }
}

/**
 * Digests one release as it looked when its reference was minted.
 *
 * The parts are listed here in a fixed, code-authored order and exclude
 * everything the caller's detail level changes, so the same release
 * fingerprints alike whether it was read at `summary` or at `full`. The title
 * is the original one, so two releases whose titles are withheld still differ.
 */
function releaseFingerprint(item: ReleaseSearchItem): string {
  const release = item.release;
  return queryDigest([
    item.identity.application,
    item.identity.guid,
    item.identity.indexerId,
    item.originalTitle,
    release.protocol,
    release.sizeBytes,
    release.publishedAt,
    release.decision?.approved,
  ]);
}

function publishIndexer(indexer: ReleaseIndexer) {
  return { id: indexer.id, name: indexer.name };
}

/**
 * Publishes one release candidate under its freshly minted reference.
 *
 * The switch is exhaustive over the model's closed application union, so a
 * namespaced extension added there without a published shape fails to compile
 * rather than reaching a caller as a payload the declared output schema rejects.
 */
function publishRelease(release: ReleaseCandidate, reference: string): PublishedReleaseCandidate {
  const base = {
    reference,
    title: release.title,
    indexer: publishIndexer(release.indexer),
    protocol: release.protocol,
    quality: release.quality,
    languages: list(release.languages),
    sizeBytes: release.sizeBytes,
    publishedAt: release.publishedAt,
    ageMinutes: release.ageMinutes,
    seeders: release.seeders,
    leechers: release.leechers,
    releaseGroup: release.releaseGroup,
    decision:
      release.decision === undefined
        ? undefined
        : { approved: release.decision.approved, rejections: [...release.decision.rejections] },
    detail:
      release.detail === undefined
        ? undefined
        : {
            customFormats: list(release.detail.customFormats),
            customFormatScore: release.detail.customFormatScore,
            indexerFlags: list(release.detail.indexerFlags),
            categories: list(release.detail.categories),
          },
  };

  switch (release.application) {
    case "sonarr":
      return {
        ...base,
        application: "sonarr",
        sonarr: {
          seriesTitle: release.sonarr.seriesTitle,
          seasonNumber: release.sonarr.seasonNumber,
          episodeNumbers: list(release.sonarr.episodeNumbers),
          absoluteEpisodeNumbers: list(release.sonarr.absoluteEpisodeNumbers),
          fullSeason: release.sonarr.fullSeason,
        },
      };
    case "radarr":
      return {
        ...base,
        application: "radarr",
        radarr: {
          movieTitles: list(release.radarr.movieTitles),
          year: release.radarr.year,
          edition: release.radarr.edition,
        },
      };
    case "lidarr":
      return {
        ...base,
        application: "lidarr",
        lidarr: {
          searched: release.lidarr.searched,
          artistName: release.lidarr.artistName,
          albumTitle: release.lidarr.albumTitle,
          discography: release.lidarr.discography,
        },
      };
    case "prowlarr":
      return {
        ...base,
        application: "prowlarr",
        prowlarr: { grabs: release.prowlarr.grabs, files: release.prowlarr.files },
      };
  }
}

/**
 * Publishes one search's results, minting a reference for each release.
 *
 * The mint is where the substitution happens: the upstream cache identity goes
 * into the store, keyed by a random token, and the caller receives the token.
 * The identity itself — the release GUID and its indexer — never appears in the
 * published payload, which is why the grab tool can accept only a reference.
 *
 * A reference minted after a grab of its release lost its answer can grab the
 * release again, so a warning says what to check before it does.
 */
function publishSearch(
  invocation: OperationInvocation,
  request: ReleaseSearchRequest,
  data: ReleaseSearchData,
): { readonly data: ReleaseSearchResult; readonly warnings: readonly string[] } {
  const search = queryDigest(digestPartsFor(invocation.application, request));
  const media = mediaContextKey(request);
  const warnings: string[] = [];

  const releases = data.items.map((item) => {
    const knownLosses = invocation.state.releaseGrabs.losses(item.identity);
    const entry = invocation.state.references.mint({
      kind: "release",
      applications: [item.identity.application],
      payload: () => ({
        kind: "domain",
        snapshot: {
          upstreamId: item.identity.guid,
          fingerprint: releaseFingerprint(item),
          detail: {
            kind: "release",
            target: request.target,
            search,
            media,
            title: item.release.title,
            protocol: item.release.protocol,
            indexerId: item.identity.indexerId,
            indexerName: item.release.indexer.name,
            knownLosses,
          } satisfies ReleaseSnapshotDetail,
        },
      }),
    });
    if (knownLosses > 0) {
      warnings.push(
        `the answer to an earlier grab of release ${entry.reference} was lost, so it may already have been grabbed; check the application's history and the download client before grabbing it`,
      );
    }
    return publishRelease(item.release, entry.reference);
  });

  const published: ReleaseSearchResult = {
    target: data.target,
    releases,
    completeness:
      data.completeness === undefined
        ? undefined
        : {
            complete: data.completeness.complete,
            queried: data.completeness.queried,
            succeeded: data.completeness.succeeded,
            indexers: data.completeness.indexers.map((outcome) => ({
              indexer: publishIndexer(outcome.indexer),
              state: outcome.state,
              releases: outcome.releases,
              reason: outcome.reason,
            })),
          },
  };
  return { data: published, warnings };
}

/**
 * Builds the adapter-facing search request from validated tool arguments.
 *
 * This is the only place a caller's opaque media reference becomes an upstream
 * identifier, and the switch is exhaustive over the published target union so a
 * new target cannot reach an adapter unmapped.
 */
function buildSearchRequest(
  invocation: OperationInvocation,
  input: ReleaseSearchInput,
): Resolved<ReleaseSearchRequest> {
  const base = { detail: input.detail, paging: { pageSize: input.pageSize, cursor: input.cursor } };

  switch (input.target) {
    case "sonarr_episode": {
      const episodeId = resolveUpstreamId(invocation, input.episode, "episode", "episode");
      return episodeId.ok
        ? { ok: true, value: { ...base, target: "sonarr_episode", episodeId: episodeId.value } }
        : episodeId;
    }
    case "sonarr_season": {
      const seriesId = resolveUpstreamId(invocation, input.series, "series", "series");
      return seriesId.ok
        ? {
            ok: true,
            value: {
              ...base,
              target: "sonarr_season",
              seriesId: seriesId.value,
              seasonNumber: input.seasonNumber,
            },
          }
        : seriesId;
    }
    case "radarr_movie": {
      const movieId = resolveUpstreamId(invocation, input.movie, "movie", "movie");
      return movieId.ok
        ? { ok: true, value: { ...base, target: "radarr_movie", movieId: movieId.value } }
        : movieId;
    }
    case "lidarr_album": {
      const albumId = resolveUpstreamId(invocation, input.album, "album", "album");
      return albumId.ok
        ? { ok: true, value: { ...base, target: "lidarr_album", albumId: albumId.value } }
        : albumId;
    }
    case "lidarr_artist": {
      const artistId = resolveUpstreamId(invocation, input.artist, "artist", "artist");
      return artistId.ok
        ? { ok: true, value: { ...base, target: "lidarr_artist", artistId: artistId.value } }
        : artistId;
    }
    case "prowlarr_aggregate":
      return { ok: true, value: { ...base, target: "prowlarr_aggregate", term: input.term } };
  }
}

/**
 * Runs one bounded interactive release search for one application.
 *
 * The arguments are re-validated against the tool's own published schema rather
 * than cast, so the handler works on a value the contract vouches for whether
 * it arrived through the MCP transport or from an internal caller.
 */
export const releaseSearchHandler: OperationHandler = async (invocation) => {
  const parsed = releaseSearchInputSchema.safeParse(invocation.input);
  if (!parsed.success) {
    return {
      status: "error",
      error: invalid(invocation, "the arguments do not match the arr_release_search input schema"),
    };
  }

  const request = buildSearchRequest(invocation, parsed.data as ReleaseSearchInput);
  if (!request.ok) {
    return { status: "error", error: request.error };
  }

  const outcome = await runReleaseSearch(
    invocation.application,
    invocation.adapter.client,
    request.value,
    { clock: invocation.state.clock },
  );
  if (outcome.status === "error") {
    return { status: "error", error: outcome.error };
  }

  const { data, warnings } = publishSearch(invocation, request.value, outcome.data);
  return {
    status: "ok",
    data,
    continuation: outcome.continuation,
    warnings: [...(outcome.warnings ?? []), ...warnings],
  };
};

/**
 * One selected release, resolved back into everything the grab needs.
 *
 * The identity is rebuilt from the store rather than from anything the caller
 * sent, which is what makes "a grab can only target something this server
 * produced" a property of the code and not of the schema alone.
 */
interface SelectedRelease {
  readonly reference: string;
  readonly identity: ReleaseCacheIdentity;
  readonly detail: ReleaseSnapshotDetail;
  readonly fingerprint: string;
}

/**
 * Turns one release reference back into the upstream cache identity it stands
 * for.
 *
 * The shared dispatcher already rejected a forged, expired, previous-lifetime,
 * or wrong-kind reference before any instance was probed. What is left to check
 * here is what only this tool knows: that the entry really holds a release
 * snapshot, and that it belongs to the application this invocation targets.
 */
function resolveRelease(invocation: OperationInvocation, token: string): Resolved<SelectedRelease> {
  const resolution = invocation.state.references.resolve(token, "release");
  if (!resolution.ok) {
    return {
      ok: false,
      error: toolErrorForReferenceFailure(resolution.reason, "release", invocation.application),
    };
  }

  const entry = resolution.entry;
  if (!entry.applications.includes(invocation.application)) {
    return { ok: false, error: invalid(invocation, "a release names a different application") };
  }

  const detail = readReleaseDetail(entry);
  if (detail === undefined || entry.payload.kind !== "domain") {
    return { ok: false, error: invalid(invocation, "a release does not name a search result") };
  }

  return {
    ok: true,
    value: {
      reference: token,
      identity: {
        application: invocation.application,
        guid: entry.payload.snapshot.upstreamId,
        indexerId: detail.indexerId,
      },
      detail,
      fingerprint: entry.payload.snapshot.fingerprint,
    },
  };
}

function readGrabInput(invocation: OperationInvocation): Resolved<readonly SelectedRelease[]> {
  const parsed = releaseGrabInputSchema.safeParse(invocation.input);
  if (!parsed.success) {
    return {
      ok: false,
      error: invalid(invocation, "the arguments do not match the arr_release_grab input schema"),
    };
  }

  const input = parsed.data as ReleaseGrabInput;
  if (!("releases" in input)) {
    // The plan-apply form carries no intent of its own; the dispatcher replaces
    // it with the plan's recorded intent before a handler ever runs, so seeing
    // one here means the plan reference did not resolve to this tool's intent.
    return { ok: false, error: invalid(invocation, "no releases were named for this grab") };
  }

  const selected: SelectedRelease[] = [];
  const seen = new Set<string>();
  for (const token of input.releases) {
    if (seen.has(token)) {
      // Naming one release twice does not ask for two grabs, and sending the
      // same one again is exactly the duplicate the receipt exists to prevent.
      continue;
    }
    seen.add(token);
    const resolved = resolveRelease(invocation, token);
    if (!resolved.ok) {
      return resolved;
    }
    selected.push(resolved.value);
  }
  return { ok: true, value: selected };
}

/**
 * Everything one reference is bound to, as one comparable string.
 *
 * The search digest and the media context are in here rather than merely
 * recorded, which is what makes the binding load-bearing: a plan's read set is
 * a digest of these, so applying it re-checks that each reference still stands
 * for the same result of the same search in the same media context, not just
 * that a token of the right kind still resolves. Nothing here reaches a caller
 * in the clear — the published read set carries only the hash.
 */
function releaseBinding(release: SelectedRelease): string {
  const detail = release.detail;
  return [release.reference, release.fingerprint, detail.target, detail.search, detail.media].join(
    "|",
  );
}

/** Why a selected release is not sent: another grab of it, or the reference this selection uses. */
type SelectionHold = ReleaseGrabHold | { readonly duplicateOf: string };

const holdReasons: Readonly<Record<ReleaseGrabHold, string>> = {
  lost: "the answer to an earlier grab of this release was lost, so it may already have been grabbed",
  in_flight: "another grab of this release was still being sent",
};

function describeHold(hold: SelectionHold): { readonly reason: string; readonly advice: string } {
  return typeof hold === "string"
    ? { reason: holdReasons[hold], advice: heldGrabRemediation }
    : {
        reason: `this selection uses ${hold.duplicateOf} for this release`,
        advice: `Go by the outcome of ${hold.duplicateOf}, which this call uses for the release, and do not also grab this one.`,
      };
}

function heldError(application: ApplicationId, hold: SelectionHold): ToolError {
  const { reason, advice } = describeHold(hold);
  return createToolError({
    code: "conflict",
    message: `${application}: ${reason}; nothing was sent for ${typeof hold === "string" ? "it" : "this one"}`,
    application,
    remediation: advice,
  });
}

const contextKind = "release-grab";

/** What the precondition reader found, which the handler acts on for its whole call. */
interface ReleaseGrabContext {
  readonly kind: typeof contextKind;
  readonly releases: readonly SelectedRelease[];
  /** The selected references that are held back, and why. */
  readonly holds: ReadonlyMap<string, SelectionHold>;
}

function isReleaseGrabContext(value: unknown): value is ReleaseGrabContext {
  return isRecord(value) && value.kind === contextKind;
}

function holdOf(
  invocation: OperationInvocation,
  { identity, detail }: SelectedRelease,
): ReleaseGrabHold | undefined {
  return invocation.state.releaseGrabs.heldBy(identity, detail.knownLosses);
}

/**
 * What holds back each release of a selection. The first reference to a release
 * that nothing holds back is the one that sends it, and a later one is a
 * duplicate.
 */
function selectionHolds(
  invocation: OperationInvocation,
  releases: readonly SelectedRelease[],
): ReadonlyMap<string, SelectionHold> {
  const holds = new Map<string, SelectionHold>();
  const sending = new Map<string, string>();
  for (const release of releases) {
    const key = releaseKey(release.identity);
    const duplicateOf = sending.get(key);
    const hold = duplicateOf === undefined ? holdOf(invocation, release) : { duplicateOf };
    if (hold === undefined) {
      sending.set(key, release.reference);
    } else {
      holds.set(release.reference, hold);
    }
  }
  return holds;
}

/**
 * The read set a grab plan depends on: which releases were selected, what each
 * reference was minted to stand for, and which of them are held back. The plan
 * predicts only the others, so one that is held back since, or no longer is,
 * makes it stale.
 *
 * Re-running it immediately before apply is what rechecks reference expiry at
 * the moment of the grab — an expired reference no longer resolves, so the read
 * is blocked with the same `stale_reference` a caller recovers from by
 * repeating the search. It is the first of two expiry checks, not the only one:
 * a bulk grab sends its requests in batches, so each request re-checks its own
 * reference again just before it goes out. The upstream cache itself is only
 * observable by trying the grab, which the adapter does next and reports as its
 * own typed failure.
 */
export const releaseGrabPreconditions: PreconditionReader = (invocation) => {
  const selected = readGrabInput(invocation);
  if (!selected.ok) {
    return Promise.resolve<PreconditionRead>({ status: "blocked", error: selected.error });
  }

  const holds = selectionHolds(invocation, selected.value);
  return Promise.resolve<PreconditionRead>({
    status: "ok",
    validated: { kind: contextKind, releases: selected.value, holds } satisfies ReleaseGrabContext,
    observations: [
      {
        key: "grab-releases",
        // Sorted so naming the same releases in another order is the same read
        // set, matching how the apply receipt already identifies a mutation.
        value: selected.value.map(releaseBinding).sort(),
      },
      {
        key: "releases-held-back",
        value: [...holds]
          .map(([reference, hold]) => `${reference}|${describeHold(hold).reason}`)
          .sort(),
      },
    ],
  });
};

function grabEffect(application: ApplicationId, release: SelectedRelease): Effect {
  return {
    application,
    severity: "consequential",
    summary: `send ${release.detail.title} to the download client`,
  };
}

function plannedRelease(application: ApplicationId, release: SelectedRelease) {
  return {
    reference: release.reference,
    application,
    title: release.detail.title,
    indexer: { id: release.detail.indexerId, name: release.detail.indexerName },
    protocol: release.detail.protocol,
  };
}

/** Whether a grab failed without proof that the application did nothing. */
function isLost(error: ToolError | undefined): boolean {
  return error !== undefined && !toolErrorProvesNoEffect(error.code);
}

/**
 * Grabs releases a previous search returned.
 *
 * Nothing reaches an instance outside apply mode: plan discloses the effects and
 * returns, and a read-mode invocation — which the published schema cannot
 * produce, since a mode is required — is refused rather than quietly treated as
 * one of the two. Each selected release is then grabbed on its own and reports
 * its own outcome, so a mixed result stays mixed instead of collapsing into a
 * single success or a single failure. One whose answer was lost keeps the whole
 * call's outcome unknown, whatever was accepted beside it, and is not sent again
 * by any other call until a new search returns it.
 *
 * What the precondition reader found held back stays so for the whole call, so
 * an apply never sends a release its plan said it would not.
 */
export const releaseGrabHandler: OperationHandler = async (invocation) => {
  const application = invocation.application;
  const context = invocation.validated;
  if (!isReleaseGrabContext(context)) {
    return {
      status: "error",
      error: createToolError({
        code: "conflict",
        message: `${application}: the current state of this mutation was not validated`,
        application,
      }),
    };
  }
  const { releases, holds } = context;

  if (invocation.mode === "plan") {
    const data: ReleaseGrabResultData = {
      stage: "planned",
      releases: releases.map((release) => plannedRelease(application, release)),
    };
    return {
      status: "ok",
      data,
      plan: {
        requestedEffects: releases.map((release) => grabEffect(application, release)),
        // Every selected release is still resolvable and still within its
        // lifetime, so each one apply would not hold back is predicted; whether
        // the instance's own cache still holds it is only knowable by asking,
        // which apply does.
        predictedEffects: releases
          .filter((release) => !holds.has(release.reference))
          .map((release) => grabEffect(application, release)),
        warnings: [
          "a release reference expires before the instance's own search cache does; apply this plan before it does or repeat the search",
          ...[...holds].map(([reference, hold]) => {
            const { reason, advice } = describeHold(hold);
            return `release ${reference} would not be sent: ${reason}. ${advice}`;
          }),
        ],
      },
    };
  }

  if (invocation.mode !== "apply") {
    return {
      status: "error",
      error: invalid(invocation, "a grab runs only in plan or apply mode"),
    };
  }

  const { releaseGrabs } = invocation.state;
  const sendable = releases.filter((release) => !holds.has(release.reference));
  const requests: readonly ReleaseGrabRequest[] = sendable.map((release) => ({
    reference: release.reference,
    identity: release.identity,
    // Checked again just before this release's own request goes out. The
    // batching below means a later request runs some time after the
    // preconditions were read, and a reference that ran out in between must be
    // refused rather than acted on, as must a release another call has claimed
    // or lost since. The claim comes last, in the same step as the request, so
    // no other call can send the release in between, and there is never a claim
    // without a request to end it.
    recheck: () => {
      const current = resolveRelease(invocation, release.reference);
      if (!current.ok || releaseBinding(current.value) !== releaseBinding(release)) {
        return current.ok
          ? invalid(invocation, "a release no longer stands for the result it was selected from")
          : current.error;
      }
      const hold = holdOf(invocation, release);
      if (hold !== undefined) {
        return heldError(application, hold);
      }
      releaseGrabs.claim(release.identity);
      return undefined;
    },
    // Settled by its own answer, so neither a release still being sent nor a
    // failure of the call can keep, end, or miscount this one's claim.
    onAnswer: (error) => releaseGrabs.settle(release.identity, isLost(error)),
  }));
  const result = await runReleaseGrab(application, invocation.adapter.client, requests);

  const byReference = new Map<string, ReleaseGrabOutcome>();
  for (const [reference, hold] of holds) {
    byReference.set(reference, {
      reference,
      state: "failed",
      error: heldError(application, hold),
    });
  }
  for (const outcome of result.outcomes) {
    byReference.set(outcome.reference, outcome);
  }
  let lost: ToolError | undefined;
  const items: ItemOutcome[] = releases.map((release) => {
    const outcome = byReference.get(release.reference);
    let error = outcome?.error;
    const unknown = isLost(error);
    if (error !== undefined && unknown) {
      error = withUnknownOutcomeAdvice(error, "arr_release_grab", undefined);
      lost ??= error;
    }
    return {
      reference: release.reference,
      status: outcome?.state === "accepted" ? "ok" : "error",
      warnings: unknown
        ? ["the answer to this grab was lost, so the release may have been grabbed"]
        : [],
      ...(error === undefined ? {} : { error }),
    };
  });

  // A release held back, or whose grab was refused, was not grabbed.
  const effects = releases
    .filter((release) => {
      const outcome = byReference.get(release.reference);
      return outcome?.state === "accepted" || isLost(outcome?.error);
    })
    .map((release) => grabEffect(application, release));
  // Settled as unknown even where nothing was accepted, so that the receipt
  // keeps the items and a repeated call reports them. The published data can
  // only call a release accepted or failed, and nothing established either for a
  // lost one, so the items alone report this call.
  if (lost !== undefined) {
    return { status: "ok", outcomeUnknown: lost, items, effects };
  }

  const data: ReleaseGrabResultData = {
    stage: "applied",
    requested: releases.length,
    accepted: result.accepted,
    releases: releases.map((release) => ({
      ...plannedRelease(application, release),
      outcome: byReference.get(release.reference)?.state ?? "failed",
    })),
  };

  // Nothing was accepted and, with no answer lost, every error proves that its
  // release was not grabbed. So the call failed without effect, and its receipt
  // leaves the retry the caller is entitled to open, however the reasons differ.
  // The per-release errors still travel with it, so no failure is concealed by
  // the collapse.
  if (result.accepted === 0 && releases.length > 0) {
    return { status: "ok", unattempted: grabFailure(application, items), items, effects: [] };
  }

  return { status: "ok", data, items, effects };
};

/**
 * Names the failure of a grab in which no release was accepted.
 *
 * When every release failed the same way, that code and its remediation are the
 * answer and are kept. When they failed differently there is no single remedy,
 * so the shared partial-failure code points the caller at the per-release
 * outcomes, which carry each original code untouched.
 */
function grabFailure(application: ApplicationId, items: readonly ItemOutcome[]): ToolError {
  const codes = new Set(items.map((item) => item.error?.code));
  const first = items[0]?.error;
  if (codes.size === 1 && first !== undefined) {
    return first;
  }
  return createSummaryError(
    {
      code: "partial_failure",
      message: `${application}: no release was accepted; each one reports its own outcome`,
      application,
    },
    items.map((item) => item.error),
  );
}

/**
 * `arr_search_start`: the other half of acquisition, and the opposite trade.
 *
 * An interactive search hands the caller the releases and lets it choose; an
 * automatic search asks the application to do the whole thing itself, grab
 * included. That is why this is a mutation with a job rather than a bounded
 * read: nothing comes back but the identity of the work that started.
 *
 * The upstream endpoint behind it is a generic command dispatcher, which the
 * tool contract forbids exposing. It is not exposed: the caller names a typed
 * target, `adapters/acquisition/commands.ts` holds the closed table from target
 * to command name, and no caller-supplied string reaches that table or the
 * request body.
 */

/**
 * The media a start request names, resolved once.
 *
 * Both halves of the handler need this — the plan republishes the references
 * and the apply sends the identifiers — so it is resolved before the mode is
 * branched on, which is also what makes a bad reference fail identically in
 * plan and in apply.
 */
interface SearchSelection {
  readonly request: SearchStartRequest;
  /** The opaque references the caller named, echoed back by a plan. */
  readonly references: readonly string[];
}

/**
 * Resolves every media reference an automatic search names.
 *
 * A wanted-list search names none: `missing` and `cutoff_unmet` describe a
 * whole library rather than a set of records, so their only argument is whether
 * to stay inside the monitored set.
 */
function buildSearchStart(
  invocation: OperationInvocation,
  input: Extract<SearchStartInput, { readonly target: SearchStartTarget }>,
): Resolved<SearchSelection> {
  switch (input.target) {
    case "sonarr_episode": {
      const ids = resolveUpstreamIds(invocation, input.episodes, "episode", "episodes");
      return ids.ok
        ? {
            ok: true,
            value: {
              request: { target: "sonarr_episode", episodeIds: ids.value },
              references: input.episodes,
            },
          }
        : ids;
    }
    case "sonarr_season": {
      const seriesId = resolveUpstreamId(invocation, input.series, "series", "series");
      return seriesId.ok
        ? {
            ok: true,
            value: {
              request: {
                target: "sonarr_season",
                seriesId: seriesId.value,
                seasonNumber: input.seasonNumber,
              },
              references: [input.series],
            },
          }
        : seriesId;
    }
    case "sonarr_series": {
      const seriesId = resolveUpstreamId(invocation, input.series, "series", "series");
      return seriesId.ok
        ? {
            ok: true,
            value: {
              request: { target: "sonarr_series", seriesId: seriesId.value },
              references: [input.series],
            },
          }
        : seriesId;
    }
    case "radarr_movie": {
      const ids = resolveUpstreamIds(invocation, input.movies, "movie", "movies");
      return ids.ok
        ? {
            ok: true,
            value: {
              request: { target: "radarr_movie", movieIds: ids.value },
              references: input.movies,
            },
          }
        : ids;
    }
    case "lidarr_album": {
      const ids = resolveUpstreamIds(invocation, input.albums, "album", "albums");
      return ids.ok
        ? {
            ok: true,
            value: {
              request: { target: "lidarr_album", albumIds: ids.value },
              references: input.albums,
            },
          }
        : ids;
    }
    case "lidarr_artist": {
      const artistId = resolveUpstreamId(invocation, input.artist, "artist", "artist");
      return artistId.ok
        ? {
            ok: true,
            value: {
              request: { target: "lidarr_artist", artistId: artistId.value },
              references: [input.artist],
            },
          }
        : artistId;
    }
    case "missing":
    case "cutoff_unmet":
      return {
        ok: true,
        value: {
          request: { target: input.target, monitoredOnly: input.monitoredOnly },
          references: [],
        },
      };
  }
}

interface SearchStartIntent {
  readonly selection: SearchSelection;
  /** The allowlisted command this target compiles to on this application. */
  readonly command: string;
}

/**
 * Narrows a validated input to the intent this application can actually run.
 *
 * Two things are checked here that the schema cannot: that the caller supplied
 * a direct intent rather than an unresolved plan reference, and that the
 * selected application has a command for the target at all. The second is a
 * capability answer rather than a validation one, which is why it is an
 * `unsupported_capability` and not an `invalid_input`.
 */
function readSearchStart(invocation: OperationInvocation): Resolved<SearchStartIntent> {
  const parsed = searchStartInputSchema.safeParse(invocation.input);
  if (!parsed.success) {
    return {
      ok: false,
      error: invalid(invocation, "the arguments do not match the arr_search_start input schema"),
    };
  }

  const input = parsed.data as SearchStartInput;
  if (!("target" in input)) {
    // The plan-apply form carries no intent of its own; the dispatcher replaces
    // it with the plan's recorded intent before a handler ever runs.
    return { ok: false, error: invalid(invocation, "no search target was named") };
  }

  const command = searchCommandName(invocation.application, input.target);
  if (command === undefined) {
    return {
      ok: false,
      error: createToolError({
        code: "unsupported_capability",
        message: `${invocation.application}: the ${input.target} automatic search is not available on this application`,
        application: invocation.application,
      }),
    };
  }

  // An application whose wanted-list commands search monitored media only
  // cannot be asked to search past it, and sending the command anyway would
  // run a narrower search than the caller asked for while reporting success.
  if (
    (input.target === "missing" || input.target === "cutoff_unmet") &&
    !input.monitoredOnly &&
    wantedSearchOf(invocation.application) === "monitored_only"
  ) {
    return {
      ok: false,
      error: createToolError({
        code: "invalid_input",
        message: `${invocation.application}: the ${input.target} search covers monitored media only on this application`,
        application: invocation.application,
        remediation: "Set monitoredOnly to true; the search then covers monitored media only.",
      }),
    };
  }

  const selection = buildSearchStart(invocation, input);
  return selection.ok ? { ok: true, value: { selection: selection.value, command } } : selection;
}

/**
 * The read set an automatic-search plan depends on: the current state of the
 * media it would search for.
 *
 * Two checks run here, and the second is the one only an upstream read can
 * make. Re-resolving the references catches one that expired between planning
 * and applying, so it blocks the command rather than being silently dropped
 * from it. Reading each named record then catches what the process-local
 * reference cannot know at all: a record deleted since the reference was minted
 * answers `404` and becomes a `stale_reference`, and one whose monitoring
 * changed produces a different read set, so a plan built against the old state
 * is stale. Running it immediately before apply is what makes it the
 * current-state validation a mutation owes rather than a snapshot of whenever
 * the caller last looked.
 *
 * A wanted-list search names no record, so it reads none: its scope is the
 * whole library, which no read of this shape could fingerprint, and the
 * command's own filter is the entire contract.
 */
export const searchStartPreconditions: PreconditionReader = async (invocation) => {
  const intent = readSearchStart(invocation);
  if (!intent.ok) {
    return { status: "blocked", error: intent.error };
  }

  const request = intent.value.selection.request;
  const states = await readSearchTargets(
    invocation.adapter.client,
    invocation.application,
    request,
  );

  return {
    status: "ok",
    observations: [
      {
        key: "search-targets",
        // Built from the resolved request rather than from the caller's own
        // argument order, and sorted, so naming the same records in another
        // order is the same read set.
        value: [intent.value.command, ...scopeKeys(request), ...states].sort(),
      },
    ],
  };
};

/** The parts of a request's scope that are not a record this server can read. */
function scopeKeys(request: SearchStartRequest): readonly string[] {
  switch (request.target) {
    case "sonarr_season":
      return [`season:${request.seasonNumber}`];
    case "missing":
    case "cutoff_unmet":
      return [`monitored:${request.monitoredOnly}`];
    case "sonarr_episode":
    case "sonarr_series":
    case "radarr_movie":
    case "lidarr_album":
    case "lidarr_artist":
      return [];
  }
}

/**
 * How much work one automatic search asks for.
 *
 * A wanted-list search is the consequential one and says so: it can grab across
 * a whole library, and the count of what it will touch is not knowable before
 * it runs. Its scope is described exactly as it is sent — the monitored wanted
 * items when the caller asked for that, and otherwise the application's own
 * default wanted scope, which is not the same as "everything" and is not
 * claimed to be. A search for named records states how many.
 */
function searchStartEffect(application: ApplicationId, intent: SearchStartIntent): Effect {
  return {
    application,
    severity: "consequential",
    summary: `run ${intent.command} for ${searchScope(intent)}, which may grab and download releases`,
  };
}

/**
 * What one search covers, including whether that is unmonitored media too.
 *
 * Lidarr's two targeted searches differ in exactly that, and in the direction
 * a caller would not guess: an album search searches every album it names,
 * monitored or not, while an artist search covers only the artist's monitored
 * albums.
 */
function searchScope(intent: SearchStartIntent): string {
  const request = intent.selection.request;
  switch (request.target) {
    case "missing":
    case "cutoff_unmet":
      return request.monitoredOnly
        ? "every monitored wanted item"
        : "the application's own default wanted scope";
    case "lidarr_album":
      return `${intent.selection.references.length} selected album(s), whether or not each is monitored`;
    case "lidarr_artist":
      return "the selected artist's monitored albums only";
    case "sonarr_episode":
    case "sonarr_season":
    case "sonarr_series":
    case "radarr_movie":
      return `${intent.selection.references.length} selected item(s)`;
  }
}

/**
 * What the caller has to be told about a scope this server could not express.
 *
 * `monitoredOnly: false` does not mean "search unmonitored media too": the
 * upstream filter selects rather than switches, so asking for unmonitored items
 * would search media the caller never named. The command is therefore sent
 * without a filter, at whatever wanted scope the application itself uses, and
 * that difference is disclosed rather than papered over.
 */
function scopeWarnings(request: SearchStartRequest): readonly string[] {
  const wanted = request.target === "missing" || request.target === "cutoff_unmet";
  return wanted && !request.monitoredOnly
    ? [
        "this search runs at the application's own default wanted scope; these commands cannot be widened past it, so unmonitored media may still be excluded",
      ]
    : [];
}

/**
 * Starts one allowlisted automatic search.
 *
 * Plan sends no command: it reads the instance to check that the application
 * supports the variant and that every named record is still there, then
 * discloses what applying would run. Apply sends the command and projects the
 * accepted one into a normalized job, which is the only thing a caller follows
 * afterwards. A read-mode invocation — which the published schema cannot
 * produce, since a mode is required — is refused rather than quietly treated as
 * one of the two.
 *
 * The projected job reports itself as uncancellable. That is not a guess: the
 * upstream cancel route is a `DELETE` the shared client does not expose, so
 * this server cannot request cancellation and says so, instead of accepting a
 * cancellation it would silently fail to make. A caller that needs the current
 * state of a running command reads it through `arr_activity_query`'s `commands`
 * view, which lists what the instance is actually running.
 */
export const searchStartHandler: OperationHandler = async (invocation) => {
  const intent = readSearchStart(invocation);
  if (!intent.ok) {
    return { status: "error", error: intent.error };
  }
  const application = invocation.application;
  const { selection, command } = intent.value;

  if (invocation.mode === "plan") {
    const data: SearchStartResultData = {
      stage: "planned",
      target: selection.request.target,
      application,
      command,
      media: [...selection.references],
    };
    const effect = searchStartEffect(application, intent.value);
    return {
      status: "ok",
      data,
      warnings: scopeWarnings(selection.request),
      plan: {
        requestedEffects: [effect],
        // Every named record still resolves and the application has the
        // command, so the search is predicted to start. What it will find, and
        // whether it grabs anything, is the application's own decision and is
        // deliberately not predicted here.
        predictedEffects: [effect],
      },
    };
  }

  if (invocation.mode !== "apply") {
    return {
      status: "error",
      error: invalid(invocation, "an automatic search runs only in plan or apply mode"),
    };
  }

  const effects = [searchStartEffect(application, intent.value)];
  invocation.onSend?.(effects);
  const started = await startSearchCommand(
    invocation.adapter.client,
    application,
    selection.request,
    command,
  );
  const record = invocation.state.jobs.project({
    application,
    command: { name: started.name, upstreamId: started.upstreamId },
    // The instance's own sentence about the command is reported below, on this
    // call, but is not written into the projection unless it explains a bad
    // ending: a job read republishes what the projection holds every time, and
    // "Refreshing series" beside a job that has since succeeded is prose in a
    // channel that means something needs attention.
    observation: observationForJob(started.observation, started.message),
    // See the handler's own note: this server has no way to ask upstream to
    // stop a command, so the job never claims it can.
    cancellation: { supported: false },
  });

  const data: SearchStartResultData = {
    stage: "started",
    target: selection.request.target,
    job: projectJob(record),
  };
  return {
    status: "ok",
    data,
    warnings: [...scopeWarnings(selection.request), ...(started.observation.warnings ?? [])],
    job: record.reference,
    effects,
  };
};
