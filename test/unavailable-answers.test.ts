import { describe, expect, it } from "vitest";
import type { MediaToolName } from "../src/tools/names.js";
import { type Args, library, upstream } from "./support/held-writes.js";
import { jsonResponse } from "./support/library.js";
import { callMediaTool, createMediaContext, createMediaInstances } from "./support/media.js";
import { createActivityInstances } from "./support/media-activity.js";
import { onlyOutcome } from "./support/mutation-matrix/activity-cases.js";

/**
 * What a caller is told where 502, 503 or 504 answered a request. A read can be
 * repeated once the application is back; whether a write took effect is unknown.
 */

const statuses = [502, 503, 504] as const;

interface MediaAnswer {
  readonly errors: readonly unknown[];
}

const unavailable = (plural: string) => ({
  code: "unavailable_application",
  message: `the source of ${plural} is unavailable`,
  recoverable: true,
  remediation: `Retry later; if it persists, ask this server's operator to check the source of ${plural}.`,
});
const unusable = (plural: string) => ({
  code: "unexpected_response",
  message: `the source of ${plural} answered in a way this server cannot use`,
  recoverable: false,
});

describe("a read answered as unavailable", () => {
  it.each(
    statuses.flatMap((status) => [["series", status] as const, ["system/status", status] as const]),
  )("can be repeated by an arr tool once it clears (%s, %d)", async (failing, status) => {
    const given = await upstream();
    const args = { view: "series", applications: ["sonarr"] };
    given.wire.answer = (route) =>
      route === failing ? Promise.resolve(jsonResponse({ message: "example" }, status)) : undefined;

    const failed = onlyOutcome(await given.run("arr_library_query", args));

    expect(failed.error).toEqual({
      code: "unavailable_application",
      message: `sonarr: the request to ${failing} was answered as unavailable (status ${status})`,
      application: "sonarr",
      recoverable: true,
      remediation:
        "Wait before retrying. If it keeps failing, the application's operator has to check it.",
    });

    given.wire.answer = undefined;
    expect(await library(given, { view: "series" })).not.toEqual([]);
  });

  it.each(
    statuses.flatMap((status) => [["movie", status] as const, ["system/status", status] as const]),
  )("can be repeated by a media tool once it clears (%s, %d)", async (failing, status) => {
    const instances = await createActivityInstances();
    let served = 0;
    let down = true;
    instances.intercept(({ application, route }) => {
      if (!down || application !== "radarr" || route !== failing) return undefined;
      served += 1;
      return jsonResponse({ message: "example" }, status);
    });
    const read = () =>
      callMediaTool("media_status", createMediaContext(instances), { kind: "movie", id: 200_001 });

    expect((await read()).content.errors).toEqual([unavailable("movies")]);
    expect(served).toBe(1);

    down = false;
    expect((await read()).content).toMatchObject({ in_library: true, errors: [] });
  });

  it.each(statuses)(
    "can be repeated by an arr title lookup once it clears (%d)",
    async (status) => {
      const given = await upstream();
      const args = { view: "lookup", term: "Example Lighthouse", applications: ["sonarr"] };
      let served = 0;
      given.wire.answer = (route) => {
        if (route !== "series/lookup") return undefined;
        served += 1;
        return Promise.resolve(jsonResponse({ message: "example" }, status));
      };

      const failed = onlyOutcome(await given.run("arr_library_query", args));

      expect(served).toBe(1);
      expect(failed.error).toEqual({
        code: "unavailable_application",
        message: `sonarr: the request to series/lookup was answered as unavailable (status ${status})`,
        application: "sonarr",
        recoverable: true,
        remediation:
          "Wait before retrying. If it keeps failing, the application's operator has to check it.",
      });

      given.wire.answer = undefined;
      expect(await library(given, args)).not.toEqual([]);
    },
  );

  it.each([
    {
      application: "sonarr",
      route: "series/lookup",
      service: "SkyHook",
      heldTerm: "tvdb:100001",
      advice:
        ", or look the title up by its TVDB id (tvdb:<id>), which Sonarr answers from its own library for a title it holds.",
    },
    { application: "radarr", route: "movie/lookup", service: "RadarrAPI", advice: "." },
  ] as const)(
    "names what $application still answers while its metadata service is failing",
    async ({ application, route, service, advice, ...answers }) => {
      const given = await upstream(application);
      const heldTerm = "heldTerm" in answers ? answers.heldTerm : undefined;
      const args = { view: "lookup", term: "Example Lighthouse", applications: [application] };
      const failed: (string | null)[] = [];
      given.wire.answer = (asked, _method, url) => {
        const term = url.searchParams.get("term");
        if (asked !== route || term === heldTerm) return undefined;
        failed.push(term);
        const message = `Search for '${term}' failed. Unable to communicate with ${service}. example`;
        return Promise.resolve(jsonResponse({ message, description: "example" }, 503));
      };

      const lookup = onlyOutcome(await given.run("arr_library_query", args));

      expect(failed).toEqual(["Example Lighthouse"]);
      expect(lookup.error).toEqual({
        code: "metadata_unavailable",
        message: `${application}: the request to ${route} failed because the instance's metadata service is unavailable (status 503)`,
        application,
        recoverable: true,
        remediation: `The application's metadata source is failing; retry later${advice}`,
      });

      if (heldTerm !== undefined) {
        const held = await library(given, { view: "lookup", term: heldTerm });
        expect(held).toMatchObject([{ title: "Example Series", existing: { kind: "series" } }]);
      }
      expect(failed).toHaveLength(1);

      given.wire.answer = undefined;
      expect(await library(given, args)).not.toEqual([]);
    },
  );

  it.each(statuses)("can be repeated by media_find once it clears (%d)", async (status) => {
    const instances = await createMediaInstances();
    let served = 0;
    let down = true;
    const fetch: typeof instances.fetch = async (input, init) => {
      if (!down || !new URL(input).pathname.endsWith("/series/lookup")) {
        return instances.fetch(input, init);
      }
      served += 1;
      return jsonResponse({ message: "example" }, status);
    };
    const find = () =>
      callMediaTool<MediaAnswer & { readonly titles: readonly unknown[] }>(
        "media_find",
        createMediaContext({ fetch }),
        { kind: "series", text: "Example Lighthouse" },
      );

    const failed = await find();

    expect(served).toBe(1);
    expect(failed.result.isError).toBe(true);
    expect(failed.content).toMatchObject({ titles: [], errors: [unavailable("TV series")] });
    expect(failed.content.errors).toHaveLength(1);

    down = false;
    const found = await find();
    expect(found.result.isError).toBe(false);
    expect(found.content.errors).toEqual([]);
    expect(found.content.titles).not.toEqual([]);
  });

  it.each([500, 501])("is told from an answer of %d", async (status) => {
    const given = await upstream();
    given.wire.answer = (route) =>
      route === "series" ? Promise.resolve(jsonResponse({}, status)) : undefined;

    const failed = onlyOutcome(
      await given.run("arr_library_query", { view: "series", applications: ["sonarr"] }),
    );

    expect(failed.error).toMatchObject({ code: "unexpected_response", recoverable: false });
  });
});

