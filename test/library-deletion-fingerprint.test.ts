import { describe, expect, it } from "vitest";
import type { UpstreamResource } from "../src/adapters/library/changes.js";
import { recordDeletionState } from "../src/adapters/library/files.js";

/**
 * The read set of a file-deleting record removal, pinned for the records the
 * loose resource parser accepts and neither application's usual shape
 * describes.
 *
 * A read set is a fingerprint: a plan is applied only while the state it
 * observed still hashes the same. So it is held to exactly the inputs it has
 * always hashed — a record's own `hasFile` whichever application reported it,
 * and the first file count reported under any media application's name, in the
 * order the set is declared — rather than narrowed to one application's field,
 * which would let a change to the other one go unnoticed. Every expected value
 * below is the one the read set produced before the media application profiles
 * existed.
 */
describe("record deletion read set", () => {
  const deleting = { deleteFiles: true, addImportListExclusion: false };

  function observed(statistics: unknown, extra: Record<string, unknown> = {}): string {
    const resource: UpstreamResource = { id: 14, ...extra, statistics };
    return JSON.stringify(recordDeletionState(resource, deleting));
  }

  it("observes hasFile on any record that reports it", () => {
    expect(observed({ episodeFileCount: 2, sizeOnDisk: 10 }, { hasFile: true })).toBe(
      '{"id":14,"hasFile":true,"fileCount":2,"sizeOnDisk":10}',
    );
    expect(observed({ episodeFileCount: 2, sizeOnDisk: 10 }, { hasFile: false })).toBe(
      '{"id":14,"hasFile":false,"fileCount":2,"sizeOnDisk":10}',
    );
  });

  it("observes the first file count reported under any application's name", () => {
    expect(observed({ movieFileCount: 3 })).toBe('{"id":14,"fileCount":3}');
    expect(observed({ episodeFileCount: null, movieFileCount: 4 })).toBe('{"id":14,"fileCount":4}');
    expect(observed({ episodeFileCount: 0, movieFileCount: 5 })).toBe('{"id":14,"fileCount":0}');
    expect(observed({ episodeFileCount: 6, movieFileCount: 7 })).toBe('{"id":14,"fileCount":6}');
    expect(observed({ movieFileCount: null })).toBe('{"id":14,"fileCount":null}');
    expect(observed({ episodeFileCount: null, movieFileCount: null })).toBe(
      '{"id":14,"fileCount":null}',
    );
    expect(observed({ sizeOnDisk: 8 })).toBe('{"id":14,"sizeOnDisk":8}');
    expect(observed([{ episodeFileCount: 9 }])).toBe('{"id":14}');
  });

  it("keeps every key in place, absent or not", () => {
    const resource: UpstreamResource = { id: 14, statistics: { movieFileCount: null } };
    expect(recordDeletionState(resource, deleting)).toStrictEqual({
      id: 14,
      path: undefined,
      hasFile: undefined,
      fileCount: null,
      sizeOnDisk: undefined,
    });
  });
});
