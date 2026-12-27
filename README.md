# mcp-arr

An MCP server for Sonarr, Radarr, Lidarr, and Prowlarr, launched locally over stdio or run as a remote service over Streamable HTTP.

By default it publishes the [media tools](#media-tools): a handful of tools that find, add, follow, and fix movies, TV series, artists and albums without the caller knowing which application does what. The fourteen [`arr` tools](#arr-tools), which expose the applications' own model, are the advanced option, selected with `ARR_MCP_TOOLSET=arr` (see [Choose a toolset](#choose-a-toolset)).

## Requirements

- Node.js 20 or newer
- One or more supported applications with a complete base-URL/API-key pair

There is nothing to clone, install, or build. `npx` downloads the published package on first use and runs its executable.

## Configure your host

By default the server speaks MCP over stdio, launched by the host. Point the host at `npx` and let it launch the published package:

```json
{
  "command": "npx",
  "args": ["-y", "mcp-arr"],
  "env": {
    "SONARR_URL": "https://sonarr.example.invalid/sonarr",
    "SONARR_API_KEY": "replace-with-sonarr-api-key",
    "RADARR_URL": "https://radarr.example.invalid/radarr",
    "RADARR_API_KEY": "replace-with-radarr-api-key",
    "LIDARR_URL": "https://lidarr.example.invalid/lidarr",
    "LIDARR_API_KEY": "replace-with-lidarr-api-key",
    "PROWLARR_URL": "https://prowlarr.example.invalid/prowlarr",
    "PROWLARR_API_KEY": "replace-with-prowlarr-api-key"
  }
}
```

The package name and its executable are both `mcp-arr`, so `npx -y mcp-arr` resolves the package and runs the server directly. `-y` accepts npx's install prompt up front, which a host launching the server non-interactively cannot answer.

On Windows, a host that spawns the command without a shell needs `npx.cmd` rather than `npx`, or `"command": "cmd"` with `"args": ["/c", "npx", "-y", "mcp-arr"]`.

To run the same command yourself — to check the server starts before wiring up a host — export the instance variables and run:

```sh
npx -y mcp-arr
```

It waits for MCP traffic on stdin and writes nothing to stdout until a client speaks to it. Stop it with Ctrl-C.

To run the server once, as a service that MCP clients reach over the network, see [Run as a remote service](#run-as-a-remote-service).

## Instance settings

Pass instance settings through the command environment. Each application is optional, but its URL and API key must be provided together. Configure at least one complete pair. The example hosts above use the reserved `.invalid` domain and the keys are placeholders; replace them with values for your instances.

The URL is the instance's own base URL, including any path prefix a reverse proxy adds — `https://media.example/sonarr`, not the API path. The API key is the one under Settings → General in each application. Instance settings are read once at startup, so changing one means restarting the server.

## Request timeout

`ARR_UPSTREAM_TIMEOUT_MS` sets how long the server waits for any one request to an instance. It is optional, its unit is whole milliseconds, and it defaults to `30000` — thirty seconds. Accepted values run from `1` to `600000`, and anything else — a fraction, a suffix, a value out of range — fails startup with a message naming the variable but never the value you set.

Raise it if a large library or a slow indexer needs longer: a whole-library read or a season release search can take well over the default on a big instance. Like the instance settings, it is read once at startup, so changing it means restarting the server. It belongs in the same `env` block as the instance settings above:

```json
{
  "env": {
    "ARR_UPSTREAM_TIMEOUT_MS": "60000"
  }
}
```

## Run as a remote service

Over stdio, every host that launches the server holds every instance URL and API key. Run it as a service instead and only the server holds them: a client gets a URL and a bearer token, and the token authorizes this server's tools and nothing else. It is not an instance API key and cannot be turned into one.

Select the HTTP transport and give it a token, alongside the instance settings above:

```sh
export ARR_MCP_TRANSPORT=http
export ARR_MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
npx -y mcp-arr
```

On startup it writes one line to stderr naming where it listens and which toolsets it publishes (see [Choose a toolset](#choose-a-toolset)), and serves:

- `POST /mcp` — MCP over Streamable HTTP. Every request must carry `Authorization: Bearer <token>`.
- `GET /healthz` — `200` while the process accepts requests. It needs no token, contacts no instance, and names nothing about the deployment, so it is safe for an orchestrator's liveness probe.

Everything else is `404`, OAuth discovery paths included: there is no OAuth here, only the one token.

| Variable | Meaning | Default |
|---|---|---|
| `ARR_MCP_TRANSPORT` | `stdio` or `http` | `stdio` |
| `ARR_MCP_HTTP_HOST` | The IP address the listener binds to; `0.0.0.0` for every IPv4 interface, as inside a container | `127.0.0.1` |
| `ARR_MCP_HTTP_PORT` | The TCP port the listener binds to, from `1` to `65535` | `9797` |
| `ARR_MCP_AUTH_TOKEN` | The bearer token: 32 to 4096 letters, digits, and `-._~+/`, optionally ending in `=` | none; required |

Like every other setting, these are read once at startup. A missing or unusable value fails startup with a message that names the variable but never its value, and so does setting the host, port, or token without selecting `http`, so a deployment that forgot the selection never starts a stdio server nobody intended.

Point a client at the URL and give it the header. Most clients take something of this shape; check your client's documentation for its exact keys:

```json
{
  "type": "http",
  "url": "https://mcp.example.com/mcp",
  "headers": {
    "Authorization": "Bearer replace-with-your-token"
  }
}
```

Every answer is a single JSON body and the server keeps no session, so a client can reconnect at any time. Clients running inside a web browser are not supported: any request that carries an `Origin` header is refused.

Before exposing it:

- **TLS is the deployment's job.** The listener speaks plain HTTP. Anything reachable from another machine belongs behind a TLS-terminating reverse proxy, or the token crosses the network in clear text.
- **Run exactly one process.** Plans, references, receipts, and jobs live in process memory, so two processes behind one URL reject each other's references — and so does a rolling deploy that briefly runs two. Stop the old process before starting the new one.
- **Rotate the token by restarting.** There is one token and no revocation list: change `ARR_MCP_AUTH_TOKEN`, restart, and give clients the new one.
- **Throttling is per proxy.** After 10 refused authentication attempts in a minute, an address is answered `429` until the minute is up. The address is the connection's peer, and forwarded headers are not trusted, so every client behind one reverse proxy shares one throttle. A long random token is the real defense against guessing; limit per client at the proxy if you need to.

On `SIGTERM` or `SIGINT` the server stops accepting connections, lets requests already in progress finish for no longer than the request timeout above, and exits.

## Run with Docker

A container image of the same published package is at `ghcr.io/fx/mcp-arr`:

| Tag | What it is |
|---|---|
| `latest`, `X.Y.Z`, `X.Y` | A release, published when its npm package is |
| `main`, `sha-<commit>` | A development build of the default branch; never a release |

The image runs the remote service above: it selects the HTTP transport and listens on `0.0.0.0:9797`. It holds no token and no instance, so give it both, exactly as the sections above describe:

```sh
export SONARR_API_KEY=replace-with-your-api-key
export ARR_MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
docker run -d --name mcp-arr \
  -p 127.0.0.1:9797:9797 \
  -e SONARR_URL=https://sonarr.example.invalid \
  -e SONARR_API_KEY \
  -e ARR_MCP_AUTH_TOKEN \
  ghcr.io/fx/mcp-arr:latest
```

`-e NAME` with no value passes the variable through from your shell, so the API key and the token stay off the command line and the token is still there to give your clients. The port is published on the host's loopback only, for a reverse proxy on the same host; see the list below before publishing it anywhere else. Without `ARR_MCP_AUTH_TOKEN` and at least one instance pair the container exits at once with a message naming what is missing. Or with Compose, reading the values from the environment it runs in:

```yaml
services:
  mcp-arr:
    image: ghcr.io/fx/mcp-arr:latest
    restart: unless-stopped
    ports:
      - "127.0.0.1:9797:9797"
    environment:
      SONARR_URL: https://sonarr.example.invalid
      SONARR_API_KEY: ${SONARR_API_KEY}
      ARR_MCP_AUTH_TOKEN: ${ARR_MCP_AUTH_TOKEN}
    # Longer than the request timeout, so requests in progress can finish.
    stop_grace_period: 35s
```

- **Health.** The image's health check calls `/healthz` with its own Node.js, so `docker ps` reports the container `healthy` once it is serving.
- **Non-root.** It runs as uid `1000`, the base image's `node` user, under `tini`.
- **TLS and one replica still apply.** Everything in [Before exposing it](#run-as-a-remote-service) holds for the container: put it behind a TLS-terminating reverse proxy, and run exactly one container — never two replicas behind one URL, nor a rolling update that overlaps the old one.
- **Stopping.** `docker stop` sends `SIGTERM` and waits ten seconds by default before killing; give it at least the request timeout (`--stop-timeout`, or `stop_grace_period` as above) so a request in progress is not cut off.
- **HTTP only.** The image is for the remote service. To run over stdio, use `npx -y mcp-arr` as in [Configure your host](#configure-your-host).

## Verify a connection

Under the default `media` toolset, call `media_status` with no arguments. It reads every configured instance and returns an overview of the kinds of title this deployment serves; a kind whose instance cannot be read is reported as an error beside the others rather than failing the call.

With the `arr` toolset selected, call `arr_capabilities` first. It contacts each configured instance and reports, per application:

- `state` — `available`, `unconfigured`, `unavailable` (configured but not reachable), or `unsupported` (older than the minimum version below)
- `version` — the version the instance reports, when it answered
- `supportedOperations` — the tool calls that work against that instance right now
- `unimplementedOperationCount` — how many tool calls this server publishes but has not implemented yet
- `unsupportedOperationCount` — how many would need a newer release of that application

The report is bounded by default: what an instance can do is listed, and what it cannot do is counted. Pass `detail: "full"` to get `unimplementedOperations` and `unsupportedOperations` enumerated as well — none of it callable, so ask for it only when you want to know what is coming. Both counts are currently zero on a supported release: every published tool call carries behavior.

One unreachable instance never fails the whole report, and an unconfigured application is reported without needing placeholder credentials.

Minimum supported versions are Sonarr 4.0.19.2979 and Radarr 6.3.0.10514 (both API v3), Lidarr 3.1.6.5079 (API v1), and Prowlarr 2.5.2.5491 (API v1). Newer releases are accepted. Lidarr is served by the `arr` toolset's reads, import inspection and reprocessing of a download or an artist's folder among them, its release search, grab, and automatic searches, its queue resolution, its history and blocklist changes, its guarded album import, adds of an artist or one album, its writes to library records it already holds — monitoring, edits, deletions, and renames — and its job tools. It also supports deleting track files from a single album. Moves within a Lidarr library remain unavailable. The default `media` toolset serves artists and albums through Lidarr.

## Media tools

Use `media_find` to look up a title. Pass its `kind` and `id` to any of the other tools, even after a server restart. The tools publish `id` as a string; a movie or series `id` is accepted as the integer `media_find` returns or as the same digits in a string. The server chooses the application, profiles and folder.

| Kind | Identifier | What the library counts and searches for |
|---|---|---|
| `movie` | TMDB ID, digits with no leading zero | One movie |
| `series` | TVDB ID, digits with no leading zero | Episodes |
| `artist` | MusicBrainz artist ID, lowercase UUID | Albums |
| `album` | MusicBrainz release-group ID, lowercase UUID | One album |

- `media_find` takes `text` (1 to 200 characters, including at least one non-whitespace character) and an optional `kind`. It searches all configured kinds by default. If music name search fails with `metadata_unavailable`, a MusicBrainz ID as `text` can still find a title already in the library. The result lists up to five matches per kind, best first, with `kind`, `id`, `title`, `year` when known and `in_library`. Album titles include the artist. A failed source appears under `unavailable` alongside successful results. The call changes nothing.
- `media_add` monitors the title, starts a search and reports `added`. Only movies and series accept `resolution`. A series accepts `episodes` and an artist accepts `albums`, each set to `all` by default or `future` to follow only new releases. Adding a title already in the library reports `already_in_library` and leaves it unchanged, even if another call just added it.
  - Add an album to monitor just that album. If the artist is new, Lidarr adds the artist without following any other releases. An existing artist keeps its folder, profiles and monitoring choices. If the artist is still being set up, wait for the initial scan to finish before retrying an album add or removal that returned `conflict`.
  - An artist is in the library when it has a record. An album is in the library when the album itself is monitored. Adding an unmonitored album turns monitoring back on. If the artist is unmonitored, further automatic searches need artist monitoring too.
- `media_status` — takes nothing for an overview, or a `kind` and `id` for one title. The overview lists the downloads in progress or stuck, the titles imported in the last seven days, and what is due in the next fourteen, each with its date. A title's status says whether it is in the library and, if it is, whether it is monitored, the target and file resolutions for video, how many movies, episodes or albums it has and how many released ones it monitors but lacks, its next due date, and its downloads. Music downloads are named by album. An album counts as complete when every track on the selected release has a file. A download is named by its title, and for a series by an `episodes` label such as `S02E01–E10`; a season pack is one download however many episodes it covers. Its state is `queued`, `downloading` (with a whole-number `progress`), `waiting`, `importing`, or `stuck`, and a stuck download carries a one-sentence `reason` and the `remedy` `media_fix` would apply: `replace`, `import`, or `none`. Every list holds at most ten entries and carries a `*_total` when it was cut. It changes nothing.
- `media_fix` — takes a `kind` and `id` and fixes up to ten of that title's stuck downloads, reading each again immediately before acting on it. A failed or stalled download is replaced: its release is blocked, it is removed from the downloader with its data, and the instance searches for another release. A download that finished but whose import is blocked is imported, only when every file in it imports with no correction and the library's own records show no file for anything it maps to. For music the whole download must belong to one album. Import requires missing tracks on the selected release, with the same track and release matches on a final recheck. Anything else is left alone with its reason. It never chooses to delete or replace a file already in the library, and it checks the library once more right before sending an import. The one case it cannot prevent is the instance itself importing another download for the same movie, episode or track in the seconds before it runs this import, which then replaces that file. The result says what was done to each download and how many stuck ones were left for another call. A download this server is already fixing, or still holds after an import it started or a fix that got no usable answer, is not acted on again — by this call or any other, over either transport. If it still looks stuck and the result has room, it is reported as already being fixed.
- `media_search_again` — takes a `kind` and `id` and, for a series, an optional `season` and an `episode` within it. It searches again for only released, monitored movies, episodes or albums with missing files. An album needs both album and artist monitoring. An episode of a series the library does not monitor, or in a season it does not monitor, is skipped, unless that one episode is named by its `season` and `episode`, which searches for it monitored or not. When nothing is missing it searches for nothing. It reports how many it searched for.
- `media_remove` — published only when `ARR_MCP_MEDIA_ALLOW_REMOVE` is `true`. Takes a `kind`, an `id`, and an optional `delete_files` that defaults to `false`. It removes the title from the library, deleting files only when asked. For an album, it stops monitoring the album and keeps the artist. When asked to delete files, it deletes the tracks first, so a failed deletion leaves the album monitored. For an artist, it removes the artist record. Lidarr deletes files in the background, so the result warns that deletion is unconfirmed and omits `files_deleted` when deletion was requested. A title that is not in the library, including one another call just removed, is reported as `not_in_library` and nothing changes.

`resolution` is one of `480p`, `576p`, `720p`, `1080p`, and `2160p`. A profile's resolution is that of its cutoff quality, or the highest in its cutoff group. The server uses a profile whose resolution is the one asked for or, where none is, the nearest, the lower of two equally near winning; among several it prefers the configured default, then the profile allowing the fewest qualities, then the name that sorts first. The result reports the resolution the title now targets, so you can see when the request was not met exactly.

### Media defaults

The server reads these optional variables at startup. Setting one with `ARR_MCP_TOOLSET=arr` alone fails startup.

| Variable | Meaning |
|---|---|
| `ARR_MCP_MEDIA_MOVIE_QUALITY_PROFILE` | Quality profile name for new movies |
| `ARR_MCP_MEDIA_MOVIE_ROOT_FOLDER` | Root folder path for new movies |
| `ARR_MCP_MEDIA_SERIES_QUALITY_PROFILE` | Quality profile name for new series |
| `ARR_MCP_MEDIA_SERIES_ROOT_FOLDER` | Root folder path for new series |
| `ARR_MCP_MEDIA_ARTIST_QUALITY_PROFILE` | Quality profile name for new artists |
| `ARR_MCP_MEDIA_ARTIST_ROOT_FOLDER` | Root folder path for new artists |
| `ARR_MCP_MEDIA_ARTIST_METADATA_PROFILE` | Metadata profile name for new artists |
| `ARR_MCP_MEDIA_ALBUM_QUALITY_PROFILE` | Quality profile name when adding an album creates its artist |
| `ARR_MCP_MEDIA_ALBUM_ROOT_FOLDER` | Root folder path when adding an album creates its artist |
| `ARR_MCP_MEDIA_ALBUM_METADATA_PROFILE` | Metadata profile name when adding an album creates its artist |
| `ARR_MCP_MEDIA_ALLOW_REMOVE` | `true` publishes `media_remove`; absent or `false` does not |

`ARR_MCP_MEDIA_ALLOW_REMOVE` accepts exactly `true` or `false`. The server matches names and paths exactly against the instance at add time, so an unreachable instance does not prevent startup. A stale name or path fails an add that uses those defaults with `deployment_configuration` and identifies the variable to correct. This includes a stale quality profile even when requesting a resolution. Adding an existing title or adding an album under an existing artist uses no defaults.

**Set the root folder and quality profile for each kind where the instance has several choices.** With no setting, the server uses the only available folder or profile. A video add with a requested resolution can choose among multiple quality profiles. An artist add defaults to the only metadata profile other than Lidarr's reserved empty profile. If there is no unique choice, set the variable. An album add defaults to that reserved empty profile so only explicitly added albums enter the library.

For example, a deployment with one movie folder, one music folder and several TV folders could use these settings.

```json
{
  "env": {
    "ARR_MCP_MEDIA_MOVIE_QUALITY_PROFILE": "HD-1080p",
    "ARR_MCP_MEDIA_SERIES_QUALITY_PROFILE": "HD-1080p",
    "ARR_MCP_MEDIA_SERIES_ROOT_FOLDER": "/tv",
    "ARR_MCP_MEDIA_ARTIST_QUALITY_PROFILE": "Any",
    "ARR_MCP_MEDIA_ALBUM_QUALITY_PROFILE": "Any"
  }
}
```

### Recovering from music writes

- **Before destructive work, including deleting files**, wait for independent imports and earlier artist edits, moves and renames to finish. Check Lidarr for queued and running `MoveArtist` and `RenameFiles` jobs, including moves queued by monitoring changes. The server guards dispatch only. A job can still change paths after its request returns.
- **After an artist removal with file deletion**, check Lidarr's logs and the filesystem. Wait until background deletion has finished before adding the artist or its albums again, importing files or reusing the folder. A missing record or a retry reporting `not_in_library` cannot confirm deletion. Take the same precautions after a file-deleting artist or album removal through `arr_library_change`.
- **After a partial failure**, check which changes took effect. If track deletion finished but left files, retry the album removal to delete the remaining files and stop monitoring. If album monitoring succeeded but a search was uncertain, check whether it started. When needed, use `media_search_again` for a released, monitored album with missing files and a monitored artist. Repeating an add starts no search.
- **After a timeout or lost reply**, pause competing writes. Check Lidarr's library, activity, logs and command history, the download client and any forwarding proxy. A missing queue item, missing command or empty album alone cannot prove completion. Use `media_status` to recheck a known import. A later `media_fix` can also act on other stuck downloads. Some unanswered writes block further operations until restart.
- **Before restarting this server to clear a block**, verify that all imports have finished, no outstanding request can start another or still change records or delete files, and any background file deletion has ended. Restart clears every in-memory reservation across both toolsets. If you cannot confirm these conditions, leave the block in place. After verification and restart, read the current state and retry only the work still needed.

## Choose a toolset

`ARR_MCP_TOOLSET` selects what the server publishes, and is read once at startup. It applies to both transports alike: a remote service publishes exactly the tools the same settings publish over stdio. It accepts:

- absent, or `media` — only the [`media_` tools](#media-tools)
- `arr` — only the fourteen [`arr_` tools](#arr-tools), exactly as they were before the `media` toolset existed
- `media,arr` in either order, or `all` — both toolsets side by side, each tool exactly as it is on its own

Earlier releases published the `arr` tools when `ARR_MCP_TOOLSET` was absent. To keep exactly what such a release published, set `ARR_MCP_TOOLSET=arr`; to add the media tools beside them, set `ARR_MCP_TOOLSET=all`.

Anything else — an unknown name, a name given twice, an empty entry, or `all` combined with a name — fails startup with a message naming the variable but never the value you set.

With only `media` selected, `arr_capabilities` is not published; a kind whose instance cannot be reached is reported by the `media` tools themselves.

## Arr tools

The `arr` toolset is the advanced option, for an operator who knows how Sonarr, Radarr, and Prowlarr divide the work and wants their own model: application names, quality profile and root folder references, queue item kinds, and plan and apply. Select it with `ARR_MCP_TOOLSET=arr`, or beside the media tools with `ARR_MCP_TOOLSET=all` (see [Choose a toolset](#choose-a-toolset)).

All fourteen tools publish every argument they accept as a property of one object schema, with each variant's own required and optional arguments described in that schema's documentation. Output schemas are published broadened — the result envelope's four top-level keys and where each application's payload sits, and nothing below that — because the same envelope repeated once per tool was most of a listing every session pays for before making a call. What a payload contains is published instead as dot-paths generated from the schema the envelope is validated against, carried in that schema's own documentation; that is where to look up the fields a view returns.

Those same paths are what the five collection queries take as an optional `projection`. Name the fields you will actually read and the result carries only those — a page of twenty-five movies asked for a title, a year, and a reference is a fraction of the same page in full. An array contributes no path segment, so one path names that field on every record. The envelope, each application's own outcome, and the field that says which payload it is are always returned, the record counts still describe what the query matched rather than what the projection kept, and a path that matches nothing warns and names the paths that were available instead of failing the call.

- `arr_capabilities` — reports the above.
- `arr_library_query` — reads Sonarr series, seasons, episodes, episode files, missing and cutoff-unmet episodes; Radarr movies, collections, movie files, missing and cutoff-unmet movies; Lidarr artists, an artist's albums, an album's tracks, track files, missing and cutoff-unmet albums; the calendar and metadata lookup for all three. Results are bounded (default 25 records, maximum 100) and a lookup adds nothing.
- `arr_activity_query` — reads queue status, queue records and details, history, blocklist, health, command activity, disk conditions, and Prowlarr indexer status or sanitized statistics.
- `arr_release_search` — runs an interactive release search for a Sonarr episode or season, a Radarr movie, a Lidarr album or artist, or across Prowlarr indexers, returning opaque release references instead of protected download URLs.
- `arr_import_inspect` — discovers manual-import candidates from a tracked queue reference or a library context, and reprocesses one with explicit mapping corrections. Lidarr candidates are grouped by album, the unit Lidarr validates and imports, each naming its release; a group naming two releases is marked mixed, and the album's tracks already in the library are shown as context, never as candidates. A Lidarr reprocess re-decides the candidate's whole album group: it can move the group to another artist, album, or release — naming a candidate whose release every file takes, which is how a mixed group is corrected — or correct its quality or release group; a track correction is refused, since Lidarr maps the tracks itself.
- `arr_config_observe` — reads sanitized current configuration for providers, profiles, formats, tags, roots, remote path mappings, lists, and exclusions. Secret fields are reported as configured or unconfigured, never by value. Configuration is read-only: no tool writes it.
- `arr_job_get` and `arr_job_cancel` — read and cancel jobs this server projected.
- `arr_search_start` — starts a supported automatic search and returns a job reference. Lidarr's missing and cutoff-unmet searches cover monitored albums only, so `monitoredOnly: false` is refused for Lidarr.
- `arr_release_grab` — grabs releases a previous search returned, by reference only.
- `arr_queue_resolve` — applies a typed queue transition, each compiling to one exact upstream flag combination. A Lidarr queue row is one album of a download, and resolving it acts on the whole download, so one call resolves one Lidarr download, and only a download of one row; one spanning several albums or artists is refused, to be resolved in Lidarr directly.
- `arr_activity_change` — marks a history record failed or removes a blocklist record. Marking a Lidarr grab failed acts on its whole download, so one call marks one Lidarr record, and only a grab that is its download's one grab; a download whose grabs name several albums is refused, to be marked failed in Lidarr directly.
- `arr_import_execute` — imports validated manual-import candidates with an explicit import mode. A Lidarr import names every candidate of one album, from one source and under one artist and one release, and is re-validated as a whole album immediately before it is sent. It sends `replaceExistingFiles` as false, so the album's other files are kept, but a track the import maps that already has a file has that file replaced, along with every track that file backs; the plan names each one. An album of more than 50 candidate files, or of more than 25 releases, cannot be imported through this tool; import it in Lidarr directly.
- `arr_library_change` — adds media from a lookup result, sets monitoring, edits typed metadata, deletes records, updates or deletes media files, renames, or moves. A Lidarr add names a metadata profile; an album add monitors only that album, and adds its artist, monitored, when the library does not hold it.

Every mutation tool accepts `mode: "plan"` and `mode: "apply"`. Prowlarr has no media library, so no `arr_library_query` view is offered for it.

Library records are returned with an opaque `reference`. That reference — not an upstream identifier — is what the views that take a parent (`seasons`, `episodes`, `episode_files`, `movie_files`, `albums`, `tracks`, `track_files`) and the identifier filter (`media`) accept, so read the parent view first and pass the reference back. References are held in memory, expire after fifteen minutes, and do not survive a restart; a stale one is reported as `stale_reference` and is recovered by repeating the query that produced it.

## Development

This section is for working on the server itself. Running it does not require any of it.

Clone the repository, install dependencies, and build:

```sh
git clone https://github.com/fx/mcp-arr.git
cd mcp-arr
npm ci
npm run build
```

Run the local build with the same instance variables a host would pass:

```sh
npm start
```

`npm run check` runs the full gate — type check, lint, build, tests, and package verification. The package verifier packs the tarball, installs it into a throwaway consumer, and drives the installed executable over stdio and over HTTP, so it catches packaging regressions the unit tests cannot.

To point a host at a checkout instead of the published package, install the built package into a dedicated directory and use the installed executable's absolute path:

```sh
mkdir ../mcp-arr-install
cd ../mcp-arr-install
npm init --yes
npm install ../mcp-arr
```

- POSIX: `/absolute/path/to/mcp-arr-install/node_modules/.bin/mcp-arr`
- Windows: `C:\absolute\path\to\mcp-arr-install\node_modules\.bin\mcp-arr.cmd`

### Recording upstream fixtures

The adapter tests read recorded upstream responses from `test/fixtures`, stored per application, per API version, per exact instance version. Every one of them must be a response the application it names genuinely returns at the route it names — a body written to the shape an adapter expects instead confirms that adapter against its own assumption, and the suite stays green while the server is broken against a real instance.

So a fixture is **refreshed, not authored**:

```sh
npm run build
node scripts/capture-fixture.mjs --application sonarr --route manualimport \
  --query folder=/downloads/complete/example
npx biome check --write test/fixtures
```

The capture reads one route from the instance the usual environment variables name, sanitizes what it read, and writes the fixture the inventory approves for that route. Running the test suite never does any of this: the suite needs no instance, no network, and no credentials, and the capture is deliberately outside it.

Fixtures may be recorded at more than one version of an application. Each application's minimum supported version keeps its full set, and those remain the evidence that the minimum works. A newer recorded version holds only the routes a change has approved there, for a body only a newer instance returns, and a fixture recorded there is evidence for that version alone. Which of them a capture writes is decided by the version the instance reports: it writes under that version's directory, and only a route approved at that version. A test reads the minimum's fixture unless it names the version it wants, as `fixturePathFor(application, route, { version })`.

It refuses rather than writing whenever it cannot stand behind what it read:

- the route is not one the inventory approves for that application;
- the instance is not at a version fixtures are recorded at, or the route is not approved at the version it is at;
- the application answers the route with `404`, or with its web interface instead of JSON — which is what an unrecognized API path is served, with a `200`;
- the sanitized body still trips one of the fixture screens.

Sanitizing drops any key the screens name as secret-bearing or identifying, and replaces any other text they refuse — a URL, an address, a home or host path, whether it arrived as a value or as a key — with a neutral stand-in of the same kind, so the shape survives and the text does not. If a capture is still refused, neutralize what the message names. Never weaken a screen to accommodate what an instance sent.

A provider's settings are the exception, and they are treated more harshly than the screens require. These applications describe an indexer, a download client, an import list, a notification or an application connection as a list of `{ name, value }` pairs, so a credential arrives under the property name `value` with its real name beside it — and no screen that asks what a property is called can see it. Every such value is therefore replaced, whatever the field is called: a private tracker's `passkey` or `rssKey` is no more recognizable by name than an `apiKey`, and a Cardigann definition may call its own anything at all. The field keeps its name and its type, which is the whole of what the fixture's shape needs, and a value that is not text is left alone, so a select field still records its selection. The two texts these applications use as state rather than as content are also kept: a blank value means the credential is unset, and a run of asterisks is the stand-in for one that is set.

A route's records can only be verified against an instance that holds records of that kind: an instance with no tags, import lists, notifications, import-list exclusions or pending renames answers those routes with an empty collection, and a usenet-only indexer set never produces a torrent release. Such a fixture's envelope is recorded from the instance while its records are not, and it stays that way until an instance holds the data. That is a limit of the capture, not a licence to invent a record: a recorded body must still describe a response the application produces.
