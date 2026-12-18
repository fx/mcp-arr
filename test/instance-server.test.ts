import { afterEach, describe, expect, it } from "vitest";
import { type ApplicationId, describeApplication } from "../src/applications.js";
import { type FixtureInstance, startFixtureInstance } from "./support/instance-server.js";

/**
 * The guards the fixture instance keeps on its own writes.
 *
 * A test double that stops checking is worse than no double. A grab that lost
 * its cache identity would be answered with the same `404` an expired cache
 * produces, and a command the instance refused would still appear in the record
 * of what it started — so the suite would stay green while the write path was
 * broken, and the failure it eventually surfaced would name the wrong cause.
 * These tests hold the double to both: refuse a write that carries no identity,
 * and record only the writes it actually performed.
 */

const started: FixtureInstance[] = [];

async function instance(application: ApplicationId): Promise<FixtureInstance> {
  const running = await startFixtureInstance(application);
  started.push(running);
  return running;
}

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

/** Calls one of the instance's routes, as a client would. */
async function call(
  running: FixtureInstance,
  method: string,
  route: string,
  body?: unknown,
): Promise<number> {
  const { apiBasePath } = describeApplication(running.application);
  const response = await fetch(`${running.url}${apiBasePath}/${route}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Api-Key": running.apiKey },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  await response.text();
  return response.status;
}

/** Reads one of the instance's routes, as a client would, for what it answered. */
async function read(running: FixtureInstance, route: string): Promise<unknown> {
  const { apiBasePath } = describeApplication(running.application);
  const response = await fetch(`${running.url}${apiBasePath}/${route}`, {
    headers: { "X-Api-Key": running.apiKey },
  });
  return response.json() as Promise<unknown>;
}

/** Posts a body to one of the instance's write routes, as a client would. */
async function post(
  running: FixtureInstance,
  route: string,
  body: unknown,
): Promise<{ status: number }> {
  return { status: await call(running, "POST", route, body) };
}

/** The route each application resolves a grab on. */
const grabRoutes: Readonly<Record<ApplicationId, string>> = {
  sonarr: "release",
  radarr: "release",
  lidarr: "release",
  prowlarr: "search",
};

describe("the fixture instance's grab route", () => {
  for (const application of ["sonarr", "radarr", "prowlarr"] as const) {
    const route = grabRoutes[application];

    it(`refuses a ${application} grab that carries no release GUID`, async () => {
      const running = await instance(application);

      expect((await post(running, route, { indexerId: 1 })).status).toBe(400);
      expect((await post(running, route, { guid: 42 })).status).toBe(400);
      expect((await post(running, route, { guid: "" })).status).toBe(400);

      // A refused grab is not a grab the instance resolved, so a test asserting
      // on what it did cannot mistake one for the other. That the request
      // reached the wire at all is a separate question, and `requests` still
      // answers it.
      expect(running.grabs).toEqual([]);
      expect(running.requests).toEqual([route, route, route]);
    });

    it(`still answers a ${application} grab for an uncached release with 404`, async () => {
      const running = await instance(application);

      // The cache miss a genuinely stale reference produces stays distinct
      // from the malformed-body refusal above.
      expect((await post(running, route, { guid: "never-recorded" })).status).toBe(404);
      expect(running.grabs.map((entry) => entry.guid)).toEqual(["never-recorded"]);
    });
  }
});

describe("the fixture instance's command route", () => {
  for (const application of ["sonarr", "radarr"] as const) {
    it(`records no ${application} command it refused to start`, async () => {
      const running = await instance(application);

      expect((await post(running, "command", { seriesId: 12 })).status).toBe(400);
      expect((await post(running, "command", { name: 42 })).status).toBe(400);

      // The whole point of the record: a test that asserts on what was started
      // must fail when nothing was.
      expect(running.commands).toEqual([]);
      expect(running.requests).toEqual(["command", "command"]);
    });

    it(`records a started ${application} command with the body it arrived in`, async () => {
      const running = await instance(application);
      const body = { name: "RefreshMonitoredDownloads" };

      expect((await post(running, "command", body)).status).toBe(201);
      expect(running.commands).toEqual([{ name: body.name, body }]);
    });
  }

  it("answers a Prowlarr command the way Prowlarr's own endpoint does", async () => {
    const running = await instance("prowlarr");

    // Prowlarr does expose a command endpoint — `arr_activity_query`'s commands
    // view reads it — so the double answers one on the same terms as the media
    // applications rather than pretending the route is absent. What keeps an
    // automatic search off Prowlarr is the operation table, which registers
    // every `arr_search_start` target on the media applications alone; a
    // missing route here would be a guard in the wrong place, and a false
    // account of the instance besides.
    expect((await post(running, "command", { name: 42 })).status).toBe(400);
    expect(running.commands).toEqual([]);

    const body = { name: "ApplicationIndexerSync" };
    expect((await post(running, "command", body)).status).toBe(201);
    expect(running.commands).toEqual([{ name: body.name, body }]);
  });
});

describe("the fixture instance's route and method surface", () => {
  it("refuses a write on a route the application does not resolve one on", async () => {
    const sonarr = await instance("sonarr");
    const prowlarr = await instance("prowlarr");

    // Each application writes on its own grab route and nowhere else, so a
    // write aimed at another application's route is the 404 it would really be.
    expect((await post(sonarr, "search", { guid: "example" })).status).toBe(404);
    expect((await post(prowlarr, "release", { guid: "example" })).status).toBe(404);
    // A write aimed at one of its own read routes is the other answer: the path
    // is there and the verb is not.
    expect((await post(sonarr, "wanted/missing", { guid: "example" })).status).toBe(405);
    expect(sonarr.grabs).toEqual([]);
    expect(prowlarr.grabs).toEqual([]);
  });

  it("refuses a read for a route another application answers", async () => {
    const sonarr = await instance("sonarr");
    const radarr = await instance("radarr");

    expect(await call(sonarr, "GET", "movie")).toBe(404);
    expect(await call(radarr, "GET", "series")).toBe(404);
    expect(await call(radarr, "GET", "series/12")).toBe(404);
    // Its own routes still answer, so the refusals above are about the route
    // and not about the server having stopped serving.
    expect(await call(sonarr, "GET", "series")).toBe(200);
    expect(await call(sonarr, "GET", "series/12")).toBe(200);
  });

  it("refuses a method the route does not expose without answering the read", async () => {
    const sonarr = await instance("sonarr");

    // 405 where the route exists and 404 where it does not, so a client that
    // reached for the wrong verb cannot be mistaken for one that got it right.
    // A collection is read-only even where its individual records are not.
    expect(await call(sonarr, "PUT", "series", { id: 12 })).toBe(405);
    expect(await call(sonarr, "DELETE", "qualityprofile")).toBe(405);
    expect(await call(sonarr, "PUT", "movie", { id: 8 })).toBe(404);
    // Every method asks the same question, so a POST at a route that exists for
    // reading is refused by verb rather than denied as an absent path.
    expect(await call(sonarr, "POST", "episodefile", { id: 2001 })).toBe(405);
    expect(await call(sonarr, "POST", "blocklist/7001", {})).toBe(405);
    expect(await call(sonarr, "POST", "nothing/here", {})).toBe(404);
    // A record of a collection this application does not model is not a path it
    // recognizes at all, whatever the verb.
    expect(await call(sonarr, "PUT", "moviefile/501", { id: 501 })).toBe(404);
    expect(await call(sonarr, "GET", "moviefile/501")).toBe(404);
  });

  it("keeps a library write, so the read after it sees what was written", async () => {
    const sonarr = await instance("sonarr");

    // A replacement that does not name the record it replaces is refused, and
    // recorded nowhere: these APIs replace a whole resource, and a payload with
    // no identity is not one.
    expect(await call(sonarr, "PUT", "series/12", { monitored: false })).toBe(400);
    expect(sonarr.writes).toEqual([]);

    expect(await call(sonarr, "PUT", "series/12", { id: 12, monitored: false })).toBe(200);
    expect(sonarr.writes).toEqual([
      expect.objectContaining({
        method: "PUT",
        route: "series",
        body: { id: 12, monitored: false },
      }),
    ]);
    // Read back, because recording a write and performing one are different
    // things: a double that logged the request and kept the original record
    // would satisfy every assertion above and none of this one.
    expect(await read(sonarr, "series/12")).toEqual({ id: 12, monitored: false });

    // Removing it takes it out of both the record read and the collection, and
    // a second removal is the 404 a real instance gives — which is what makes a
    // repeated deletion distinguishable from a first.
    expect(await call(sonarr, "DELETE", "series/12")).toBe(200);
    expect(await call(sonarr, "GET", "series/12")).toBe(404);
    expect(await call(sonarr, "DELETE", "series/12")).toBe(404);
    expect(sonarr.writes.filter((write) => write.method === "DELETE")).toHaveLength(1);
  });

  it("refuses a create that carries no metadata identifier", async () => {
    const radarr = await instance("radarr");

    // The metadata identifier is the one field this route exists to carry, so a
    // create without it is a client defect rather than a record to invent.
    expect(await call(radarr, "POST", "movie", { title: "Example" })).toBe(400);
    expect(radarr.writes).toEqual([]);

    expect(await call(radarr, "POST", "movie", { tmdbId: 200004, title: "Example" })).toBe(201);
    expect(radarr.writes).toEqual([expect.objectContaining({ method: "POST", route: "movie" })]);

    // The created record joins the collection under an identifier of its own,
    // so a create that recorded the request and stored nothing would fail here.
    const movies = (await read(radarr, "movie")) as Array<Record<string, unknown>>;
    const created = movies.find((movie) => movie.title === "Example");
    expect(created).toMatchObject({ tmdbId: 200004 });
    expect(movies.filter((movie) => movie.id === created?.id)).toHaveLength(1);
    expect(await read(radarr, `movie/${String(created?.id)}`)).toMatchObject({ tmdbId: 200004 });
  });

  it("refuses an unknown path and a wrong API key before anything else", async () => {
    const sonarr = await instance("sonarr");
    const { apiBasePath } = describeApplication("sonarr");

    expect(await call(sonarr, "GET", "nothing/here")).toBe(404);
    const unauthorized = await fetch(`${sonarr.url}${apiBasePath}/series`, {
      headers: { "X-Api-Key": "wrong-key" },
    });
    await unauthorized.text();
    expect(unauthorized.status).toBe(401);
  });
});
