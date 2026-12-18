import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  libraryChangeOutputSchema,
  libraryQueryOutputSchema,
} from "../src/tools/schemas/library.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import {
  assertCleanProtocolStdout,
  type SpawnedStdioProcess,
  spawnBuiltServer,
} from "./support/spawned-stdio.js";

/**
 * `arr_library_change` against a Lidarr over the transport.
 *
 * The in-process tests hold each Lidarr write to what it sends. What only the
 * protocol boundary answers is whether a caller reaching the built server over
 * stdio gets the same plan, the same refusal, and the same receipt, with stdout
 * carrying nothing but protocol messages. The Lidarr on the other end is a
 * loopback double holding the recorded library.
 */

const started: LidarrInstance[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

interface CallResult {
  result?: { isError?: boolean; structuredContent?: unknown };
}

interface Envelope {
  readonly status: string;
  readonly applications: ReadonlyArray<{
    readonly status: string;
    readonly warnings: readonly string[];
    readonly error?: { readonly code: string };
    readonly data?: { readonly items?: ReadonlyArray<Record<string, unknown>> };
  }>;
  readonly mutation?: {
    readonly requestedEffects: ReadonlyArray<{ readonly summary: string }>;
    readonly plan?: string;
    readonly receipt?: { readonly state: string };
  };
}

async function tool(
  child: SpawnedStdioProcess,
  id: number,
  name: "arr_library_change" | "arr_library_query",
  args: Record<string, unknown>,
): Promise<Envelope> {
  const called = (await child.request(id, "tools/call", { name, arguments: args })) as CallResult;
  const structured = called.result?.structuredContent;
  const schema =
    name === "arr_library_change" ? libraryChangeOutputSchema : libraryQueryOutputSchema;
  expect(schema.safeParse(structured).success, name).toBe(true);
  return structured as Envelope;
}

function items(envelope: Envelope): ReadonlyArray<Record<string, unknown>> {
  return envelope.applications[0]?.data?.items ?? [];
}

function reference(value: unknown): string {
  const found = (value as { reference?: unknown } | undefined)?.reference;
  if (typeof found !== "string") {
    throw new Error("Expected a published reference");
  }
  return found;
}

describe("arr_library_change against Lidarr over stdio", () => {
  it("plans an album add of a new artist, applies the plan, and refuses a second album while the artist is pending", async () => {
    const lidarr = await startLidarrInstance();
    started.push(lidarr);
    const child = spawnBuiltServer(lidarrInstanceEnvironment(lidarr), 15_000);

    try {
      await child.initializeSession(1, LATEST_PROTOCOL_VERSION);
      const artists = await tool(child, 2, "arr_library_query", {
        view: "artists",
        detail: "full",
        applications: ["lidarr"],
      });
      const artist = items(artists).find((item) => item.id === "17");
      const lookup = await tool(child, 3, "arr_library_query", {
        view: "lookup",
        term: "lidarr:00000000-0000-4000-8000-000000000004",
        applications: ["lidarr"],
      });
      const album = items(lookup).find(
        (item) => (item.lidarr as { kind?: string } | undefined)?.kind === "album",
      );
      const configuration = {
        rootFolder: reference(artist?.rootFolder),
        qualityProfile: reference(artist?.qualityProfile),
        metadataProfile: reference(
          (artist?.lidarr as { metadataProfile?: unknown }).metadataProfile,
        ),
      };

      const planned = await tool(child, 4, "arr_library_change", {
        intent: "add_media",
        mode: "plan",
        application: "lidarr",
        lookup: reference(album),
        ...configuration,
        monitor: "all",
        searchOnAdd: false,
      });
      expect(planned.status).toBe("ok");
      expect(planned.mutation?.requestedEffects.map((effect) => effect.summary)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("add its artist"),
          expect.stringContaining("remove any import-list exclusion"),
        ]),
      );
      expect(lidarr.writes).toEqual([]);

      const applied = await tool(child, 5, "arr_library_change", {
        mode: "apply",
        plan: planned.mutation?.plan,
      });
      expect(applied.status).toBe("ok");
      expect(applied.mutation?.receipt?.state).toBe("succeeded");
      expect(lidarr.writes.map((write) => `${write.method} ${write.route}`)).toEqual([
        "POST album",
      ]);

      // The artist that add created still carries its add options, so editing
      // it is refused and nothing is written.
      const created = lidarr.artistByMusicBrainzId("00000000-0000-4000-8000-000000000006");
      expect(created?.addOptions).toBeDefined();
      const refreshed = await tool(child, 6, "arr_library_query", {
        view: "artists",
        pageSize: 100,
        applications: ["lidarr"],
      });
      const pending = items(refreshed).find((item) => item.id === String(created?.id));
      const refused = await tool(child, 7, "arr_library_change", {
        intent: "set_monitoring",
        mode: "apply",
        items: [reference(pending)],
        monitored: false,
      });
      expect(refused.status).toBe("error");
      expect(lidarr.writes).toHaveLength(1);

      await child.terminateGracefully();
      assertCleanProtocolStdout(child.stdout);
      expect(child.stderr).toBe("");
    } finally {
      await child.forceCleanup().catch(() => undefined);
    }
  });
});
