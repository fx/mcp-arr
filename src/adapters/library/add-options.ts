import type { UpstreamResource } from "./changes.js";

/**
 * The add options an application keeps on an added title's record until it
 * has applied them, read and stripped without depending on anything else, so
 * the write builders and the tool layer share one reading of them.
 */

/**
 * Whether a record still carries the add options its add asked for, which an
 * application that keeps them there clears once it has applied them. Lidarr's
 * serializer omits a null member, so an absent and a null value both mean the
 * actions have run.
 */
export function hasPendingAddOptions(resource: UpstreamResource): boolean {
  return resource.addOptions !== undefined && resource.addOptions !== null;
}

/**
 * A record with any add options it carries taken off, so a write never sends
 * them back: an artist record written with the options it was read with would
 * re-arm the actions that clearing them marked done.
 */
export function withoutAddOptions<TRecord extends Readonly<Record<string, unknown>>>(
  record: TRecord,
): TRecord {
  const { addOptions: _addOptions, ...rest } = record;
  return rest as TRecord;
}
