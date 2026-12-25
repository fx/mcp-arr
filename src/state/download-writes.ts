import type { ApplicationId } from "../applications.js";

/** One write sent to a download, by what is known of the download. */
export interface DownloadWrite {
  readonly application: ApplicationId;
  readonly mediaId?: number | undefined;
  /** The salted digest of the download-client identifier. */
  readonly downloadIdentity?: string | undefined;
}

/**
 * Every write this server sent to a download that can leave an ignore or
 * failure event in its history.
 *
 * Such an event names the download but not the request behind it, so it
 * confirms a write whose answer was lost only where no other write could have
 * left it. An event can land long after its request, so a write is counted for
 * as long as the process lives, unless the instance refused it.
 *
 * It is bounded per application. A write past the bound is not counted, and
 * from then on no write to that application is reported as the only one.
 */
export interface DownloadWrites {
  /** Counts a write, right before it is sent. */
  record(write: DownloadWrite): void;
  /** Takes back a write the instance definitively refused. */
  takeBack(write: DownloadWrite): void;
  /**
   * Whether no other counted write can have been to this write's download.
   * Never so for a write whose own download is unknown.
   */
  isOnly(write: DownloadWrite): boolean;
}

/** The most writes counted for one application. */
export const maxDownloadWrites = 1_000;

export function createDownloadWrites(maxEntries = maxDownloadWrites): DownloadWrites {
  // A write is told from the others by being this very object.
  const counted = new Map<ApplicationId, Set<DownloadWrite>>();
  const overflowed = new Set<ApplicationId>();
  return {
    record(write) {
      const writes = counted.get(write.application) ?? new Set();
      if (writes.size >= maxEntries) {
        overflowed.add(write.application);
        return;
      }
      counted.set(write.application, writes.add(write));
    },
    takeBack(write) {
      counted.get(write.application)?.delete(write);
    },
    isOnly(write) {
      if (write.downloadIdentity === undefined || overflowed.has(write.application)) {
        return false;
      }
      for (const other of counted.get(write.application) ?? []) {
        const sameDownload =
          other.downloadIdentity === undefined
            ? other.mediaId === undefined || other.mediaId === write.mediaId
            : other.downloadIdentity === write.downloadIdentity;
        if (other !== write && sameDownload) {
          return false;
        }
      }
      return true;
    },
  };
}
