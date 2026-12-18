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
 * What it refuses matters as much as what it answers. A create that names no
 * MusicBrainz id, profile, or root folder is the `400` a real instance gives,
 * an add of a record it already holds is refused, and a write it refused is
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
}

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
  artistByMusicBrainzId(id: string): Json | undefined;
  /** Clears an artist's add options, as Lidarr does once its first scan has applied them. */
  settle(artistId: number): void;
  /** Puts add options back on an artist, as an add that has not yet been applied leaves them. */
  rearm(artistId: number, addOptions?: Json): void;
  /** Replaces the album lookup's recorded candidates. */
  replaceAlbumCandidates(candidates: readonly Json[]): void;
  /**
   * Answers each of the next album lookups with the next of these candidate
   * sets, and every later one with the last: a metadata source whose answer
   * changes between two reads of one album.
   */
  queueAlbumCandidates(sets: readonly (readonly Json[])[]): void;
  /** The rename proposals `rename` answers with, filtered as Lidarr filters them. */
  proposeRenames(proposals: readonly Json[]): void;
  /** The command records `command` and `command/{id}` answer with. */
  replaceCommands(commands: readonly Json[]): void;
  /** Patches one album, as a change made behind a caller's back. */
  patchAlbum(id: number, fields: Json): void;
  /** Replaces one configuration route's body, as a change made behind a caller's back. */
  replaceConfiguration(route: string, body: unknown): void;
  /**
   * Makes `album/monitor` answer as usual but change only these albums of the
   * ones it names — none, for an empty list — or every one again, for
   * `undefined`.
   */
  monitorOnly(ids: readonly number[] | undefined): void;
  /**
   * Makes the lookups find a held artist only by the exact spelling it is
   * stored under, as an instance comparing ids exactly would, rather than by
   * any spelling of its id.
   */
  matchLookupsExactly(exact: boolean): void;
  fail(failure: LidarrFailure): void;
  /** Delays every write by this long before it is applied, so overlapping calls interleave. */
  delayWrites(ms: number): void;
  /**
   * Applies every write — or every write to a route the pattern matches — and
   * then drops the connection, as a lost answer would.
   */
  loseWriteAnswers(lose: boolean | RegExp): void;
  /**
   * Drops the connection on every write before applying it, as a request lost
   * on its way, or one the instance never got to, would leave things.
   */
  dropWrites(drop: boolean | RegExp): void;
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

/** The MusicBrainz id a `lidarr:<id>` term asks for, or `undefined` for a name search. */
function lookupId(term: string | null): string | undefined {
  const match = /^lidarr:(.+)$/u.exec(term ?? "");
  return match?.[1];
}

