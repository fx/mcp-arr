import { afterAll, describe, expect, it, onTestFailed, onTestFinished } from "vitest";
import {
  type LidarrFailure,
  type LidarrInstance,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import {
  callMediaTool,
  createMediaContext,
  createMediaInstances,
  type MediaInstances,
} from "./support/media.js";

const refusal = { method: "GET", route: "artist", status: 503, body: {} } as const;

/** Installs the failures, then reads the artists the given number of times. */
async function lidarr(failures: readonly LidarrFailure[], reads: number): Promise<number[]> {
  const instance = await startLidarrInstance();
  onTestFinished(() => instance.close());
  for (const failure of failures) instance.fail(failure);
  const statuses = [];
  for (let read = 0; read < reads; read += 1) {
    const response = await fetch(`${instance.url}/api/v1/artist`, {
      headers: { "X-Api-Key": instance.apiKey },
    });
    statuses.push(response.status);
  }
  return statuses;
}

/** Installs the refusal, and abandons a read of the artists while its request hook waits. */
async function abandoned(): Promise<void> {
  const instance = await startLidarrInstance();
  onTestFinished(() => instance.close());
  instance.fail(refusal);
  const headers = { "X-Api-Key": instance.apiKey };
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    instance.onRequest(({ route }) => {
      if (route !== "artist") return undefined;
      resolve();
      return released;
    });
  });
  const client = new AbortController();
  const read = fetch(`${instance.url}/api/v1/artist`, { headers, signal: client.signal });
  await waiting;
  client.abort();
  await expect(read).rejects.toThrow("aborted");
  // Another request gives the instance time to see the client leave, and then to go on.
  const readAlbums = async () =>
    (await fetch(`${instance.url}/api/v1/album`, { headers })).arrayBuffer();
  await readAlbums();
  release();
  await readAlbums();
}

/** Reads the refused artists in cleanup registered before the instance is created. */
async function servedLate(): Promise<void> {
  let instance: LidarrInstance | undefined;
  onTestFinished(() => instance?.close());
  onTestFinished(async () => {
    const response = await fetch(`${instance?.url}/api/v1/artist`, {
      headers: { "X-Api-Key": instance?.apiKey ?? "" },
    });
    expect(response.status).toBe(503);
  });
  instance = await startLidarrInstance();
  instance.fail({ ...refusal, neverServed: true });
}

/** Installs the refusal in cleanup registered before the instance is created. */
async function installedLate(): Promise<void> {
  let install = () => {};
  onTestFinished(() => install());
  const instance = await startLidarrInstance();
  onTestFinished(() => instance.close());
  install = () => instance.fail(refusal);
}

const readProfiles = (instances: MediaInstances) =>
  instances.fetch("http://radarr.example.invalid/api/v3/qualityprofile", {});

/** Fails the quality profiles, and reads them in cleanup registered before the instances. */
async function mediaServedLate(neverServed: boolean): Promise<void> {
  let read = async () => {};
  onTestFinished(() => read());
  const instances = await createMediaInstances();
  instances.failRoute("radarr", "qualityprofile", 503, "GET", { neverServed });
  read = async () => {
    expect((await readProfiles(instances)).status).toBe(503);
  };
  if (!neverServed) await read();
}

/** Fails the queue, and calls a tool that reads it in cleanup registered before the instances. */
async function toolServedLate(): Promise<void> {
  let call = async () => {};
  onTestFinished(() => call());
  const instances = await createMediaInstances();
  instances.failRoute("radarr", "queue", 503, "GET", { neverServed: true });
  call = async () => {
    // The result is left unread: a tool reports a failed read there, and does not throw.
    await callMediaTool("media_status", createMediaContext(instances), {});
  };
}

/** Fails the quality profiles with each status in turn, reading them after each when asked to. */
async function media(
  statuses: readonly number[],
  read: boolean,
  options?: { readonly neverServed?: boolean },
): Promise<number[]> {
  const instances = await createMediaInstances();
  const answered = [];
  for (const status of statuses) {
    instances.failRoute("radarr", "qualityprofile", status, "GET", options);
    if (!read) continue;
    answered.push((await readProfiles(instances)).status);
  }
  return answered;
}

