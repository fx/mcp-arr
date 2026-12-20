import type { LibraryTitle } from "../../adapters/library/titles.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import type { MediaContext } from "./context.js";
import { type MediaError, mediaError, mediaErrorFor } from "./errors.js";
import { type DeclaredKind, declaredKindProfiles } from "./kinds.js";
import { kindAdapter } from "./probe.js";
import { publishedText } from "./published-text.js";
import type { TitleId } from "./units.js";

/**
 * A title id must be safe to publish verbatim. Every tool names a title by
 * the same id, so a result cannot redact part of one and still be usable.
 */
export function canPublishTitleId(context: MediaContext, id: TitleId): boolean {
  return typeof id !== "string" || !context.registry.idCarriesConfiguredKey(id);
}

/**
 * A title named by kind and id, resolved to the library record it is filed
 * as — or to nothing, for a title that is not in the library.
 */
export type ResolvedTitle =
  | {
      readonly ok: true;
      readonly adapter: ApplicationAdapter;
      /** The version the instance answered with. */
      readonly version: string;
      readonly record: LibraryTitle | undefined;
      /** The record's title as a result may carry it, where anything publishable is left. */
      readonly title: string | undefined;
    }
  | { readonly ok: false; readonly error: MediaError };

/**
 * Resolves one title within this call.
 *
 * The id is the metadata source's, so it survives a restart, and the library
 * record it stands for is found again on every call rather than remembered.
 */
export async function resolveTitle(
  context: MediaContext,
  kind: DeclaredKind,
  id: TitleId,
  mode: "exact" | "include_merged" = "exact",
): Promise<ResolvedTitle> {
  if (!canPublishTitleId(context, id)) {
    return { ok: false, error: mediaError(kind, "invalid_input") };
  }
  const served = await kindAdapter(context, kind);
  if (!served.ok) {
    return served;
  }
  try {
    // A merged id can locate an artist for status or a search, but must
    // never redirect a removal or fix to a different id.
    const { library } = declaredKindProfiles[kind];
    const read =
      mode === "include_merged" ? (library.readIncludingMerged ?? library.read) : library.read;
    const record = await read(served.adapter.client, id);
    const title = record?.title === undefined ? undefined : publishedText(context, record.title);
    return { ok: true, adapter: served.adapter, version: served.version, record, title };
  } catch (error) {
    return { ok: false, error: mediaErrorFor(kind, error) };
  }
}

/** Compare an exact album lookup with the record and artist held when
 * removal began. A merge or reassignment cannot confirm the earlier write. */
export function sameAlbum(
  current: LibraryTitle | undefined,
  expected: Pick<LibraryTitle, "id" | "parent">,
): current is LibraryTitle & { parent: { id: number; externalId: string } } {
  return (
    current?.id === expected.id &&
    current.parent?.externalId !== undefined &&
    current.parent.id === expected.parent?.id &&
    current.parent.externalId === expected.parent.externalId
  );
}

/** The title fields a result names a title with. */
export function namedTitle<TKind extends DeclaredKind, TId extends TitleId>(
  kind: TKind,
  id: TId,
  title: string | undefined,
): { readonly kind: TKind; readonly id: TId; readonly title?: string } {
  return { kind, id, ...(title === undefined ? {} : { title }) };
}
