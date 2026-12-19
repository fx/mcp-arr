import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fixturePathFor, loadFixture } from "./fixtures.js";
import { fixtureRoot } from "./tool-context.js";

/**
 * A loopback stand-in for one Lidarr 3.1.6.5079 instance that holds a library
 * and changes it.
 *
 * The shared fixture instance answers recorded routes and nothing else, which
 * is what a read needs. Lidarr's library writes are judged by what the library
 * holds afterwards — whether an album add created its artist, whether that
 * artist still carries the add options its first scan has not yet applied — so
 * this double keeps the artists, albums, and track files it was started with,
 * every one of them a recorded fixture record, and applies the writes it
 * accepts to them. It is still not Lidarr: it applies exactly the effects the
 * change documents name and nothing else, and it never runs the post-add
 * actions on its own. A test settles an artist, or re-arms it, by saying so.
 *
 * What it refuses matters as much as what it answers: a write it refused is
 * not recorded as done.
 *
 * Nothing it holds is reached over anything but 127.0.0.1, and nothing reaches
 * a live instance.
 */

type Json = Record<string, unknown>;

/** One request as it arrived, answered or refused. */
export interface LidarrRequest {
  readonly method: string;
  readonly route: string;
  readonly query: Readonly<Record<string, string | readonly string[]>>;
  readonly body?: unknown;
}

/** A failure a route answers with, for as long as it is installed. */
export interface LidarrFailure {
  readonly method: string;
  readonly route: string | RegExp;
  readonly status: number;
  readonly body: unknown;
  /** Answers this many requests with the failure, then lets the route answer again. */
  readonly times?: number;
  /** Holds the answer back this long first, so a client's own deadline can pass. */
  readonly delayMs?: number;
}

type RequestHook = (request: LidarrRequest) => unknown;

export interface LidarrInstance {
  readonly url: string;
  readonly apiKey: string;
  readonly requests: readonly LidarrRequest[];
  /** The writes this instance accepted, in order; a refused write is absent. */
  readonly writes: readonly LidarrRequest[];
  /** The library as it now stands. */
  artists(): readonly Json[];
  albums(): readonly Json[];
  trackFiles(): readonly Json[];
  /** Clears an artist's add options, as Lidarr does once its first scan has applied them. */
  settle(artistId: number): void;
  /** Puts add options back on an artist, as an add that has not yet been applied leaves them. */
  rearm(artistId: number, addOptions?: Json): void;
  /** The command records `command` and `command/{id}` answer with. */
  replaceCommands(commands: readonly Json[]): void;
  /** Patches one album, as a change made behind a caller's back. */
  patchAlbum(id: number, fields: Json): void;
  /** Replaces one configuration route's body, as a change made behind a caller's back. */
  replaceConfiguration(route: string, body: unknown): void;
  /**
   * Answers a read of a route this double holds nothing for — the queue, a
   * scan, a release's tracks — with what `answer` returns for its query: an
   * inline state a test stages, never a recorded one.
   */
  answerRead(route: string, answer: (query: URLSearchParams) => unknown): void;
  /** Answers a manual-import reprocess with what `answer` returns for the rows it was sent. */
  answerReprocess(answer: (sent: readonly Json[]) => unknown): void;
  /**
   * Makes `album/monitor` answer as usual but change only these albums of the
   * ones it names — none, for an empty list — or every one again, for
   * `undefined`.
   */
  monitorOnly(ids: readonly number[] | undefined): void;
  fail(failure: LidarrFailure): void;
  /** Applies every write and then drops the connection, as a lost answer would. */
  loseWriteAnswers(lose: boolean): void;
  /** Holds every write back this long before applying it, so two calls can overlap. */
  delayWrites(ms: number): void;
  /**
   * Runs `hook` on each request as it arrives, before it is answered, so a test
   * can change the library between two reads; `undefined` removes it. A read
   * whose hook returns a promise is answered once that promise settles.
   */
  onRequest(hook: RequestHook | undefined): void;
  close(): Promise<void>;
}

const apiPrefix = "/api/v1/";

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function recorded(route: string): Promise<unknown> {
  return structuredClone((await loadFixture(fixtureRoot, fixturePathFor("lidarr", route))).body);
}

async function recordedList(route: string): Promise<Json[]> {
  const body = await recorded(route);
  return Array.isArray(body) ? body.filter(isRecord) : [];
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? undefined : (JSON.parse(text) as unknown);
}

function queryOf(url: URL): Record<string, string | readonly string[]> {
  const query: Record<string, string | readonly string[]> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    query[key] = values.length === 1 ? (values[0] ?? "") : values;
  }
  return query;
}