describe("a media write answered as unavailable", () => {
  it.each(statuses)("leaves an add to the operator (%d)", async (status) => {
    const instances = await createMediaInstances();
    instances.failRoute("radarr", "movie", status, "POST");
    const defaults = {
      movie: { qualityProfile: "Example Bluray" },
      series: {},
      artist: {},
      album: {},
    };

    const { content } = await callMediaTool<MediaAnswer>(
      "media_add",
      createMediaContext(instances, defaults),
      { kind: "movie", id: 200_004 },
    );

    expect(content.errors).toEqual([
      {
        ...unusable("movies"),
        remediation:
          "What this add did is unknown. Do not repeat it: ask this server's operator to check what it did.",
      },
    ]);
    expect(instances.writes()).toHaveLength(1);
  });

  const removal =
    "What this removal did is unknown. Do not repeat it: ask this server's operator to check what it did.";
  const search =
    "The search may have started, so do not search again. Ask this server's operator to check what became of it.";
  const fix =
    "The outcome of a fix is unknown. Do not call media_fix for this title again until this server's operator has checked what became of it.";
  const writes: readonly (readonly [MediaToolName, string, Args, string])[] = [
    ["media_remove", "DELETE series/12", {}, removal],
    ["media_search_again", "POST command", { season: 2, episode: 1 }, search],
    ["media_fix", "DELETE queue/502", {}, fix],
    ["media_fix", "POST command", {}, fix],
  ];

  it.each(writes.flatMap((write) => statuses.map((status) => [...write, status] as const)))(
    "leaves %s to the operator (%s, %o, %s, %d)",
    async (tool, sent, args, remediation, status) => {
      const instances = await createActivityInstances();
      const sonarr = instances.state("sonarr");
      const blocked = sonarr.queue.find(({ id }) => id === 502);
      sonarr.queue =
        sent === "DELETE queue/502"
          ? [{ ...blocked, status: "failed", trackedDownloadState: "failed" }]
          : [{ ...blocked }];
      sonarr.manualimport = [
        {
          ...sonarr.manualimport[0],
          path: "/media/example/downloads/complete/example-series/Example Series - S02E01.mkv",
          relativePath: "Example Series - S02E01.mkv",
          seasonNumber: 2,
          episodes: [{ id: 1003, seasonNumber: 2, episodeNumber: 1 }],
          rejections: [],
        },
      ];
      const route = ({ method, route }: { method: string; route: string }) => `${method} ${route}`;
      instances.intercept((request) =>
        route(request) === sent ? jsonResponse({ message: "example" }, status) : undefined,
      );

      const { content } = await callMediaTool<MediaAnswer>(tool, createMediaContext(instances), {
        kind: "series",
        id: 100_001,
        ...args,
      });

      expect(content.errors).toEqual([{ ...unusable("TV series"), remediation }]);
      expect(instances.mutations().map(route)).toEqual([sent]);
    },
  );
});