describe("an injected failure that did not do what its test needs", () => {
  const cases: readonly [string, () => Promise<unknown>, readonly string[]][] = [
    [
      "nothing asks for it",
      () => lidarr([refusal], 0),
      ["Injected failure was served 0 of 1 times: GET artist 503"],
    ],
    [
      "one installed earlier answers instead",
      () => lidarr([refusal, { ...refusal, status: 500 }], 1),
      ["Injected failure was served 0 of 1 times: GET artist 500"],
    ],
    [
      "fewer requests ask than it was installed for",
      () => lidarr([{ ...refusal, times: 2 }], 1),
      ["Injected failure was served 1 of 2 times: GET artist 503"],
    ],
    [
      "it is marked neverServed and served",
      () => lidarr([{ ...refusal, neverServed: true }], 1),
      ["Injected failure marked neverServed was served: GET artist 503"],
    ],
    [
      "its client leaves before it is served",
      abandoned,
      ["Injected failure was served 0 of 1 times: GET artist 503"],
    ],
    [
      "it is marked neverServed and earlier-registered cleanup is served it",
      servedLate,
      ["Injected failure marked neverServed was served: GET artist 503"],
    ],
    [
      "it is marked neverServed and a media instance serves it to earlier-registered cleanup",
      () => mediaServedLate(true),
      ["Injected failure marked neverServed was served: GET radarr qualityprofile 503"],
    ],
    [
      "it is marked neverServed and a tool called in earlier-registered cleanup is served it",
      toolServedLate,
      ["Injected failure marked neverServed was served: GET radarr queue 503"],
    ],
    [
      "two stand-ins each serve one marked neverServed to earlier-registered cleanup",
      async () => {
        await servedLate();
        await mediaServedLate(true);
      },
      [
        "Injected failure marked neverServed was served: GET artist 503",
        "Injected failure marked neverServed was served: GET radarr qualityprofile 503",
      ],
    ],
    [
      "earlier-registered cleanup installs it and nothing asks for it",
      installedLate,
      ["Injected failure was served 0 of 1 times: GET artist 503"],
    ],
    [
      "it is marked neverServed and a media instance serves it",
      () => media([503], true, { neverServed: true }),
      ["Injected failure marked neverServed was served: GET radarr qualityprofile 503"],
    ],
    [
      "nothing asks a media instance for it, or for the one replacing it",
      () => media([503, 500], false),
      [
        "Injected failure was served 0 of 1 times: GET radarr qualityprofile 503\n" +
          "Injected failure was served 0 of 1 times: GET radarr qualityprofile 500",
      ],
    ],
  ];
  const reported: { messages: readonly string[]; expected: readonly string[] }[] = [];

  // `it.fails` accepts any error, so the errors themselves are compared here.
  afterAll(() => {
    expect(reported.map(({ messages }) => messages)).toEqual(
      reported.map(({ expected }) => expected),
    );
  });

  it.fails.each(cases)("fails the test when %s", async (_, act, expected) => {
    // Runs after the check, which follows every `onTestFinished` callback.
    onTestFailed(({ task }) => {
      const messages = (task.result?.errors ?? []).map((error) => error.message);
      reported.push({ messages, expected });
    });
    await act();
  });
});

describe("an injected failure that did what its test needs", () => {
  it("passes when a Lidarr one was served as often as it was installed for", async () => {
    expect(await lidarr([{ ...refusal, times: 2 }], 3)).toEqual([503, 503, 200]);
    expect(await lidarr([{ ...refusal, route: /^artist$/u }], 2)).toEqual([503, 503]);
  });

  it("passes when it is marked neverServed and nothing asks", async () => {
    expect(await lidarr([{ ...refusal, route: "album", neverServed: true }], 1)).toEqual([200]);
  });

  it("passes when a media one is marked neverServed and nothing asks", async () => {
    expect(await media([503], false, { neverServed: true })).toEqual([]);
  });

  it("passes when its client gives up before a delayed one arrives", async () => {
    const instance = await startLidarrInstance();
    onTestFinished(() => instance.close());
    instance.fail({ ...refusal, delayMs: 200 });
    const client = new AbortController();
    // The timer runs once the request has met the failure, while its answer is held back.
    instance.onRequest(() => void setTimeout(() => client.abort()));
    const read = fetch(`${instance.url}/api/v1/artist`, {
      headers: { "X-Api-Key": instance.apiKey },
      signal: client.signal,
    });
    await expect(read).rejects.toThrow("aborted");
  });

  it("passes when one already served is served again in cleanup", async () => {
    await mediaServedLate(false);
  });

  it("passes when a media one, and the one replacing it, were each served", async () => {
    expect(await media([503, 500], true)).toEqual([503, 500]);
  });
});