export async function startLidarrInstance(): Promise<LidarrInstance> {
  const apiKey = "lidarr-loopback-key";
  const artists = await recordedList("artist");
  const albums = await recordedList("album");
  const trackFiles = await recordedList("trackfile");
  let commands = await recordedList("command");
  const configuration = new Map<string, unknown>(
    await Promise.all(
      ["system/status", "rootfolder", "qualityprofile", "metadataprofile", "tag"].map(
        async (route) => [route, await recorded(route)] as const,
      ),
    ),
  );

  const requests: LidarrRequest[] = [];
  const writes: LidarrRequest[] = [];
  const failures: { failure: LidarrFailure; remaining: number }[] = [];
  let monitoredOnly: readonly number[] | undefined;
  let loseAnswers = false;
  let writeDelay = 0;
  let requestHook: RequestHook | undefined;
  const staged = new Map<string, (query: URLSearchParams) => unknown>();
  let reprocess: ((sent: readonly Json[]) => unknown) | undefined;
  // Well clear of every identifier the recorded fixtures use, so a started
  // command is always distinguishable from one that was already there.
  let nextCommandId = 95_001;

  const artistById = (id: number) => artists.find((artist) => artist.id === id);
  const albumById = (id: number) => albums.find((album) => album.id === id);

  /** An album as Lidarr answers it: with its artist nested. */
  const albumResource = (album: Json): Json => ({
    ...album,
    artist: artistById(Number(album.artistId)),
  });

  const send = (response: ServerResponse, status: number, body?: unknown): void => {
    if (body === undefined) {
      response.writeHead(status);
      response.end();
      return;
    }
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  };

  /** Answers a write this instance has already applied, or loses the answer. */
  const settleWrite = (response: ServerResponse, status: number, body?: unknown): void => {
    if (loseAnswers) {
      response.socket?.destroy();
      return;
    }
    send(response, status, body);
  };

  const refuse = (response: ServerResponse, message: string): void =>
    send(response, 400, [{ propertyName: "", errorMessage: message }]);

  const handleWrite = (
    response: ServerResponse,
    method: string,
    route: string,
    url: URL,
    body: unknown,
  ): void => {
    const request = { method, route, query: queryOf(url), body };

    if (method === "PUT" && route === "album/monitor" && isRecord(body)) {
      const ids = Array.isArray(body.albumIds) ? body.albumIds : [];
      if (typeof body.monitored !== "boolean" || ids.length === 0) {
        refuse(response, "albumIds and monitored are required");
        return;
      }
      const changed = albums.filter(
        (album) =>
          ids.includes(album.id) &&
          (monitoredOnly === undefined || monitoredOnly.includes(Number(album.id))),
      );
      for (const album of changed) {
        album.monitored = body.monitored;
      }
      writes.push(request);
      settleWrite(response, 202, changed.map(albumResource));
      return;
    }

    const single = /^(artist|album|trackfile)\/(\d+)$/u.exec(route);
    const collection = single?.[1];
    const id = Number(single?.[2]);
    const records =
      collection === "artist" ? artists : collection === "album" ? albums : trackFiles;

    if (method === "PUT" && collection === "artist" && isRecord(body)) {
      const index = artists.findIndex((artist) => artist.id === id);
      if (index < 0) {
        send(response, 404, { message: "Artist not found" });
        return;
      }
      if (body.id !== id) {
        refuse(response, "A replacement must carry the identifier it replaces");
        return;
      }
      artists[index] = body;
      writes.push(request);
      settleWrite(response, 202, body);
      return;
    }

    if (method === "DELETE" && collection !== undefined) {
      const index = records.findIndex((record) => record.id === id);
      if (index < 0) {
        send(response, 404, { message: "not found" });
        return;
      }
      records.splice(index, 1);
      if (collection === "artist") {
        for (let at = albums.length - 1; at >= 0; at -= 1) {
          if (albums[at]?.artistId === id) {
            albums.splice(at, 1);
          }
        }
      }
      writes.push(request);
      settleWrite(response, 200);
      return;
    }

    if (method === "POST" && route === "manualimport" && reprocess !== undefined) {
      send(response, 202, reprocess(Array.isArray(body) ? body.filter(isRecord) : []));
      return;
    }

    if (method === "POST" && route === "command" && isRecord(body)) {
      if (typeof body.name !== "string" || body.name === "") {
        refuse(response, "unknown command");
        return;
      }
      const template = commands[0] ?? {};
      const started: Json = {
        ...template,
        id: nextCommandId,
        name: body.name,
        body,
        status: "queued",
        result: "unknown",
        queued: new Date().toISOString(),
      };
      nextCommandId += 1;
      commands = [started, ...commands];
      writes.push(request);
      settleWrite(response, 201, started);
      return;
    }

    send(response, 405, { message: "method not allowed" });
  };

  const handleRead = (response: ServerResponse, route: string, url: URL): void => {
    const query = url.searchParams;
    const configured = configuration.get(route);
    if (configured !== undefined) {
      send(response, 200, configured);
      return;
    }
    const answer = staged.get(route);
    if (answer !== undefined) {
      send(response, 200, answer(query));
      return;
    }
    switch (route) {
      case "artist":
        send(response, 200, artists);
        return;
      case "album": {
        const ids = query.getAll("albumIds").map(Number);
        const artistId = query.get("artistId");
        send(
          response,
          200,
          albums
            .filter((album) => ids.length === 0 || ids.includes(Number(album.id)))
            .filter((album) => artistId === null || String(album.artistId) === artistId)
            .map(albumResource),
        );
        return;
      }
      case "trackfile": {
        const artistId = query.get("artistId");
        const albumId = query.get("albumId");
        send(
          response,
          200,
          trackFiles.filter(
            (file) =>
              (artistId === null || String(file.artistId) === artistId) &&
              (albumId === null || String(file.albumId) === albumId),
          ),
        );
        return;
      }
      case "command":
        send(response, 200, commands);
        return;
    }
    const single = /^(artist|album|trackfile|command)\/(\d+)$/u.exec(route);
    if (single !== null) {
      const id = Number(single[2]);
      const record =
        single[1] === "artist"
          ? artistById(id)
          : single[1] === "album"
            ? albumById(id)
            : single[1] === "trackfile"
              ? trackFiles.find((file) => file.id === id)
              : commands.find((command) => command.id === id);
      if (record === undefined) {
        send(response, 404, { message: "not found" });
        return;
      }
      send(response, 200, single[1] === "album" ? albumResource(record) : record);
      return;
    }
    send(response, 404, { message: "not found" });
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://instance.invalid");
    if (!url.pathname.startsWith(apiPrefix)) {
      send(response, 404, { message: "unknown path" });
      return;
    }
    const route = url.pathname.slice(apiPrefix.length);
    const method = request.method ?? "GET";
    readBody(request).then(
      (body) => {
        const arrived = { method, route, query: queryOf(url), body };
        requests.push(arrived);
        const held = requestHook?.(arrived);
        if (request.headers["x-api-key"] !== apiKey) {
          send(response, 401, { message: "unauthorized" });
          return;
        }
        const installed = failures.find(
          ({ failure, remaining }) =>
            remaining > 0 &&
            failure.method === method &&
            (typeof failure.route === "string"
              ? failure.route === route
              : failure.route.test(route)),
        );
        if (installed !== undefined) {
          installed.remaining -= 1;
          const { delayMs = 0, status, body: answer } = installed.failure;
          setTimeout(() => send(response, status, answer), delayMs);
          return;
        }
        if (method === "GET") {
          if (held instanceof Promise) {
            void held.then(() => handleRead(response, route, url));
            return;
          }
          handleRead(response, route, url);
          return;
        }
        if (writeDelay > 0) {
          setTimeout(() => handleWrite(response, method, route, url, body), writeDelay);
          return;
        }
        handleWrite(response, method, route, url, body);
      },
      () => send(response, 400, { message: "unreadable body" }),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    apiKey,
    requests,
    writes,
    artists: () => artists,
    albums: () => albums,
    trackFiles: () => trackFiles,
    settle(artistId) {
      const artist = artistById(artistId);
      if (artist !== undefined) {
        delete artist.addOptions;
      }
    },
    rearm(artistId, addOptions = { monitor: "all", albumsToMonitor: [], monitored: true }) {
      const artist = artistById(artistId);
      if (artist !== undefined) {
        artist.addOptions = addOptions;
      }
    },
    replaceCommands(records) {
      commands = records.map((record) => structuredClone(record));
    },
    replaceConfiguration(route, body) {
      configuration.set(route, structuredClone(body));
    },
    answerRead(route, answer) {
      staged.set(route, answer);
    },
    answerReprocess(answer) {
      reprocess = answer;
    },
    monitorOnly(ids) {
      monitoredOnly = ids === undefined ? undefined : [...ids];
    },
    patchAlbum(id, fields) {
      const album = albumById(id);
      if (album !== undefined) {
        Object.assign(album, fields);
      }
    },
    fail(failure) {
      failures.push({ failure, remaining: failure.times ?? Number.POSITIVE_INFINITY });
    },
    loseWriteAnswers(lose) {
      loseAnswers = lose;
    },
    delayWrites(ms) {
      writeDelay = ms;
    },
    onRequest(hook) {
      requestHook = hook;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

/** The environment a host would pass for this instance. */
export function lidarrInstanceEnvironment(instance: LidarrInstance): Record<string, string> {
  return { LIDARR_URL: instance.url, LIDARR_API_KEY: instance.apiKey };
}
