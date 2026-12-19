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
    readonly items?: ReadonlyArray<{ readonly warnings: readonly string[] }>;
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
  it("plans and applies an artist deletion, and refuses a monitoring change while an artist is pending", async () => {
    const lidarr = await startLidarrInstance();
    started.push(lidarr);
    const child = spawnBuiltServer(lidarrInstanceEnvironment(lidarr), 15_000);

    try {
      await child.initializeSession(1, LATEST_PROTOCOL_VERSION);
      const artists = await tool(child, 2, "arr_library_query", {
        view: "artists",
        applications: ["lidarr"],
      });
      const deleted = items(artists).find((item) => item.id === "17");
      const pending = items(artists).find((item) => item.id === "1");

      const planned = await tool(child, 3, "arr_library_change", {
        intent: "delete_media",
        mode: "plan",
        items: [reference(deleted)],
        deleteFiles: true,
        addImportListExclusion: false,
      });
      expect(planned.status).toBe("ok");
      expect(planned.mutation?.requestedEffects.map((effect) => effect.summary)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("this server cannot confirm that they are deleted"),
        ]),
      );
      expect(lidarr.writes).toEqual([]);

      const applied = await tool(child, 4, "arr_library_change", {
        mode: "apply",
        plan: planned.mutation?.plan,
      });
      expect(applied.status).toBe("ok");
      expect(applied.mutation?.receipt?.state).toBe("succeeded");
      expect(applied.applications[0]?.items?.[0]?.warnings).toEqual([
        "the record was removed; deletion of its files was requested and is unconfirmed",
        "the application skips deleting this artist's files when its folder is, or contains, another artist's folder",
      ]);
      expect(lidarr.writes.map((write) => `${write.method} ${write.route}`)).toEqual([
        "DELETE artist/17",
      ]);

      // An artist whose add options are still pending: an unobserved state.
      lidarr.rearm(1);
      const refused = await tool(child, 5, "arr_library_change", {
        intent: "set_monitoring",
        mode: "apply",
        items: [reference(pending)],
        monitored: false,
      });
      expect(refused.status).toBe("error");
      expect(refused.applications[0]?.error?.code).toBe("conflict");
      expect(lidarr.writes).toHaveLength(1);

      await child.terminateGracefully();
      assertCleanProtocolStdout(child.stdout);
      expect(child.stderr).toBe("");
    } finally {
      await child.forceCleanup().catch(() => undefined);
    }
  });

  it("plans and applies an album monitoring change, and refuses one while the artist is pending", async () => {
    const lidarr = await startLidarrInstance();
    started.push(lidarr);
    const child = spawnBuiltServer(lidarrInstanceEnvironment(lidarr), 15_000);

    try {
      await child.initializeSession(1, LATEST_PROTOCOL_VERSION);
      const artists = await tool(child, 2, "arr_library_query", {
        view: "artists",
        applications: ["lidarr"],
      });
      const artist = items(artists).find((item) => item.id === "17");
      const albums = await tool(child, 3, "arr_library_query", {
        view: "albums",
        artist: reference(artist),
        applications: ["lidarr"],
      });
      const album = items(albums).find((item) => item.id === "63");

      const planned = await tool(child, 4, "arr_library_change", {
        intent: "set_monitoring",
        mode: "plan",
        items: [reference(album)],
        monitored: false,
      });
      expect(planned.status).toBe("ok");
      expect(planned.mutation?.requestedEffects.map((effect) => effect.summary)).toEqual([
        "stop monitoring 1 record(s)",
      ]);
      expect(lidarr.writes).toEqual([]);

      const applied = await tool(child, 5, "arr_library_change", {
        mode: "apply",
        plan: planned.mutation?.plan,
      });
      expect(applied.status).toBe("ok");
      expect(applied.mutation?.receipt?.state).toBe("succeeded");
      expect(lidarr.writes.map((write) => `${write.method} ${write.route}`)).toEqual([
        "PUT album/monitor",
      ]);

      // An artist whose add options are still pending: an unobserved state.
      lidarr.rearm(17);
      const refused = await tool(child, 6, "arr_library_change", {
        intent: "set_monitoring",
        mode: "apply",
        items: [reference(album)],
        monitored: true,
      });
      expect(refused.status).toBe("error");
      expect(refused.applications[0]?.error?.code).toBe("conflict");
      expect(lidarr.writes).toHaveLength(1);

      await child.terminateGracefully();
      assertCleanProtocolStdout(child.stdout);
      expect(child.stderr).toBe("");
    } finally {
      await child.forceCleanup().catch(() => undefined);
    }
  });
});
