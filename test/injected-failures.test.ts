import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { type LidarrFailure, startLidarrInstance } from "./support/lidarr-instance.js";
import { createMediaInstances } from "./support/media.js";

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

/** Fails the quality profiles with each status in turn, reading them after each when asked to. */
async function media(statuses: readonly number[], read: boolean): Promise<number[]> {
  const instances = await createMediaInstances();
  const answered = [];
  for (const status of statuses) {
    instances.failRoute("radarr", "qualityprofile", status, "GET");
    if (!read) continue;
    const response = await instances.fetch(
      "http://radarr.example.invalid/api/v3/qualityprofile",
      {},
    );
    answered.push(response.status);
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
      "nothing asks a media instance for it, or for the one replacing it",
      () => media([503, 500], false),
      [
        "Injected failure was served 0 of 1 times: GET radarr qualityprofile 500",
        "Injected failure was served 0 of 1 times: GET radarr qualityprofile 503",
      ],
    ],
  ];
  const reported: string[][] = [];

  // `it.fails` accepts any error, so the errors themselves are compared here.
  afterAll(() => {
    expect(reported).toEqual(cases.map(([, , messages]) => messages));
  });

  it.fails.each(cases)("fails the test when %s", async (_, act) => {
    // Registered first, so it runs after the check it reads the errors of.
    onTestFinished(({ task }) => {
      reported.push((task.result?.errors ?? []).map((error) => error.message));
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

  it("passes when a media one, and the one replacing it, were each served", async () => {
    expect(await media([503, 500], true)).toEqual([503, 500]);
  });
});
