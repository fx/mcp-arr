import type { MediaApplication } from "../../adapters/library/model.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import { toolErrorCodeForUpstreamKind } from "../errors.js";
import type { MediaContext } from "./context.js";
import { type MediaError, mediaError } from "./errors.js";
import { type DeclaredKind, declaredKindProfiles, kindProfiles, type TitleKind } from "./kinds.js";

export type KindAdapter =
  | {
      readonly ok: true;
      readonly adapter: ApplicationAdapter;
      /** The version the instance answered with, for the checks that gate on one. */
      readonly version: string;
    }
  | { readonly ok: false; readonly error: MediaError };

/**
 * The adapter that serves one kind, once its instance has answered as a
 * version this server supports.
 *
 * A kind whose application is not configured is refused without a request,
 * and one whose instance is unreachable or too old is refused before anything
 * else is read from it, so a failure names the kind's own state rather than
 * whichever route happened to answer first.
 */
export async function kindAdapter(context: MediaContext, kind: DeclaredKind): Promise<KindAdapter> {
  const served = await applicationAdapter(context, declaredKindProfiles[kind].application);
  return served.ok ? served : { ok: false, error: served.error(kind) };
}

/**
 * The adapter of one application, probed once for every kind it serves; a
 * failure is stated for whichever kind asks, in that kind's own words.
 */
export async function applicationAdapter(
  context: MediaContext,
  application: MediaApplication,
): Promise<
  | Extract<KindAdapter, { readonly ok: true }>
  | { readonly ok: false; error(kind: DeclaredKind): MediaError }
> {
  const adapter = context.registry.adapter(application);
  if (adapter === undefined) {
    return { ok: false, error: (kind) => mediaError(kind, "unconfigured_application") };
  }
  const capability = await adapter.probe();
  switch (capability.status) {
    case "available":
      return { ok: true, adapter, version: capability.version };
    case "unsupported":
      return { ok: false, error: (kind) => mediaError(kind, "unsupported_capability") };
    case "unavailable":
      return {
        ok: false,
        error: (kind) =>
          mediaError(
            kind,
            toolErrorCodeForUpstreamKind(capability.failure.kind, "server_composed"),
          ),
      };
  }
}

/** The kinds this deployment serves, in {@link titleKinds} order. */
export function configuredKinds(context: MediaContext, kinds: readonly TitleKind[]): TitleKind[] {
  return kinds.filter(
    (kind) => context.registry.adapter(kindProfiles[kind].application) !== undefined,
  );
}