export async function startLidarrInstance(): Promise<LidarrInstance> {
  const apiKey = "lidarr-loopback-key";
  const artists = await recordedList("artist");
  const albums = await recordedList("album");
  const trackFiles = await recordedList("trackfile");
  const artistCandidates = await recordedList("artist/lookup");
  let albumCandidates = await recordedList("album/lookup");
  let commands = await recordedList("command");
  let renames = await recordedList("rename");
  let queuedAlbumCandidates: Json[][] = [];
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
  let writeDelay = 0;
  let monitoredOnly: readonly number[] | undefined;
  let exactLookups = false;
  let loseAnswers: boolean | RegExp = false;
  let dropWriteRequests: boolean | RegExp = false;
  /** The route of the write being answered, for a mode that names routes. */
  let writingRoute = "";
  const applies = (mode: boolean | RegExp, route: string): boolean =>
    typeof mode === "boolean" ? mode : mode.test(route);
  // Well clear of every identifier the recorded fixtures use, so a created
  // record is always distinguishable from one that was already there.
  let nextId = 90_001;
  let nextCommandId = 95_001;

  const artistById = (id: number) => artists.find((artist) => artist.id === id);
  /** Two spellings of one MusicBrainz id: the same id whatever its case or padding. */
  const sameId = (left: unknown, right: unknown) =>
    typeof left === "string" &&
    typeof right === "string" &&
    left.trim().toLowerCase() === right.trim().toLowerCase();
  const artistByMusicBrainzId = (id: string) =>
    artists.find((artist) => sameId(artist.foreignArtistId, id));
  /**
   * The held artist a lookup finds: by any spelling of its id, or — for an
   * instance whose lookups match exactly — only by the one it is stored under.
   */
  const lookupHeldArtist = (id: string) =>
    exactLookups
      ? artists.find((artist) => artist.foreignArtistId === id)
      : artistByMusicBrainzId(id);
  const albumById = (id: number) => albums.find((album) => album.id === id);

  /** An album as Lidarr answers it: with its artist nested. */
  const albumResource = (album: Json): Json => ({
    ...album,
    artist: artistById(Number(album.artistId)),
  });

  /**
   * The artist candidates a term finds. Lidarr answers `lidarr:<id>` with the
   * library's own record when it holds that artist, and with the metadata
   * source's otherwise — the recorded candidates, and the artists the recorded
   * album candidates nest.
   */
  const artistLookup = (term: string | null): Json[] => {
    const id = lookupId(term);
    if (id === undefined) {
      return artistCandidates.map((candidate) => {
        const held = lookupHeldArtist(String(candidate.foreignArtistId));
        return held ?? candidate;
      });
    }
    const held = lookupHeldArtist(id);
    if (held !== undefined) {
      return [held];
    }
    const candidate =
      albumCandidates
        .map((album) => album.artist)
        .filter(isRecord)
        .find((artist) => sameId(artist.foreignArtistId, id)) ??
      artistCandidates.find((record) => sameId(record.foreignArtistId, id));
    if (candidate === undefined) {
      return [];
    }
    const { id: _id, ...unheld } = candidate;
    return [unheld];
  };

  /**
   * The album candidates a term finds, with the library's own record for an
   * album it holds and, for one it does not, the library's own artist nested
   * where it holds that.
   */
  const albumLookup = (term: string | null): Json[] => {
    const id = lookupId(term);
    const matching =
      id === undefined
        ? albumCandidates
        : albumCandidates.filter((candidate) => sameId(candidate.foreignAlbumId, id));
    const answered = matching.map((candidate) => {
      const held = albums.find((album) =>
        exactLookups
          ? album.foreignAlbumId === candidate.foreignAlbumId
          : sameId(album.foreignAlbumId, candidate.foreignAlbumId),
      );
      if (held !== undefined) {
        return albumResource(held);
      }
      const nested = isRecord(candidate.artist) ? candidate.artist : {};
      const heldArtist = lookupHeldArtist(String(nested.foreignArtistId));
      const { id: _id, ...unheld } = candidate;
      const { id: _artistId, ...unheldArtist } = nested;
      return heldArtist === undefined
        ? { ...unheld, artistId: 0, artist: unheldArtist }
        : { ...unheld, artistId: heldArtist.id, artist: heldArtist };
    });
    if (id !== undefined && answered.length === 0) {
      const held = albums.find((album) =>
        exactLookups ? album.foreignAlbumId === id : sameId(album.foreignAlbumId, id),
      );
      return held === undefined ? [] : [albumResource(held)];
    }
    return answered;
  };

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
    if (applies(loseAnswers, writingRoute)) {
      response.socket?.destroy();
      return;
    }
    send(response, status, body);
  };

  const refuse = (response: ServerResponse, message: string): void =>
    send(response, 400, [{ propertyName: "", errorMessage: message }]);

  /** A create's artist, refused unless it carries what Lidarr requires of one. */
  const artistProblem = (artist: Json): string | undefined => {
    if (typeof artist.foreignArtistId !== "string" || artist.foreignArtistId === "") {
      return "An artist must carry its foreignArtistId";
    }
    if (typeof artist.qualityProfileId !== "number" || artist.qualityProfileId <= 0) {
      return "Quality Profile must be set";
    }
    if (typeof artist.metadataProfileId !== "number" || artist.metadataProfileId <= 0) {
      return "Metadata Profile must be set";
    }
    if (typeof artist.rootFolderPath !== "string" && typeof artist.path !== "string") {
      return "Root Folder Path must be set";
    }
    return undefined;
  };

  /** Creates an artist with the add options it was sent with still pending on it. */
  const createArtist = (artist: Json): Json => {
    const created: Json = {
      ...artist,
      id: nextId,
      path: typeof artist.path === "string" ? artist.path : `${String(artist.rootFolderPath)}/new`,
    };
    nextId += 1;
    artists.push(created);
    return created;
  };

  const handleWrite = async (
    response: ServerResponse,
    method: string,
    route: string,
    url: URL,
    body: unknown,
  ): Promise<void> => {
    const request = { method, route, query: queryOf(url), body };
    if (writeDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, writeDelay));
    }
    writingRoute = route;
    if (applies(dropWriteRequests, route)) {
      response.socket?.destroy();
      return;
    }

    if (method === "POST" && route === "artist" && isRecord(body)) {
      const problem = artistProblem(body);
      if (problem !== undefined) {
        refuse(response, problem);
        return;
      }
      if (artistByMusicBrainzId(String(body.foreignArtistId)) !== undefined) {
        refuse(response, "This artist has already been added");
        return;
      }
      writes.push(request);
      settleWrite(response, 201, createArtist(body));
      return;
    }

    if (method === "POST" && route === "album" && isRecord(body)) {
      if (typeof body.foreignAlbumId !== "string" || !isRecord(body.artist)) {
        refuse(response, "An album must carry its foreignAlbumId and artist");
        return;
      }
      if (albums.some((album) => album.foreignAlbumId === body.foreignAlbumId)) {
        refuse(response, "This album has already been added");
        return;
      }
      // Lidarr finds the artist by its MusicBrainz id and adds it only when
      // the library does not hold it.
      let artist = artistByMusicBrainzId(String(body.artist.foreignArtistId));
      if (artist === undefined) {
        const problem = artistProblem(body.artist);
        if (problem !== undefined) {
          refuse(response, problem);
          return;
        }
        artist = createArtist(body.artist);
      }
      const { artist: _artist, addOptions: _options, ...album } = body;
      const created: Json = { ...album, id: nextId, artistId: artist.id };
      nextId += 1;
      albums.push(created);
      writes.push(request);
      settleWrite(response, 201, albumResource(created));
      return;
    }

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
    switch (route) {
      case "artist":
        send(response, 200, artists);
        return;
      case "artist/lookup":
        send(response, 200, artistLookup(query.get("term")));
        return;
      case "album/lookup": {
        const next = queuedAlbumCandidates.shift();
        if (next !== undefined) {
          albumCandidates = next;
        }
        send(response, 200, albumLookup(query.get("term")));
        return;
      }
      case "album": {
        const ids = query.getAll("albumIds").map(Number);
        const artistId = query.get("artistId");
        // Lidarr answers this one with the album stored under exactly that
        // spelling, and with nothing for any other.
        const foreignAlbumId = query.get("foreignAlbumId");
        send(
          response,
          200,
          albums
            .filter((album) => ids.length === 0 || ids.includes(Number(album.id)))
            .filter((album) => artistId === null || String(album.artistId) === artistId)
            .filter((album) => foreignAlbumId === null || album.foreignAlbumId === foreignAlbumId)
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
      case "rename": {
        const artistId = query.get("artistId");
        const albumId = query.get("albumId");
        if (artistId === null) {
          send(response, 400, { message: "artistId is required" });
          return;
        }
        send(
          response,
          200,
          renames.filter(
            (proposal) =>
              String(proposal.artistId) === artistId &&
              (albumId === null || String(proposal.albumId) === albumId),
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
        requests.push({ method, route, query: queryOf(url), body });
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
          send(response, installed.failure.status, installed.failure.body);
          return;
        }
        if (method === "GET") {
          handleRead(response, route, url);
          return;
        }
        void handleWrite(response, method, route, url, body);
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
    artistByMusicBrainzId,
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
    replaceAlbumCandidates(candidates) {
      albumCandidates = candidates.map((candidate) => structuredClone(candidate));
    },
    queueAlbumCandidates(sets) {
      queuedAlbumCandidates = sets.map((set) => set.map((candidate) => structuredClone(candidate)));
    },
    proposeRenames(proposals) {
      renames = proposals.map((proposal) => structuredClone(proposal));
    },
    replaceCommands(records) {
      commands = records.map((record) => structuredClone(record));
    },
    replaceConfiguration(route, body) {
      configuration.set(route, structuredClone(body));
    },
    matchLookupsExactly(exact) {
      exactLookups = exact;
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
    delayWrites(ms) {
      writeDelay = ms;
    },
    loseWriteAnswers(lose) {
      loseAnswers = lose;
    },
    dropWrites(drop) {
      dropWriteRequests = drop;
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
