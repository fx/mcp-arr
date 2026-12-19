import { randomInt } from "node:crypto";
import { legacyStandIns } from "./legacy-stand-ins.mjs";
import { providerVocabularies } from "./structural-vocabulary.mjs";

/**
 * What identifies a library, or the services behind it, in a recorded body —
 * and the stand-in a capture writes in its place.
 *
 * The fixture screens refuse a credential, a host, a path outside the example
 * root, or an address wherever it appears, but a recorded body says more than
 * that: the titles, overviews, artwork, files, and metadata ids of the
 * series, movies, artists, and albums in someone's library, the facts that
 * place each one, and the names they gave their indexers, clients, profiles,
 * and formats. None of it is a secret and all of it is personal, so no
 * fixture may carry it. A fixture owes these fields their presence and their
 * type, never their content.
 *
 * Every field is classified here once, by its key and, where one key means
 * different things, by the object it is in and the key that object sits
 * under. A field not classified is structural: an enumeration value, a
 * product's or a command's name, a code, a count, or a flag, which names no
 * one. The classification covers every field of every approved route's
 * recorded fixture; a field a route adds later is structural until it is
 * classified, which is why a capture is inspected before it is committed.
 *
 * The capture replaces every classified value with the stand-in below,
 * whatever it held — the same stand-in for every recurrence within one
 * capture, so the rows of one download, a series and the episodes that name
 * it, an artist and every album that names it by its MusicBrainz id, and a
 * folder and the files inside it still agree. The screen accepts only the
 * exact forms those stand-ins take, a field's unset values, the words the
 * shared vocabularies below list for the application the body is recorded
 * from, and the legacy values one minimum-version fixture was recorded with,
 * each listed against its own file in `legacy-stand-ins.mjs`.
 */

/** Where each metadata source's stand-in ids start; an id is the base plus an ordinal. */
const externalIdBases = {
  tvdbId: 100_000,
  tmdbId: 200_000,
  tvMazeId: 400_000,
  tvRageId: 500_000,
  tadbId: 600_000,
  discogsId: 700_000,
  importRowId: 900_000,
};

const maxStandInOrdinal = 9_999;

/** Where a catalog id written as a number starts; the id is the base plus an ordinal. */
const catalogIdBase = 800_000;

/**
 * A field whose stand-in has room for more than {@link maxStandInOrdinal}
 * distinct values: a MusicBrainz id's twelve digits, since one artist route
 * names every artist, album, and release of a library.
 */
const maxStandInOrdinals = { musicBrainzId: 999_999_999_999 };

/** The fixed part of a MusicBrainz id's stand-in, a lowercase UUID ending in a twelve-digit ordinal. */
const musicBrainzIdPrefix = "00000000-0000-4000-8000-";

/** The fields a key always names, wherever it appears. */
const fieldsByKey = {
  title: "title",
  originalTitle: "title",
  seriesTitle: "title",
  movieTitle: "title",
  sourceTitle: "title",
  sceneName: "title",
  movieTitles: "titles",
  sortTitle: "sortTitle",
  cleanTitle: "cleanTitle",
  titleSlug: "titleSlug",
  overview: "overview",
  network: "network",
  studio: "studio",
  certification: "certification",
  genres: "genres",
  ratings: "ratings",
  popularity: "popularity",
  // The name an operator gave a client or an indexer. A client's name
  // defaults to its product's, but need not be one; the product itself is the
  // provider's `implementation`, which is structural.
  indexer: "service",
  indexerName: "service",
  downloadClient: "service",
  downloadClientName: "service",
  downloadId: "downloadId",
  torrentInfoHash: "downloadId",
  tvdbId: "externalId:tvdbId",
  tmdbId: "externalId:tmdbId",
  tvMazeId: "externalId:tvMazeId",
  tvRageId: "externalId:tvRageId",
  imdbId: "imdbId",
  youTubeTrailerId: "trailer",
  remotePoster: "artwork",
  path: "path",
  relativePath: "path",
  existingPath: "path",
  newPath: "path",
  outputPath: "path",
  droppedPath: "path",
  importedPath: "path",
  rootFolderPath: "path",
  originalFilePath: "path",
  folderName: "path",
  query: "query",
  guid: "guid",
  definitionName: "definition",
  indexerUrls: "indexerUrls",
  releaseGroup: "releaseGroup",
  releaseGroups: "releaseGroups",
  message: "message",
  errorMessage: "message",
  messages: "messages",
  rejections: "messages",
  runTime: "mediaRunTime",
  audioLanguages: "mediaLanguages",
  subtitles: "mediaLanguages",
  year: "year",
  movieYear: "year",
  runtime: "runtime",
  airTime: "airTime",
  size: "byteCount",
  sizeleft: "byteCount",
  sizeOnDisk: "byteCount",
  freeSpace: "byteCount",
  totalSpace: "byteCount",
  originalLanguage: "language",
  // A profile's language is neutralized like a title's: one rule is simpler
  // than telling a configured choice from a described fact, and no code reads it.
  language: "language",
  languages: "languages",
  // A music library's names and titles, which take the title families so an
  // artist's name and the album or release that names it still agree, and
  // the titles a file's tags and a parsed release carry.
  artistName: "title",
  albumTitle: "title",
  artistTitle: "title",
  titleWithoutYear: "title",
  mediumName: "title",
  sortName: "sortTitle",
  cleanName: "cleanTitle",
  // Text that describes a recording, a release, or the people behind one.
  disambiguation: "text",
  mediumFormat: "text",
  releaseHash: "text",
  instrument: "text",
  country: "texts",
  // A catalog's id for a release or a recording, whether written as a
  // number or as text, digits alone included: a tagged file's catalog
  // number and an artist's AllMusic id, which Lidarr 3.1.6.5079 carries, and
  // the barcodes, ISRCs, and Amazon ids a music metadata source may add.
  catalogNumber: "catalogId",
  allMusicId: "catalogId",
  barcode: "catalogId",
  isrc: "catalogId",
  amazonId: "catalogId",
  isrcs: "catalogIds",
  // What a music metadata source, a parsed release, or a retagged file says,
  // open-ended whatever shape it takes: an artist's type and aliases, a
  // release's subgroup and its links, a command's exception, and a tag's
  // old and new values.
  artistType: "text",
  aliases: "texts",
  subGroup: "text",
  commentUrl: "text",
  downloadUrl: "text",
  infoUrl: "text",
  magnetUrl: "text",
  nzbInfoUrl: "text",
  exception: "text",
  oldValue: "text",
  newValue: "text",
  // A release's torrent hash is its download's id, as `torrentInfoHash` is.
  infoHash: "downloadId",
  // The files a history event moved a download's file from and to.
  sourcePath: "path",
  destinationPath: "path",
  remoteCover: "artwork",
  folder: "path",
  // A MusicBrainz id names one entity wherever it appears, under any key.
  foreignArtistId: "musicBrainzId",
  foreignAlbumId: "musicBrainzId",
  foreignReleaseId: "musicBrainzId",
  foreignTrackId: "musicBrainzId",
  foreignRecordingId: "musicBrainzId",
  foreignId: "musicBrainzId",
  mbId: "musicBrainzId",
  artistMBId: "musicBrainzId",
  albumMBId: "musicBrainzId",
  releaseMBId: "musicBrainzId",
  recordingMBId: "musicBrainzId",
  trackMBId: "musicBrainzId",
  oldForeignArtistIds: "musicBrainzIds",
  oldForeignAlbumIds: "musicBrainzIds",
  oldForeignReleaseIds: "musicBrainzIds",
  oldForeignTrackIds: "musicBrainzIds",
  oldForeignRecordingIds: "musicBrainzIds",
  albumsToMonitor: "musicBrainzIds",
  tadbId: "externalId:tadbId",
  discogsId: "externalId:discogsId",
  // Written as text, and on a vinyl release holding the side it is on.
  trackNumber: "trackNumber",
};

/** Whether a value sits where Lidarr's track file writes its audio as formatted text. */
function isFormattedAudio(key, parent, container) {
  return (
    container === "mediaInfo" &&
    "audioCodec" in parent &&
    (key === "audioBitRate" || key === "audioBits" || key === "audioSampleRate")
  );
}

/**
 * Whether a key takes only words: a type or a status a music metadata source
 * writes, which is one of the words listed for it or is text, and is never a
 * shape — a number, a date — that would otherwise pass as structure.
 */
function isWordOnly(key, parent) {
  return (
    key === "albumType" ||
    key === "secondaryTypes" ||
    (key === "status" && "foreignReleaseId" in parent)
  );
}

/** Whether a key is a field's name, as the applications' resources name theirs: an identifier. */
export function isFieldName(key) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key);
}

/**
 * Where a key's value sits, for a message: a key that is not a field's name
 * is the instance's own text, and a message never repeats it.
 */
export function locationOf(location, key) {
  return isFieldName(key) ? `${location}.${key}` : `${location}.<key>`;
}

/**
 * Whether an object is a dynamically described provider field: a `{ name,
 * value }` pair whose value is whatever the operator configured. Outside a
 * file's tags only; a tag shaped like one is the file's.
 */
export function isProviderField(value) {
  return typeof value.name === "string" && Object.hasOwn(value, "value");
}

/**
 * Whether an object is one entry of a key-value list setting, as the
 * applications serialize a `KeyValuePair`: its two keys are the schema's,
 * and only what they hold is the operator's.
 */
export function isKeyValuePair(value) {
  const keys = Object.keys(value);
  return keys.length === 2 && keys.includes("key") && keys.includes("value");
}

/**
 * The one form a key takes inside a provider field's value, whose keys the
 * operator chose rather than the application's schema: the capture's own
 * stand-in, whatever the key spelled.
 */
export function isKeyStandIn(key) {
  return /^exampleKey\d+$/u.test(key);
}

/**
 * A file's own tag block — the title, names, ids, label, comment, lyrics,
 * and whatever else its tags hold, as Lidarr's `ParsedTrackInfo` carries
 * them under `audioTags`. Its content is the file's, never the
 * application's, so inside it every value fails closed: a field a family
 * names keeps that family (a title, a MusicBrainz id, a catalog id, a fact),
 * the members below are judged as anywhere else at their exact place and
 * nowhere else, and every other string or number — digits, a date, or any
 * other shape included, at any depth — is identifying text.
 */
const tagBlockKey = "audioTags";

/**
 * The members of a tag block judged as anywhere else, each by its exact path
 * from the block: the disc's place and the track numbers on it, as a
 * release's own counts are; the bit rate, channels, bit depth, and sample
 * rate of the file's `MediaInfoModel`, as every media file's are; and the
 * application's reading of the file's quality, `QualityModel`, whose
 * `Quality` serializes its id and name and whose `Revision` its version,
 * real, and repack flag.
 */
const tagBlockStructuralPaths = [
  ["discNumber"],
  ["discCount"],
  ["trackNumbers"],
  ["mediaInfo", "audioBitrate"],
  ["mediaInfo", "audioChannels"],
  ["mediaInfo", "audioBits"],
  ["mediaInfo", "audioSampleRate"],
  ["quality", "quality", "id"],
  ["quality", "quality", "name"],
  ["quality", "revision", "version"],
  ["quality", "revision", "real"],
  ["quality", "revision", "isRepack"],
];

/**
 * Whether a path in a tag block is one of the members above, compared key by
 * key: keys are the file's text, and one holding a dot is one key, never two.
 */
const isTagBlockStructuralPath = (tagPath) =>
  tagBlockStructuralPaths.some(
    (member) =>
      member.length === tagPath.length && member.every((key, index) => key === tagPath[index]),
  );

/**
 * Where a key's value sits inside a tag block — its path of keys from the
 * block, a list's items sitting where the list does — or `undefined`
 * outside one, given where its object sits.
 */
export function insideTagBlock(tagPath, key) {
  if (tagPath === undefined) {
    return key === tagBlockKey ? [] : undefined;
  }
  return [...tagPath, key];
}

/**
 * How a leaf a tag block holds is treated, given its path in the block and
 * how it would be treated anywhere else: as that field where a family names
 * it, as anywhere else at one of the exact paths above, and otherwise as
 * identifying text, whatever its shape.
 */
export function tagBlockFieldOf(field, tagPath, value) {
  if (field !== undefined || isTagBlockStructuralPath(tagPath)) {
    return field;
  }
  return typeof value === "string" || typeof value === "number" ? "text" : undefined;
}

/** The keys that make an object a track, an album, or a release, whose `duration` places it. */
const durationParents = [
  "foreignTrackId",
  "foreignRecordingId",
  "foreignAlbumId",
  "foreignReleaseId",
];

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Which identifying field a key holds, given the object it is in and the key
 * that object sits under, or `undefined` for a structural field.
 */
export function identifyingFieldOf(key, parent, container) {
  // A link a metadata source holds for an artist or an album, and a member
  // of a band.
  if (
    (container === "links" && (key === "url" || key === "name")) ||
    (container === "members" && key === "name")
  ) {
    return "text";
  }
  if (key === "name") {
    return nameFieldOf(parent, container);
  }
  if (key === "label") {
    // A tag is an id and the label an operator chose for it, and a disk is
    // labelled by whoever mounted it; a provider field's label is the
    // application's own text.
    if (Object.keys(parent).every((name) => name === "id" || name === "label")) {
      return "tagLabel";
    }
    // A release's record labels, and the label a file's tags name.
    if ("foreignReleaseId" in parent) {
      return "texts";
    }
    if (container === "audioTags") {
      return "text";
    }
    return "freeSpace" in parent ? "diskLabel" : undefined;
  }
  // A release's format; a custom format's `format` elsewhere is its id.
  if (key === "format" && "foreignReleaseId" in parent) {
    return "text";
  }
  // An image's extension, taken from the address its source gave it.
  if (key === "extension" && "coverType" in parent) {
    return "text";
  }
  // A release profile's terms, which an operator wrote.
  if ((key === "required" || key === "ignored") && "indexerId" in parent && "enabled" in parent) {
    return "texts";
  }
  // How long a track, an album, a release, or a tagged file runs places it;
  // a command's own duration does not.
  if (
    key === "duration" &&
    (container === "audioTags" || durationParents.some((name) => name in parent))
  ) {
    return "duration";
  }
  if ((key === "url" || key === "remoteUrl") && "coverType" in parent) {
    return "artwork";
  }
  if (key === "reason" && container === "rejections") {
    return "message";
  }
  if (!Object.hasOwn(fieldsByKey, key)) {
    return undefined;
  }
  // A quality definition is titled by its quality's own name until an
  // operator renames it; only a rename is theirs.
  if (key === "title" && isRecord(parent.quality) && parent.quality.name === parent.title) {
    return undefined;
  }
  return fieldsByKey[key];
}

/**
 * The fields a route's own records carry that identify something whatever
 * else sits beside them, keyed by route and then by key.
 *
 * Every application numbers a manual-import row by a digest of its file's
 * path, so the row's number stands for where the file is. A row is known by
 * the route that returned it rather than by the fields beside its number,
 * which a row may lack; only a record at the top of the route's body is one,
 * never an object nested in it, where `id` is a library's own.
 */
const routeRecordFields = {
  manualimport: { id: "externalId:importRowId" },
};

/** The field a record a route returns at the top of its body holds under `key`. */
export function routeRecordFieldOf(route, key) {
  return route === undefined || !Object.hasOwn(routeRecordFields, route)
    ? undefined
    : routeRecordFields[route][key];
}

/** What a `name` names, which depends on what it is the name of. */
function nameFieldOf(parent, container) {
  if (container === "customFormats" || "specifications" in parent || "score" in parent) {
    return "formatName";
  }
  if ("implementation" in parent) {
    // A custom format's condition is a provider too, named by whoever wrote it.
    return "negate" in parent || "required" in parent ? "formatName" : "service";
  }
  // Prowlarr's indexer summary carries no implementation, but its profile.
  if ("appProfileId" in parent) {
    return "service";
  }
  // A quality profile, an indexer's profile, and a music library's metadata profile.
  if (
    ("items" in parent && "cutoff" in parent) ||
    "enableRss" in parent ||
    "primaryAlbumTypes" in parent
  ) {
    return "profileName";
  }
  // An import candidate is named by its file, a music one beside its release.
  if ("folderName" in parent || "albumReleaseId" in parent) {
    return "path";
  }
  // A root folder and a delay profile, each named by an operator.
  if ("defaultQualityProfileId" in parent || "bypassIfHighestQuality" in parent) {
    return "text";
  }
  // A quality group inside a profile is labelled by whoever made the group.
  if ("allowed" in parent && "items" in parent && !("quality" in parent)) {
    return "profileGroup";
  }
  return undefined;
}

/** The applications a recorded body may be labelled with, which every closed list is keyed by. */
export const fixtureApplications = ["sonarr", "radarr", "prowlarr", "lidarr"];

/**
 * The applications every list applied to before its words were keyed by
 * application. A word listed then was structural in a body from any of them,
 * and stays a member for each unless that application's own source, at each
 * of its recorded versions, shows it does not ship the word in that field; a
 * narrowing names that source beside the word.
 */
const earlier = ["sonarr", "radarr", "prowlarr"];

/**
 * Lidarr 3.1.6.5079, whose words are taken from its own source: each group
 * listed for it names the enumeration, built-in, or class it was read from,
 * and holds every word Lidarr ships in that field, whether or not an earlier
 * application ships it too. A family Lidarr does not ship has no group for it.
 */
const lidarr = ["lidarr"];

/**
 * A closed list keyed by application: each group names the applications that
 * ship its words, and a word is structural only in a body labelled with one
 * of the applications a group of it names.
 */
function vocabulary(...groups) {
  const members = new Map();
  for (const [applications, words] of groups) {
    for (const word of words) {
      members.set(word, new Set([...(members.get(word) ?? []), ...applications]));
    }
  }
  return {
    groups,
    has: (word, application) => members.get(word)?.has(application) === true,
  };
}

/**
 * The genres the metadata sources define, which name a kind of story and no
 * one's library. A music genre is not listed: the set is open, and it is
 * neutralized as text.
 */
const genreVocabulary = vocabulary([
  earlier,
  [
    "Action",
    "Adventure",
    "Animation",
    "Anime",
    "Biography",
    "Children",
    "Comedy",
    "Crime",
    "Documentary",
    "Drama",
    "Family",
    "Fantasy",
    "History",
    "Horror",
    "Music",
    "Musical",
    "Mystery",
    "Reality",
    "Romance",
    "Science Fiction",
    "Sport",
    "Thriller",
    "War",
    "Western",
  ],
]);

/** The content ratings the rating boards define. */
const certificationVocabulary = vocabulary([
  earlier,
  ["G", "PG", "PG-13", "R", "NC-17", "NR", "TV-Y", "TV-Y7", "TV-G", "TV-PG", "TV-14", "TV-MA"],
]);

/** The quality profiles the applications create on install, which name no one's choice. */
const profileVocabulary = vocabulary(
  [earlier, ["Any", "SD", "HD-720p", "HD-1080p", "Ultra-HD", "HD - 720p/1080p"]],
  // Lidarr's install-time quality profiles, from `QualityProfileService`, and
  // its metadata profiles, from `MetadataProfileService`; a `Standard` of each.
  [lidarr, ["Any", "Lossless", "Standard", "None"]],
);

/** The quality groups the applications create inside their install-time profiles. */
const profileGroupVocabulary = vocabulary(
  [earlier, ["WEB 480p", "WEB 720p", "WEB 1080p", "WEB 2160p"]],
  // Lidarr's quality groups, by the `GroupName` of its `Quality.DefaultQualityDefinitions`.
  [
    lidarr,
    [
      "Trash Quality Lossy",
      "Poor Quality Lossy",
      "Low Quality Lossy",
      "Mid Quality Lossy",
      "High Quality Lossy",
      "Lossless",
    ],
  ],
);

/**
 * The extensions a stand-in path keeps on its last segment, so a file still
 * reads as one: the video and subtitle files a series or a movie is, and the
 * audio files Lidarr 3.1.6.5079 imports, by its `MediaFileExtensions`. An
 * extension says what kind of file it is, never whose.
 */
export const keptFileExtensions = [
  "mkv",
  "mp4",
  "m4v",
  "avi",
  "ts",
  "wmv",
  "iso",
  "srt",
  "ass",
  "sub",
  "idx",
  "nfo",
  "mp2",
  "mp3",
  "m4a",
  "m4b",
  "m4p",
  "ogg",
  "oga",
  "opus",
  "wma",
  "wav",
  "wv",
  "flac",
  "ape",
  "aif",
  "aiff",
  "aifc",
];

const keptExtensions = new RegExp(`\\.(?:${keptFileExtensions.join("|")})$`, "iu");

const overviewStandIn = "A sanitized overview recorded only to fix the payload shape";

/** The exact form each text field's stand-in takes. */
const standInForms = {
  title: /^Example Title \d+$/u,
  sortTitle: /^example title \d+$/u,
  cleanTitle: /^exampletitle\d+$/u,
  titleSlug: /^example-title-\d+$/u,
  network: /^Example Network \d+$/u,
  studio: /^Example Studio \d+$/u,
  certification: /^Example Certification \d+$/u,
  service: /^Example Service \d+$/u,
  downloadId: /^example-download-\d+$/u,
  "externalId:tvdbId": /^10\d{4}$/u,
  "externalId:tmdbId": /^20\d{4}$/u,
  "externalId:tvMazeId": /^40\d{4}$/u,
  "externalId:tvRageId": /^50\d{4}$/u,
  "externalId:tadbId": /^60\d{4}$/u,
  "externalId:discogsId": /^70\d{4}$/u,
  "externalId:importRowId": /^90\d{4}$/u,
  musicBrainzId: /^00000000-0000-4000-8000-\d{12}$/u,
  catalogId: /^example-catalog-\d+$/u,
  catalogIdNumber: /^80\d{4}$/u,
  imdbId: /^tt000\d{4}$/u,
  trailer: /^example-trailer-\d+$/u,
  artwork: /^\/media\/example\/artwork-\d+$/u,
  path: /^(?:\/media\/example(?:\/example-\d+)*|example-\d+(?:\/example-\d+)*)(?:\.[a-z0-9]{2,4})?$/u,
  query: /^example query \d+$/u,
  guid: /^example-guid-\d+$/u,
  definition: /^example-definition-\d+$/u,
  indexerUrl: /^example-indexer-url-\d+$/u,
  releaseGroup: /^EXAMPLEGRP\d+$/u,
  message: /^Example message \d+$/u,
  mediaRunTime: /^30:00$/u,
  mediaLanguages: /^und$/u,
  formatName: /^Example Format \d+$/u,
  profileName: /^Example Profile \d+$/u,
  tagLabel: /^example-tag-\d+$/u,
  diskLabel: /^Example Disk \d+$/u,
  genre: /^Example Genre \d+$/u,
  profileGroup: /^Example Group \d+$/u,
  languageName: /^Example Language \d+$/u,
  // What a capture writes for any other text: free text, or a provider
  // field's value.
  text: /^(?:Example text \d+|example-value-\d+)$/u,
};

/** Whether text is exactly a path in the form a capture writes one, extension and all. */
export function isPathStandIn(text) {
  return standInForms.path.test(text);
}

/** The element field of a field that holds a list. */
const elementFields = {
  titles: "title",
  genres: "genre",
  indexerUrls: "indexerUrl",
  releaseGroups: "releaseGroup",
  messages: "message",
  musicBrainzIds: "musicBrainzId",
  texts: "text",
  catalogIds: "catalogId",
};

/** The fields whose values are facts a stand-in cannot be told apart from; see the fact screen. */
const factFields = new Set([
  "ratings",
  "popularity",
  "year",
  "runtime",
  "airTime",
  "byteCount",
  "language",
  "languages",
  "duration",
  "trackNumber",
]);

/** A number written as text, as a history event's data writes one. */
const isNumericText = (value) => /^-?\d+(?:\.\d+)?$/u.test(value);

const isUnset = (value) => value === null || value === undefined || value === "" || value === 0;

/**
 * Whether one value an identifying field holds is a stand-in, a value saying
 * the field is unset, a shared vocabulary's word for the application the body
 * is recorded from, or a legacy value its own fixture was recorded with.
 */
export function isNeutralIdentifyingValue(
  field,
  value,
  legacy = undefined,
  application = undefined,
) {
  if (isUnset(value)) {
    return true;
  }
  if (factFields.has(field)) {
    return true;
  }
  const element = elementFields[field];
  if (element !== undefined) {
    return (
      Array.isArray(value) &&
      value.every(
        (item) =>
          // A rejection may be an object, whose reason is screened as its own field.
          isRecord(item) || isNeutralIdentifyingValue(element, item, legacy, application),
      )
    );
  }
  if (legacy?.[field]?.includes(value) === true) {
    return true;
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return false;
  }
  const text = String(value);
  switch (field) {
    case "overview":
      return text === overviewStandIn;
    case "certification":
      return (
        standInForms.certification.test(text) || certificationVocabulary.has(text, application)
      );
    case "genre":
      return standInForms.genre.test(text) || genreVocabulary.has(text, application);
    case "profileName":
      return standInForms.profileName.test(text) || profileVocabulary.has(text, application);
    case "profileGroup":
      return standInForms.profileGroup.test(text) || profileGroupVocabulary.has(text, application);
    case "catalogId":
      // A number takes a numeric stand-in, and text a textual one, so digits
      // written as text are never mistaken for a stand-in.
      return typeof value === "number"
        ? standInForms.catalogIdNumber.test(text)
        : standInForms.catalogId.test(text);
    case "text":
      // Text no field names is held to the forms a capture writes for text
      // and for nothing else: its own stand-in, the one it writes for text a
      // screen refused, or a path where the text was one. Another family's
      // form — an IMDb id's, a MusicBrainz id's, a catalog id's, a numeric
      // id's range — would let that family's real value pass as text.
      return (
        typeof value === "string" &&
        !isNumericText(text) &&
        (standInForms.text.test(text) || standInForms.path.test(text))
      );
    default:
      return standInForms[field]?.test(text) === true;
  }
}

/** The applications' built-in quality names. */
const qualityVocabulary = vocabulary(
  [
    earlier,
    [
      "BR-DISK",
      "Bluray-1080p",
      "Bluray-1080p Remux",
      "Bluray-2160p",
      "Bluray-2160p Remux",
      "Bluray-480p",
      "Bluray-576p",
      "Bluray-720p",
      "CAM",
      "DVD",
      "DVD-R",
      "DVDSCR",
      "HDTV-1080p",
      "HDTV-2160p",
      "HDTV-720p",
      "REGIONAL",
      "Raw-HD",
      "Remux-1080p",
      "Remux-2160p",
      "SDTV",
      "TELECINE",
      "TELESYNC",
      "Unknown",
      "WEBDL-1080p",
      "WEBDL-2160p",
      "WEBDL-480p",
      "WEBDL-720p",
      "WEBRip-1080p",
      "WEBRip-2160p",
      "WEBRip-480p",
      "WEBRip-720p",
      "WORKPRINT",
    ],
  ],
  // Lidarr's built-in qualities, by the names `Quality` defines.
  [
    lidarr,
    [
      "Unknown",
      "MP3-8",
      "MP3-16",
      "MP3-24",
      "MP3-32",
      "MP3-40",
      "MP3-48",
      "MP3-56",
      "MP3-64",
      "MP3-80",
      "MP3-96",
      "MP3-112",
      "MP3-128",
      "MP3-160",
      "MP3-192",
      "MP3-224",
      "MP3-256",
      "MP3-320",
      "MP3-VBR-V0",
      "MP3-VBR-V2",
      "AAC-192",
      "AAC-256",
      "AAC-320",
      "AAC-VBR",
      "OGG Vorbis Q5",
      "OGG Vorbis Q6",
      "OGG Vorbis Q7",
      "OGG Vorbis Q8",
      "OGG Vorbis Q9",
      "OGG Vorbis Q10",
      "WMA",
      "FLAC",
      "FLAC 24bit",
      "ALAC",
      "ALAC 24bit",
      "APE",
      "WavPack",
      "WAV",
    ],
  ],
);

/**
 * The languages Sonarr 4.0.20.3014 and Radarr 6.4.4.10685 ship, as their own
 * `language` routes list them; the recorded `language` fixtures at those
 * versions are the evidence, and a test holds this list to them.
 */
const languageVocabulary = vocabulary([
  earlier,
  [
    "Afrikaans",
    "Albanian",
    "Any",
    "Arabic",
    "Bengali",
    "Bosnian",
    "Bulgarian",
    "Catalan",
    "Chinese",
    "Croatian",
    "Czech",
    "Danish",
    "Dutch",
    "English",
    "Estonian",
    "Finnish",
    "Flemish",
    "French",
    "Georgian",
    "German",
    "Greek",
    "Hebrew",
    "Hindi",
    "Hungarian",
    "Icelandic",
    "Indonesian",
    "Italian",
    "Japanese",
    "Kannada",
    "Korean",
    "Latvian",
    "Lithuanian",
    "Macedonian",
    "Malayalam",
    "Marathi",
    "Mongolian",
    "Norwegian",
    "Original",
    "Persian",
    "Polish",
    "Portuguese",
    "Portuguese (Brazil)",
    "Romanian",
    "Romansh",
    "Russian",
    "Serbian",
    "Slovak",
    "Slovenian",
    "Spanish",
    "Spanish (Latino)",
    "Swedish",
    "Tagalog",
    "Tamil",
    "Telugu",
    "Thai",
    "Turkish",
    "Ukrainian",
    "Unknown",
    "Urdu",
    "Vietnamese",
  ],
]);

/** The codec names the applications' media-information formatters write. */
const codecVocabulary = vocabulary(
  [
    earlier,
    [
      "AAC",
      "AC3",
      "AV1",
      "DivX",
      "DTS",
      "DTS-ES",
      "DTS-HD HRA",
      "DTS-HD MA",
      "DTS-X",
      "EAC3",
      "EAC3 Atmos",
      "FLAC",
      "h264",
      "h265",
      "MP2",
      "MP3",
      "MPEG",
      "MPEG2",
      "Opus",
      "PCM",
      "TrueHD",
      "TrueHD Atmos",
      "VC1",
      "Vorbis",
      "VP8",
      "VP9",
      "WMA",
      "x264",
      "x265",
      "XviD",
    ],
  ],
  // The audio codec names Lidarr's `MediaInfoFormatter` writes: its `CodecNames`, and `Unknown`.
  [
    lidarr,
    [
      "AAC",
      "ALAC",
      "APE",
      "FLAC",
      "MP1",
      "MP2",
      "MP3",
      "OGG",
      "OPUS",
      "PCM",
      "Unknown",
      "WavPack",
      "WMA",
    ],
  ],
);

/**
 * The words each enumerated field takes, as the applications' APIs define
 * them, keyed by the applications that ship each word. A word outside its
 * field's list for the body's application is treated as text and
 * neutralized, which fails closed: a fixture recorded with a state no one has
 * listed says so in review rather than passing a name through, and a word one
 * application ships cannot stand in another's fixture.
 */
const enumerations = {
  status: vocabulary(
    [
      earlier,
      [
        // A queue item.
        "unknown",
        "queued",
        "paused",
        "downloading",
        "completed",
        "failed",
        "warning",
        "delay",
        "downloadClientUnavailable",
        "fallback",
        // A command.
        "started",
        "aborted",
        "cancelled",
        "orphaned",
        // A series and a movie.
        "continuing",
        "ended",
        "upcoming",
        "deleted",
        "tba",
        "announced",
        "inCinemas",
        "released",
      ],
    ],
    // A queue item: `DownloadItemStatus` and, for a pending release,
    // `PendingReleaseReason`, which `QueueResource` writes first letter lowered.
    [
      lidarr,
      [
        "queued",
        "paused",
        "downloading",
        "completed",
        "failed",
        "warning",
        "delay",
        "downloadClientUnavailable",
        "fallback",
      ],
    ],
    // A command: the rest of `CommandStatus`.
    [lidarr, ["started", "aborted", "cancelled", "orphaned"]],
    // An artist: `ArtistStatusType`.
    [lidarr, ["continuing", "ended", "deleted"]],
    // A release: the names of `ReleaseStatus`.
    [lidarr, ["Official", "Promotion", "Bootleg", "Pseudo-Release"]],
  ),
  trackedDownloadState: vocabulary(
    [
      earlier,
      [
        "unknown",
        "downloading",
        "importBlocked",
        "importPending",
        "importing",
        "imported",
        "failedPending",
        "failed",
        "ignored",
      ],
    ],
    // `TrackedDownloadState`.
    [
      lidarr,
      [
        "downloading",
        "downloadFailed",
        "downloadFailedPending",
        "importBlocked",
        "importPending",
        "importing",
        "importFailed",
        "imported",
        "ignored",
      ],
    ],
  ),
  trackedDownloadStatus: vocabulary(
    [earlier, ["ok", "warning", "error", "unknown"]],
    // `TrackedDownloadStatus`.
    [lidarr, ["ok", "warning", "error"]],
  ),
  eventType: vocabulary(
    [
      earlier,
      [
        "unknown",
        "grabbed",
        "seriesFolderImported",
        "downloadFolderImported",
        "downloadFailed",
        "episodeFileDeleted",
        "episodeFileRenamed",
        "downloadIgnored",
        "movieFileDeleted",
        "movieFolderImported",
        "movieFileRenamed",
        "releaseGrabbed",
        "indexerQuery",
        "indexerRss",
        "indexerAuth",
        "indexerInfo",
      ],
    ],
    // A history event: `EntityHistoryEventType`.
    [
      lidarr,
      [
        "unknown",
        "grabbed",
        "artistFolderImported",
        "trackFileImported",
        "downloadFailed",
        "trackFileDeleted",
        "trackFileRenamed",
        "albumImportIncomplete",
        "downloadImported",
        "trackFileRetagged",
        "downloadIgnored",
      ],
    ],
  ),
  protocol: vocabulary(
    [earlier, ["unknown", "usenet", "torrent"]],
    // The two built-in `IDownloadProtocol` classes of `DownloadProtocol.cs`,
    // which Lidarr writes by class name. It writes no `unknown`, and a
    // plug-in's protocol is not listed: it is neutralized as text.
    [lidarr, ["UsenetDownloadProtocol", "TorrentDownloadProtocol"]],
  ),
  seriesType: vocabulary([earlier, ["standard", "daily", "anime"]]),
  monitorNewItems: vocabulary(
    [earlier, ["all", "none"]],
    // `NewItemMonitorTypes`.
    [lidarr, ["all", "none", "new"]],
  ),
  minimumAvailability: vocabulary([
    earlier,
    ["tba", "announced", "inCinemas", "released", "deleted"],
  ]),
  finaleType: vocabulary([earlier, ["series", "season", "midseason"]]),
  coverType: vocabulary(
    [earlier, ["unknown", "poster", "banner", "fanart", "screenshot", "headshot", "clearlogo"]],
    // `MediaCoverTypes`.
    [
      lidarr,
      [
        "unknown",
        "poster",
        "banner",
        "fanart",
        "screenshot",
        "headshot",
        "cover",
        "disc",
        "logo",
        "clearlogo",
      ],
    ],
  ),
  sortDirection: vocabulary(
    [earlier, ["default", "ascending", "descending"]],
    // `SortDirection`, in `PagingSpec.cs`.
    [lidarr, ["default", "ascending", "descending"]],
  ),
  modifier: vocabulary([earlier, ["none", "regional", "screener", "rawhd", "brdisk", "remux"]]),
  trigger: vocabulary(
    [earlier, ["unspecified", "manual", "scheduled"]],
    // `CommandTrigger`.
    [lidarr, ["unspecified", "manual", "scheduled"]],
  ),
  result: vocabulary(
    [earlier, ["unknown", "successful", "unsuccessful"]],
    // `CommandResult`.
    [lidarr, ["unknown", "successful", "unsuccessful"]],
  ),
  // A setting's privacy, and an indexer's.
  privacy: vocabulary(
    [earlier, ["normal", "password", "apiKey", "userName", "public", "private", "semiPrivate"]],
    // `PrivacyLevel`.
    [lidarr, ["normal", "password", "apiKey", "userName"]],
  ),
  syncLevel: vocabulary([earlier, ["disabled", "addOnly", "fullSync"]]),
  listType: vocabulary(
    [earlier, ["program", "plex", "trakt", "simkl", "other", "advanced"]],
    // `ImportListType`.
    [lidarr, ["program", "spotify", "lastFm", "other", "advanced"]],
  ),
  shouldMonitor: vocabulary(
    [
      earlier,
      [
        "unknown",
        "none",
        "all",
        "future",
        "missing",
        "existing",
        "firstSeason",
        "lastSeason",
        "latestSeason",
        "pilot",
        "recent",
        "monitorSpecials",
        "unmonitorSpecials",
        "skip",
      ],
    ],
    // `ImportListMonitorType`.
    [lidarr, ["none", "specificAlbum", "entireArtist"]],
  ),
  releaseType: vocabulary([earlier, ["unknown", "singleEpisode", "multiEpisode", "seasonPack"]]),
  grabMethod: vocabulary([earlier, ["Proxy", "Redirect"]]),
  queryType: vocabulary([earlier, ["search", "tvsearch", "movie", "music", "book"]]),
  sourceType: vocabulary([earlier, ["tmdb", "mappings", "user", "indexer"]]),
  type: vocabulary(
    [
      earlier,
      [
        // A health check, a rejection, and a rating.
        "ok",
        "notice",
        "warning",
        "error",
        "permanent",
        "temporary",
        "user",
        "critic",
        // A provider setting's input.
        "textbox",
        "textarea",
        "select",
        "password",
        "checkbox",
        "number",
        "path",
        "filePath",
        "url",
        "tag",
        "tagSelect",
        "captcha",
        "action",
        "device",
        "oAuth",
        "keyValueList",
        "info",
      ],
    ],
    // A health check, `HealthCheckResult`; a rejection, `RejectionType`; and a
    // provider's message, the rest of `ProviderMessageType`.
    [lidarr, ["ok", "notice", "warning", "error", "permanent", "temporary", "info"]],
    // A provider setting's input: `FieldType`, first letter lowered by `SchemaBuilder`.
    [
      lidarr,
      [
        "textbox",
        "number",
        "password",
        "checkbox",
        "select",
        "path",
        "filePath",
        "tag",
        "action",
        "url",
        "captcha",
        "oAuth",
        "device",
        "playlist",
        "tagSelect",
        "rootFolder",
        "qualityProfile",
        "metadataProfile",
        "artistTag",
        "keyValueList",
      ],
    ],
  ),
  scanType: vocabulary([earlier, ["Progressive", "Interlaced", "MBAFF", "PAFF"]]),
  indexerFlags: vocabulary(
    [
      earlier,
      [
        "freeleech",
        "halfleech",
        "doubleUpload",
        "internal",
        "scene",
        "freeleech75",
        "freeleech25",
        "nuked",
        "G_Freeleech",
        "G_Halfleech",
        "G_DoubleUpload",
        "PTP_Golden",
        "PTP_Approved",
        "HDB_Internal",
        "AHD_Internal",
        "G_Scene",
        "G_Freeleech75",
        "G_Freeleech25",
        "AHD_UserRelease",
      ],
    ],
    // One `IndexerFlags` flag by its name, as `EntityHistoryService` writes it
    // into an event's data; a combination of flags is not listed.
    [
      lidarr,
      ["Freeleech", "Halfleech", "DoubleUpload", "Internal", "Scene", "Freeleech75", "Freeleech25"],
    ],
  ),
  // An album's type, the names of `PrimaryAlbumType`, and its other types,
  // the names of `SecondaryAlbumType`.
  albumType: vocabulary([lidarr, ["Album", "EP", "Single", "Broadcast", "Other"]]),
  secondaryTypes: vocabulary([
    lidarr,
    [
      "Studio",
      "Compilation",
      "Soundtrack",
      "Spokenword",
      "Interview",
      "Audiobook",
      "Live",
      "Remix",
      "DJ-mix",
      "Mixtape/Street",
      "Demo",
      "Audio drama",
    ],
  ]),
  // What an artist's add, and a root folder's defaults, monitor: `MonitorTypes`.
  monitor: vocabulary([
    lidarr,
    ["all", "future", "missing", "existing", "latest", "first", "none", "unknown"],
  ]),
  defaultMonitorOption: vocabulary([
    lidarr,
    ["all", "future", "missing", "existing", "latest", "first", "none", "unknown"],
  ]),
  // `NewItemMonitorTypes`.
  defaultNewItemMonitorOption: vocabulary([lidarr, ["all", "none", "new"]]),
  // How an album was added: `AlbumAddType`.
  addType: vocabulary([lidarr, ["automatic", "manual"]]),
  // A command's priority: `CommandPriority`.
  priority: vocabulary([lidarr, ["normal", "high", "low"]]),
  // A provider setting that is hidden: `HiddenType`, first letter lowered by `SchemaBuilder`.
  hidden: vocabulary([lidarr, ["hidden", "hiddenIfNotSet"]]),
};

/** The sources a quality is recorded from; a Lidarr quality has none. */
const qualitySources = vocabulary([
  earlier,
  [
    "unknown",
    "television",
    "televisionRaw",
    "web",
    "webRip",
    "dvd",
    "bluray",
    "blurayRaw",
    "cam",
    "telesync",
    "telecine",
    "workprint",
    "dvdscr",
    // Radarr's words for some of the same.
    "tv",
    "webdl",
    "webrip",
  ],
]);

/** Each application's own name, structural only in a body it recorded. */
const applicationNames = vocabulary(
  [earlier, ["Sonarr", "Radarr", "Prowlarr"]],
  // The name `SystemController` reports, `BuildInfo.AppName`.
  [lidarr, ["Lidarr"]],
);

/**
 * The health checks the applications run, by the class each is reported
 * under; a check outside this list is text.
 */
const healthChecks = vocabulary(
  [
    earlier,
    [
      "ApiKeyValidationCheck",
      "AppDataLocationCheck",
      "ApplicationLongTermStatusCheck",
      "ApplicationStatusCheck",
      "DotnetVersionCheck",
      "DownloadClientCheck",
      "DownloadClientRemovesCompletedDownloadsCheck",
      "DownloadClientRootFolderCheck",
      "DownloadClientSortingCheck",
      "DownloadClientStatusCheck",
      "ImportListRootFolderCheck",
      "ImportListStatusCheck",
      "ImportMechanismCheck",
      "IndexerDownloadClientCheck",
      "IndexerJackettAllCheck",
      "IndexerLongTermStatusCheck",
      "IndexerNoDefinitionCheck",
      "IndexerProxyStatusCheck",
      "IndexerRssCheck",
      "IndexerSearchCheck",
      "IndexerStatusCheck",
      "IndexerVIPCheck",
      "MountCheck",
      "NotificationStatusCheck",
      "OutdatedDefinitionCheck",
      "PackageGlobalMessageCheck",
      "ProxyCheck",
      "RecyclingBinCheck",
      "RemotePathMappingCheck",
      "RemovedMovieCheck",
      "RemovedSeriesCheck",
      "RootFolderCheck",
      "SystemTimeCheck",
      "UpdateCheck",
    ],
  ],
  // Every `HealthCheckBase` class Lidarr registers but one: `RedactedGazelleCheck`
  // runs only for that tracker's indexer, so reporting it says which tracker an
  // operator uses, and it is neutralized as text.
  [
    lidarr,
    [
      "AllowedHostsCheck",
      "ApiKeyValidationCheck",
      "AppDataLocationCheck",
      "DownloadClientCheck",
      "DownloadClientRemovesCompletedDownloadsCheck",
      "DownloadClientRootFolderCheck",
      "DownloadClientSortingCheck",
      "DownloadClientStatusCheck",
      "FpcalcCheck",
      "ImportListRootFolderCheck",
      "ImportListStatusCheck",
      "ImportMechanismCheck",
      "IndexerDownloadClientCheck",
      "IndexerJackettAllCheck",
      "IndexerLongTermStatusCheck",
      "IndexerRssCheck",
      "IndexerSearchCheck",
      "IndexerStatusCheck",
      "MountCheck",
      "NotificationStatusCheck",
      "PackageGlobalMessageCheck",
      "PluginCheck",
      "ProxyCheck",
      "RecyclingBinCheck",
      "RemotePathMappingCheck",
      "RemovedArtistCheck",
      "RootFolderCheck",
      "ServerSideNotificationService",
      "SystemTimeCheck",
      "UpdateCheck",
    ],
  ],
);

/** The commands the applications run, by name; a command's display name is its name spaced. */
const commandNames = vocabulary(
  [
    earlier,
    [
      "ApplicationCheckUpdate",
      "ApplicationIndexerSync",
      "ApplicationUpdate",
      "Backup",
      "CheckHealth",
      "CleanUpRecycleBin",
      "ClearBlocklist",
      "ClearLog",
      "CutoffUnmetEpisodeSearch",
      "CutoffUnmetMoviesSearch",
      "DeleteLogFiles",
      "DeleteUpdateLogFiles",
      "DownloadedEpisodesScan",
      "DownloadedMoviesScan",
      "EpisodeSearch",
      "Housekeeping",
      "ImportListSync",
      "IndexerDefinitionUpdate",
      "ManualImport",
      "MessagingCleanup",
      "MissingEpisodeSearch",
      "MissingMoviesSearch",
      "MoveMovie",
      "MoveSeries",
      "MoviesSearch",
      "ProcessMonitoredDownloads",
      "RefreshCollections",
      "RefreshMonitoredDownloads",
      "RefreshMovie",
      "RefreshSeries",
      "RenameFiles",
      "RenameMovie",
      "RenameSeries",
      "ResetApiKey",
      "RssSync",
      "SeasonSearch",
      "SeriesSearch",
    ],
  ],
  // Every `Command` class Lidarr ships, by the name `Command` gives it: its class
  // name without `Command`.
  [
    lidarr,
    [
      "AlbumSearch",
      "ApplicationUpdate",
      "ApplicationUpdateCheck",
      "ArtistSearch",
      "Backup",
      "BulkMoveArtist",
      "BulkRefreshArtist",
      "CheckForFinishedDownload",
      "CheckHealth",
      "CleanUpRecycleBin",
      "ClearBlocklist",
      "ClearLog",
      "CutoffUnmetAlbumSearch",
      "DeleteLogFiles",
      "DeleteUpdateLogFiles",
      "DownloadedAlbumsScan",
      "Housekeeping",
      "ImportListSync",
      "InstallPlugin",
      "ManualImport",
      "MessagingCleanup",
      "MissingAlbumSearch",
      "MoveArtist",
      "ProcessMonitoredDownloads",
      "RefreshAlbum",
      "RefreshArtist",
      "RefreshMonitoredDownloads",
      "RenameArtist",
      "RenameFiles",
      "RescanFolders",
      "ResetApiKey",
      "ResetQualityDefinitions",
      "Restart",
      "RetagArtist",
      "RetagFiles",
      "RssSync",
      "Shutdown",
      "Test",
      "UninstallPlugin",
      "Unknown",
    ],
  ],
);

/** The fields a page is sorted by, as this server asks for them and the recorded pages echo them. */
const sortKeys = vocabulary(
  [earlier, ["airDateUtc", "date", "id", "sortTitle", "timeleft"]],
  // The keys Lidarr's paged routes sort by when asked for none, which they
  // echo: `date` (`HistoryController`, `BlocklistController`), `releaseDate`
  // (`MissingController`), and `timeleft` (`QueueController`).
  [lidarr, ["date", "releaseDate", "timeleft"]],
);

/**
 * The names Lidarr's `indexerflag` route lists, each beside its lowercase:
 * `IndexerFlags`, which `IndexerFlagController` lists by name.
 */
const indexerFlagNames = vocabulary([
  lidarr,
  ["Freeleech", "Halfleech", "DoubleUpload", "Internal", "Scene", "Freeleech75", "Freeleech25"],
]);

/**
 * The names a metadata profile's album types and release statuses carry:
 * `PrimaryAlbumType` and `SecondaryAlbumType`, both under `albumType`, and
 * `ReleaseStatus`.
 */
const albumTypeNames = vocabulary([
  lidarr,
  [
    "Album",
    "EP",
    "Single",
    "Broadcast",
    "Other",
    "Studio",
    "Compilation",
    "Soundtrack",
    "Spokenword",
    "Interview",
    "Audiobook",
    "Live",
    "Remix",
    "DJ-mix",
    "Mixtape/Street",
    "Demo",
    "Audio drama",
  ],
]);

const releaseStatusNames = vocabulary([
  lidarr,
  ["Official", "Promotion", "Bootleg", "Pseudo-Release"],
]);

/** A delay profile's protocol items, by the names `DelayProfile` gives its two built-ins. */
const delayProtocolNames = vocabulary([lidarr, ["Usenet", "Torrent"]]);

/** A command's display name: its name, spaced before each capital. */
const displayNameOf = (name) => name.replace(/(?<=[a-z0-9])(?=[A-Z])/gu, " ");

const commandOf = (parent) => (typeof parent.name === "string" ? parent.name : parent.body?.name);

/** Whether an object is a provider's settings descriptor rather than anything named `fields`. */
const isDescriptor = (parent, container) =>
  (container === "fields" || container === "selectOptions") &&
  typeof parent.name === "string" &&
  ("order" in parent || "type" in parent || "value" in parent);

/**
 * The provider vocabulary each application ships: its implementations, with
 * the display names and contracts each is published under, and the text its
 * settings schemas describe them with.
 */
const providersByApplication = new Map(
  fixtureApplications.map((application) => {
    const published = providerVocabularies.filter(({ applications }) =>
      applications.includes(application),
    );
    const implementations = Object.assign(
      {},
      ...published.map(({ implementations }) => implementations),
    );
    const descriptors = {};
    for (const { descriptorText } of published) {
      for (const [key, values] of Object.entries(descriptorText)) {
        descriptors[key] = new Set([...(descriptors[key] ?? []), ...values]);
      }
    }
    return [
      application,
      {
        implementations,
        names: new Set(Object.values(implementations).flatMap((entry) => entry.names)),
        contracts: new Set(Object.values(implementations).flatMap((entry) => entry.contracts)),
        descriptors,
      },
    ];
  }),
);

/** An application's provider vocabulary, or an empty one for a body no application is named for. */
const providersOf = (application) =>
  providersByApplication.get(application) ?? {
    implementations: {},
    names: new Set(),
    contracts: new Set(),
    descriptors: {},
  };

/**
 * The display names or contracts one implementation is published under by
 * the body's application, or any of that application's when none is named.
 */
const publishedFor = (parent, property, application) => {
  const providers = providersOf(application);
  const entry =
    typeof parent.implementation === "string" &&
    Object.hasOwn(providers.implementations, parent.implementation)
      ? providers.implementations[parent.implementation]
      : undefined;
  return entry === undefined ? providers[property] : new Set(entry[property]);
};

/**
 * What is structural, recognized positively by its exact value; every other
 * string a body holds is identifying.
 *
 * No rule is a pattern. Each rule names the keys it covers, the context it
 * applies in where a key means several things, the closed set of values it
 * accepts — from the applications' API enumerations, their provider schemas,
 * their built-in definitions, or this server's own requests — and which kind
 * of structure it is (`enum`, `product`, `quality`, `descriptor`, or
 * `vocabulary`). Every set is keyed by the applications that ship its words,
 * and a rule accepts a word only for the application the body is recorded
 * from. Only a value's form decides for numbers, flags, whole dates,
 * durations, the empty string, and the applications' masked secret; see
 * {@link isStructuralShape}. A value no rule lists is text: neutralized at
 * capture and refused by the screen, so a field or a word an upstream adds
 * later fails closed until it is listed here.
 *
 * Every rule also states a `probe`: where a value it judges sits, so the
 * contract test can put a title-like value there and show the rule refuses
 * it. A rule added without one fails that test.
 */
export const structuralRules = [
  ...Object.entries(enumerations).map(([key, words]) => ({
    why: "enum",
    keys: [key],
    accept: (value, _parent, _key, application) => words.has(value, application),
    probe: () => ({ parent: {} }),
  })),
  {
    why: "enum",
    // A quality's source, a health check by its class, or an application.
    keys: ["source"],
    accept: (value, _parent, _key, application) =>
      qualitySources.has(value, application) ||
      applicationNames.has(value, application) ||
      healthChecks.has(value, application),
    probe: () => ({ parent: {} }),
  },
  {
    why: "enum",
    keys: ["sortKey"],
    accept: (value, _parent, _key, application) => sortKeys.has(value, application),
    probe: () => ({ parent: {} }),
  },
  {
    why: "product",
    keys: ["implementation"],
    accept: (value, _parent, _key, application) =>
      Object.hasOwn(providersOf(application).implementations, value),
    probe: () => ({ parent: {} }),
  },
  {
    why: "product",
    keys: ["implementationName"],
    accept: (value, parent, _key, application) =>
      publishedFor(parent, "names", application).has(value),
    probe: () => ({ parent: { implementation: "Newznab" } }),
  },
  {
    why: "product",
    keys: ["configContract"],
    accept: (value, parent, _key, application) =>
      publishedFor(parent, "contracts", application).has(value),
    probe: () => ({ parent: { implementation: "Newznab" } }),
  },
  {
    why: "product",
    keys: ["appName"],
    accept: (value, _parent, _key, application) => applicationNames.has(value, application),
    probe: () => ({ parent: {} }),
  },
  {
    why: "product",
    keys: ["videoCodec", "audioCodec"],
    accept: (value, _parent, _key, application) => codecVocabulary.has(value, application),
    probe: () => ({ parent: {}, container: "mediaInfo" }),
  },
  {
    why: "product",
    // What a fixture says about itself.
    keys: ["application"],
    when: (_parent, container) => container === "metadata",
    // Only the application the body is labelled with.
    accept: (value, _parent, _key, application) =>
      fixtureApplications.includes(value) && value === application,
    probe: () => ({ parent: {}, container: "metadata" }),
  },
  {
    why: "product",
    keys: ["capturedBy"],
    when: (_parent, container) => container === "metadata",
    accept: (value) => value === capturedBy,
    probe: () => ({ parent: {}, container: "metadata" }),
  },
  {
    why: "product",
    keys: ["apiVersion"],
    when: (_parent, container) => container === "metadata",
    accept: (value, _parent, _key, application) => apiVersions.has(value, application),
    probe: () => ({ parent: {}, container: "metadata" }),
  },
  {
    why: "enum",
    // A command, named in its own record or in the body of one.
    keys: ["name"],
    when: (parent, container) =>
      container === "body" || "commandName" in parent || "isLongRunning" in parent,
    accept: (value, _parent, _key, application) => commandNames.has(value, application),
    probe: () => ({ parent: { isLongRunning: false } }),
  },
  {
    why: "enum",
    keys: ["commandName"],
    accept: (value, parent, _key, application) => {
      const name = commandOf(parent);
      return (
        typeof name === "string" &&
        commandNames.has(name, application) &&
        value === displayNameOf(name)
      );
    },
    probe: (value) => ({ parent: { name: value.replaceAll(" ", "") } }),
  },
  {
    why: "quality",
    keys: ["name"],
    when: (_parent, container) => container === "quality",
    accept: (value, _parent, _key, application) => qualityVocabulary.has(value, application),
    probe: () => ({ parent: {}, container: "quality" }),
  },
  {
    why: "quality",
    // A quality definition is titled by its quality's own name until an
    // operator renames it; only a rename is theirs.
    keys: ["title"],
    when: (parent) => isRecord(parent.quality) && parent.quality.name === parent.title,
    accept: (value, _parent, _key, application) => qualityVocabulary.has(value, application),
    probe: (value) => ({ parent: { quality: { id: 1, name: value } } }),
  },
  {
    why: "descriptor",
    keys: [
      "name",
      "label",
      "helpText",
      "helpTextWarning",
      "section",
      "unit",
      "hint",
      "placeholder",
    ],
    when: (parent, container) => container === "fields" && isDescriptor(parent, container),
    accept: (value, _parent, key, application) =>
      providersOf(application).descriptors[key]?.has(value) === true,
    probe: () => ({ parent: { order: 0, name: "apiKey" }, container: "fields" }),
  },
  {
    why: "descriptor",
    keys: ["name", "hint"],
    when: (parent, container) => container === "selectOptions" && isDescriptor(parent, container),
    accept: (value, _parent, key, application) =>
      providersOf(application).descriptors[key === "name" ? "optionName" : "optionHint"]?.has(
        value,
      ) === true,
    probe: () => ({ parent: { value: 0, name: "example" }, container: "selectOptions" }),
  },
  {
    why: "vocabulary",
    // The application's own list of languages, or of indexer flags, which
    // configures nothing.
    keys: ["name"],
    when: (parent) => "nameLower" in parent,
    accept: (value, _parent, _key, application) =>
      languageVocabulary.has(value, application) || indexerFlagNames.has(value, application),
    probe: () => ({ parent: { nameLower: "english" } }),
  },
  {
    why: "vocabulary",
    keys: ["nameLower"],
    accept: (value, parent, _key, application) =>
      (languageVocabulary.has(parent.name, application) ||
        indexerFlagNames.has(parent.name, application)) &&
      value === parent.name.toLowerCase(),
    probe: () => ({ parent: { name: "English" } }),
  },
  {
    why: "vocabulary",
    // A metadata profile's album types and release statuses, each named
    // inside the item that allows it.
    keys: ["name"],
    when: (_parent, container) => container === "albumType",
    accept: (value, _parent, _key, application) => albumTypeNames.has(value, application),
    probe: () => ({ parent: { id: 0 }, container: "albumType" }),
  },
  {
    why: "vocabulary",
    keys: ["name"],
    when: (_parent, container) => container === "releaseStatus",
    accept: (value, _parent, _key, application) => releaseStatusNames.has(value, application),
    probe: () => ({ parent: { id: 0 }, container: "releaseStatus" }),
  },
  {
    why: "vocabulary",
    // A delay profile's item for one protocol.
    keys: ["name"],
    when: (parent) => "delay" in parent && "allowed" in parent,
    accept: (value, _parent, _key, application) => delayProtocolNames.has(value, application),
    probe: () => ({ parent: { delay: 0, allowed: true } }),
  },
];

/**
 * The text a fact allows among its descendants, by key and keyed by the
 * applications that write it: a rating's kind. A Lidarr rating is only a
 * vote count and a value (`Ratings`), so it allows no text.
 */
const factTextAllowed = { ratings: { type: vocabulary([earlier, ["user", "critic"]]) } };

/** The API version each application is read through, as the Architecture spec records it. */
const apiVersions = vocabulary([["sonarr", "radarr"], ["v3"]], [["prowlarr", "lidarr"], ["v1"]]);

/** The shipped language list, for the test that holds it to the recorded routes. */
export const shippedLanguages = languageVocabulary.groups.flatMap(([, words]) => words);

/**
 * Every closed list a structural rule consults, by name, as the groups of
 * words it lists and the applications each group is listed for, for the test
 * that no word is listed twice for one application in one list.
 */
export const listedVocabularies = {
  ...Object.fromEntries(
    Object.entries(enumerations).map(([key, words]) => [`enum ${key}`, words.groups]),
  ),
  genre: genreVocabulary.groups,
  certification: certificationVocabulary.groups,
  profile: profileVocabulary.groups,
  profileGroup: profileGroupVocabulary.groups,
  quality: qualityVocabulary.groups,
  language: languageVocabulary.groups,
  codec: codecVocabulary.groups,
  qualitySource: qualitySources.groups,
  application: applicationNames.groups,
  healthCheck: healthChecks.groups,
  command: commandNames.groups,
  sortKey: sortKeys.groups,
  indexerFlagName: indexerFlagNames.groups,
  albumTypeName: albumTypeNames.groups,
  releaseStatusName: releaseStatusNames.groups,
  delayProtocolName: delayProtocolNames.groups,
  apiVersion: apiVersions.groups,
  "fact ratings type": factTextAllowed.ratings.type.groups,
  implementation: providerVocabularies.map(({ applications, implementations }) => [
    applications,
    Object.keys(implementations),
  ]),
  ...Object.fromEntries(
    [
      ...new Set(providerVocabularies.flatMap(({ descriptorText }) => Object.keys(descriptorText))),
    ].map((key) => [
      `descriptor ${key}`,
      providerVocabularies.map(({ applications, descriptorText }) => [
        applications,
        descriptorText[key] ?? [],
      ]),
    ]),
  ),
};

const structuralRulesByKey = new Map();
for (const rule of structuralRules) {
  for (const key of rule.keys) {
    structuralRulesByKey.set(key, [...(structuralRulesByKey.get(key) ?? []), rule]);
  }
}

/** How large the structural allowlist is: its rules, and the keys they cover. */
export const structuralAllowlistSize = {
  rules: structuralRules.length,
  keys: structuralRulesByKey.size,
};

/**
 * Text whose form says what it is rather than whom it is about, and the only
 * text recognized by form: a number (a version's dotted numbers and a media
 * file's dimensions included), a flag, a whole date or date-time, a duration,
 * the empty string, or the applications' stand-in for a set secret.
 */
function isStructuralShape(value) {
  return (
    value === "" ||
    /^-?\d+(?:\.\d+)?$/u.test(value) ||
    /^\d+(?:\.\d+){2,3}$/u.test(value) ||
    /^\d{2,5}x\d{2,5}$/u.test(value) ||
    /^(?:true|false)$/iu.test(value) ||
    /^\*+$/u.test(value) ||
    /^(?:\d+\.)?\d{1,3}:\d{2}(?::\d{2})?(?:\.\d+)?$/u.test(value) ||
    datePrefixPattern.test(value)
  );
}

/**
 * How one value a body holds is treated: as the identifying field its key
 * names, as structure a rule recognizes for the application the body is
 * recorded from, or, failing both, as identifying text — the default for
 * every string, and for every word when no application is named.
 */
export function classifyValue(key, parent, container, value, application = undefined) {
  const field = identifyingFieldOf(key, parent, container);
  if (field !== undefined) {
    // One item of a list field is that list's element. A fact never reaches
    // here: its context is carried to every descendant instead.
    if (typeof value === "string" && Object.hasOwn(elementFields, field)) {
      return elementFields[field];
    }
    return field;
  }
  // A music file's audio as Lidarr formats it, `320 kbps` or `44.1kHz`, is
  // text whatever its shape; a number in the same place is a measure, as the
  // raw numbers a file's tags hold are.
  if (typeof value === "string" && isFormattedAudio(key, parent, container)) {
    return "text";
  }
  if (typeof value !== "string" || (isStructuralShape(value) && !isWordOnly(key, parent))) {
    return undefined;
  }
  const rules = structuralRulesByKey.get(key) ?? [];
  const recognized = rules.some(
    (rule) =>
      (rule.when === undefined || rule.when(parent, container)) &&
      rule.accept(value, parent, key, application),
  );
  return recognized ? undefined : "text";
}

/**
 * Every application a structural rule recognizes one string for, where it
 * sits; empty for a string no rule lists, a shape, or a named field's value.
 */
export function structuralApplicationsOf(key, parent, container, value) {
  return fixtureApplications.filter((application) =>
    isListedWord(key, parent, container, value, application),
  );
}

/**
 * Whether one string is a word a structural rule lists, for the application
 * the body is recorded from, where it sits: an exact member of a closed set,
 * not a shape and not a named field's value.
 */
export function isListedWord(key, parent, container, value, application) {
  return (
    typeof value === "string" &&
    !isStructuralShape(value) &&
    identifyingFieldOf(key, parent, container) === undefined &&
    classifyValue(key, parent, container, value, application) === undefined
  );
}

/**
 * Whether a named field's own check covers a value as it is, so the value
 * needs no further judgment: text or a number where a text or id field
 * belongs, a number where a fact is one, a time where an air time belongs, or
 * a list of strings where a list field belongs (its direct items only).
 * Anything else — a record, a list where a string belongs, a string where a
 * number belongs — is judged leaf by leaf instead, so a field's name is never
 * taken for proof that what it holds was neutralized.
 */
export function coversValue(field, value) {
  if (field === undefined || value === null || value === undefined) {
    return false;
  }
  if (Object.hasOwn(elementFields, field)) {
    return Array.isArray(value) && value.every((item) => !Array.isArray(item));
  }
  if (factFields.has(field)) {
    return false;
  }
  return typeof value === "string" || typeof value === "number";
}

/** Every key a field is named by, for the test that probes each one. */
export const identifyingFieldKeys = Object.keys(fieldsByKey);

/**
 * Every key a fact is named by, and whether a newer fixture's value can be
 * verified as neutral (`value`) or only trusted through its provenance
 * (`provenance`), for the test that probes each one.
 */
export const factFieldKeys = Object.entries(fieldsByKey)
  .filter(([, field]) => factFields.has(field))
  .map(([key, field]) => ({
    key,
    field,
    verified: field === "byteCount" ? "provenance" : "value",
  }));

/**
 * Where each field named by its context rather than its key sits, for the
 * same test: a value placed under `key`, in an object holding `parent`'s
 * fields, under `container`.
 */
export const contextualFieldProbes = [
  { field: "service", key: "name", parent: { implementation: "Newznab" } },
  { field: "service", key: "name", parent: { appProfileId: 1 } },
  { field: "formatName", key: "name", parent: { specifications: [] } },
  { field: "formatName", key: "name", parent: { format: 1, score: 0 } },
  { field: "formatName", key: "name", parent: { id: 1 }, container: "customFormats" },
  {
    field: "formatName",
    key: "name",
    parent: { implementation: "SizeSpecification", negate: false },
  },
  { field: "profileName", key: "name", parent: { items: [], cutoff: 1 } },
  { field: "profileName", key: "name", parent: { enableRss: true } },
  { field: "profileGroup", key: "name", parent: { id: 1001, allowed: true, items: [] } },
  { field: "path", key: "name", parent: { folderName: "example-1" } },
  { field: "tagLabel", key: "label", parent: { id: 1 } },
  { field: "diskLabel", key: "label", parent: { freeSpace: 1 } },
  { field: "artwork", key: "url", parent: { coverType: "poster" } },
  { field: "artwork", key: "remoteUrl", parent: { coverType: "poster" } },
  { field: "message", key: "reason", parent: { type: "permanent" }, container: "rejections" },
  { field: "profileName", key: "name", parent: { primaryAlbumTypes: [] } },
  { field: "text", key: "url", parent: { name: "" }, container: "links" },
  { field: "text", key: "name", parent: { url: "" }, container: "links" },
  { field: "text", key: "name", parent: { images: [] }, container: "members" },
  { field: "texts", key: "label", parent: { foreignReleaseId: "" } },
  { field: "text", key: "label", parent: { year: 0 }, container: "audioTags" },
  { field: "text", key: "format", parent: { foreignReleaseId: "" } },
  { field: "text", key: "audioBitRate", parent: { audioCodec: "" }, container: "mediaInfo" },
  { field: "text", key: "audioBits", parent: { audioCodec: "" }, container: "mediaInfo" },
  { field: "text", key: "audioSampleRate", parent: { audioCodec: "" }, container: "mediaInfo" },
  { field: "text", key: "extension", parent: { coverType: "cover" } },
  { field: "texts", key: "required", parent: { indexerId: 0, enabled: true } },
  { field: "texts", key: "ignored", parent: { indexerId: 0, enabled: true } },
  { field: "path", key: "name", parent: { albumReleaseId: 0 } },
  { field: "text", key: "name", parent: { defaultQualityProfileId: 0 } },
  { field: "text", key: "name", parent: { bypassIfHighestQuality: false } },
];

/**
 * Where each fact named by its context rather than its key sits, for the
 * test that probes every fact: a track's, an album's, and a release's
 * duration, and the duration a file's tags hold.
 */
export const contextualFactProbes = [
  { field: "duration", key: "duration", parent: { foreignTrackId: "" } },
  { field: "duration", key: "duration", parent: { foreignRecordingId: "" } },
  { field: "duration", key: "duration", parent: { foreignAlbumId: "" } },
  { field: "duration", key: "duration", parent: { foreignReleaseId: "" } },
  { field: "duration", key: "duration", parent: {}, container: "audioTags" },
];

/** The legacy values one recorded fixture may hold, by field. */
export function legacyStandInsFor(relativePath) {
  return legacyStandIns[relativePath];
}

/**
 * How far a capture moves its dates: about two centuries and up to ten years
 * more, so a shifted date reads as synthetic at a glance and any date a
 * library holds lands after {@link earliestShiftedYear}.
 */
const minimumDayOffset = 80_000;
const dayOffsetSpread = 3_653;

/** No shifted date falls before this year, and no unshifted one a library holds after it. */
export const earliestShiftedYear = 2100;

/**
 * A whole date, or a whole date and time, that a capture moves; the time and
 * zone are kept as written. Text that merely starts with a date is text.
 */
export const datePrefixPattern =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u;

/** The runtime and air time every captured title is given. */
const standInRuntimeMinutes = 30;
const standInAirTime = "20:00";

/**
 * The stand-ins one capture writes.
 *
 * Each distinct original value of one field gets its own stand-in, the same
 * every time it recurs within the capture. Nothing of the original survives
 * in a stand-in, which is an ordinal; a path keeps its depth, whether it is
 * absolute, and its last segment's media extension, segment by segment, so a
 * file still sits inside the folder it sat in. Every date moves by one offset
 * of whole days, and every byte count is scaled by one factor, both chosen at
 * random for the capture and recorded nowhere. A word a shared vocabulary
 * lists for the application the body is recorded from, `options.application`,
 * keeps its own name.
 */
export function createIdentifyingNeutralizer(options = {}) {
  const { application } = options;
  const assigned = new Map();
  const dayOffset = options.dayOffset ?? minimumDayOffset + randomInt(0, dayOffsetSpread);
  // At least a tenth larger, so a scaled count never rounds back to the original.
  const sizeFactor = options.sizeFactor ?? randomInt(1_100, 2_000) / 1_000;

  const ordinalFor = (field, value) => {
    let byValue = assigned.get(field);
    if (byValue === undefined) {
      byValue = new Map();
      assigned.set(field, byValue);
    }
    const key = JSON.stringify(value);
    let ordinal = byValue.get(key);
    if (ordinal === undefined) {
      ordinal = byValue.size + 1;
      const limit = maxStandInOrdinals[field] ?? maxStandInOrdinal;
      if (ordinal > limit) {
        throw new Error(`More than ${limit} distinct values of ${field} in one capture`);
      }
      byValue.set(key, ordinal);
    }
    return ordinal;
  };

  const shiftDate = (value) => {
    const match = typeof value === "string" ? datePrefixPattern.exec(value) : null;
    if (match === null) {
      return undefined;
    }
    // The applications' stand-in for no date at all is not one to move.
    if (match[1] === "0001") {
      return value;
    }
    const day = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    const moved = new Date(day + dayOffset * 86_400_000).toISOString().slice(0, 10);
    return `${moved}${value.slice(10)}`;
  };

  const path = (value) => {
    const absolute = /^(?:[\\/]|[a-z]:[\\/])/iu.test(value);
    const segments = value
      .replace(/^[a-z]:/iu, "")
      .split(/[\\/]+/u)
      .filter(Boolean);
    const mapped = segments.map((segment, index) => {
      const extension =
        index === segments.length - 1 ? (keptExtensions.exec(segment)?.[0] ?? "") : "";
      const stem = extension === "" ? segment : segment.slice(0, -extension.length);
      return `example-${ordinalFor("pathSegment", stem)}${extension.toLowerCase()}`;
    });
    return absolute ? ["/media/example", ...mapped].join("/") : mapped.join("/");
  };

  const text = (field, value) => {
    // A download's id and a MusicBrainz id are the same id whatever their case.
    const n = ordinalFor(
      field,
      field === "downloadId" || field === "musicBrainzId" ? String(value).toLowerCase() : value,
    );
    if (field.startsWith("externalId:")) {
      const id = externalIdBases[field.slice("externalId:".length)] + n;
      return typeof value === "number" ? id : String(id);
    }
    switch (field) {
      case "title":
        return `Example Title ${n}`;
      case "sortTitle":
        return `example title ${n}`;
      case "cleanTitle":
        return `exampletitle${n}`;
      case "titleSlug":
        return `example-title-${n}`;
      case "overview":
        return overviewStandIn;
      case "network":
        return `Example Network ${n}`;
      case "studio":
        return `Example Studio ${n}`;
      case "certification":
        return `Example Certification ${n}`;
      case "service":
        return `Example Service ${n}`;
      case "downloadId":
        return `example-download-${n}`;
      case "imdbId":
        return `tt${String(n).padStart(7, "0")}`;
      case "catalogId":
        return typeof value === "number" ? catalogIdBase + n : `example-catalog-${n}`;
      case "musicBrainzId":
        return `${musicBrainzIdPrefix}${String(n).padStart(12, "0")}`;
      case "trailer":
        return `example-trailer-${n}`;
      case "artwork":
        return `/media/example/artwork-${n}`;
      case "query":
        return `example query ${n}`;
      case "guid":
        return `example-guid-${n}`;
      case "definition":
        return `example-definition-${n}`;
      case "indexerUrl":
        return `example-indexer-url-${n}`;
      case "releaseGroup":
        return `EXAMPLEGRP${n}`;
      case "message":
        return `Example message ${n}`;
      case "formatName":
        return `Example Format ${n}`;
      case "profileName":
        return `Example Profile ${n}`;
      case "tagLabel":
        return `example-tag-${n}`;
      case "diskLabel":
        return `Example Disk ${n}`;
      case "genre":
        return `Example Genre ${n}`;
      case "profileGroup":
        return `Example Group ${n}`;
      case "text":
        return `Example text ${n}`;
      default:
        throw new Error(`No stand-in is defined for ${field}`);
    }
  };

  const neutralize = (field, value) => {
    if (isUnset(value)) {
      return value;
    }
    const element = elementFields[field];
    if (element !== undefined) {
      // A rejection may be an object; the caller screens its reason as a field.
      return Array.isArray(value)
        ? value.map((item) => (isRecord(item) ? item : neutralize(element, item)))
        : value;
    }
    switch (field) {
      case "profileName":
        // A profile the application created on install keeps its own name.
        return typeof value === "string" && profileVocabulary.has(value, application)
          ? value
          : text(field, value);
      case "profileGroup":
        return typeof value === "string" && profileGroupVocabulary.has(value, application)
          ? value
          : text(field, value);
      case "text":
        // A text stand-in this capture already wrote stays.
        if (isNeutralIdentifyingValue("text", value)) {
          return value;
        }
        // A number where text belongs says nothing a fixture needs but its type.
        if (typeof value === "number") {
          return 0;
        }
        // Unrecognized text keeps the one shape code may read from it: a path.
        return typeof value === "string" && /^(?:[\\/]|[a-z]:[\\/])/iu.test(value)
          ? path(value)
          : text(field, value);
      case "mediaRunTime":
        return typeof value === "string" ? "30:00" : value;
      case "mediaLanguages":
        return typeof value === "string" ? "und" : value;
      case "path":
        return typeof value === "string" ? path(value) : value;
      default:
        // Any other shape is judged leaf by leaf by the caller.
        return typeof value === "string" || typeof value === "number" ? text(field, value) : value;
    }
  };

  /**
   * One leaf under a fact, at any depth and under any key, in the fact's
   * neutral form and in its own type: a number or a number written as text
   * becomes the fact's neutral number — a year shifted, a runtime the stand-in,
   * a byte count scaled, anything else zero — any text under a language becomes
   * an example language, an air time the stand-in, a duration zero time, a
   * track number zero written as text, a value the fact allows stays, and any
   * other text is left empty. A flag or a null is kept.
   */
  const neutralizeFactLeaf = (fact, key, leaf) => {
    if (leaf === null || leaf === undefined || typeof leaf === "boolean" || leaf === "") {
      return leaf;
    }
    const factNumber = (number) => {
      if (number === 0) {
        return 0;
      }
      switch (fact) {
        case "year": {
          // The year its middle moves to, so a year and the dates it holds
          // agree, and never one before the shifted calendar starts.
          const middle = `${String(Math.max(1, Math.trunc(number))).padStart(4, "0")}-07-01`;
          return Math.max(Number(shiftDate(middle)?.slice(0, 4)), earliestShiftedYear);
        }
        case "runtime":
          return standInRuntimeMinutes;
        case "byteCount":
          return Math.round(number * sizeFactor);
        default:
          return 0;
      }
    };
    if (typeof leaf === "number") {
      return factNumber(leaf);
    }
    if (typeof leaf !== "string") {
      return leaf;
    }
    if (isNumericText(leaf)) {
      return String(factNumber(Number(leaf)));
    }
    if (isLanguageFact(fact)) {
      return standInForms.languageName.test(leaf)
        ? leaf
        : `Example Language ${ordinalFor("language", leaf)}`;
    }
    if (fact === "airTime") {
      return standInAirTime;
    }
    if (Object.hasOwn(factTextStandIns, fact)) {
      return factTextStandIns[fact];
    }
    return factTextAllowed[fact]?.[key]?.has(leaf, application) === true ? leaf : "";
  };

  return {
    /**
     * A date, or a date and time, moved by this capture's offset with its
     * time and zone as written; anything else is not a date and is left alone.
     */
    shiftDate,
    neutralizeFactLeaf,
    /** The stand-in for what one identifying field held, of the same type. */
    neutralize,
  };
}

/**
 * Holds a fixture recorded at a newer version — one a capture with these
 * rules wrote — to the facts a capture writes, which cannot be told from real
 * ones anywhere else: every date moved past {@link earliestShiftedYear},
 * every year with it, every language an example, and every rating and
 * popularity zero. A minimum's fixture was recorded before the capture moved
 * dates, and its tests are written against the dates it holds, so it is not
 * held to this.
 */
export function validateShiftedFacts(value, location, context = {}) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      validateShiftedFacts(item, `${location}[${index}]`, context);
    });
    return;
  }
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      const field = context.fact ?? factOf(identifyingFieldOf(key, value, context.key));
      validateShiftedFacts(child, locationOf(location, key), {
        key,
        fact: field,
        application: context.application,
      });
    }
    return;
  }
  if (
    context.fact !== undefined &&
    !isNeutralFactLeaf(context.fact, context.key, value, true, undefined, context.application)
  ) {
    throw new Error(`Identifying ${context.fact} is not neutralized at ${location}`);
  }
  const match = typeof value === "string" ? datePrefixPattern.exec(value) : null;
  if (match !== null && match[1] !== "0001" && Number(match[1]) < earliestShiftedYear) {
    throw new Error(`Date is not shifted at ${location}`);
  }
}

/** The fact a named field is, or `undefined` for any other field. */
export function factOf(field) {
  return field !== undefined && factFields.has(field) ? field : undefined;
}

/**
 * The one text a fact written as text other than a number takes: a tagged
 * file's duration as zero time, and a track number holding a side letter as
 * zero, a number written as text like every other track number.
 */
const factTextStandIns = { duration: "00:00:00", trackNumber: "0" };

const isLanguageFact = (fact) => fact === "language" || fact === "languages";

/**
 * Whether one leaf under a fact — at any depth, under any key — is that fact
 * in a form the fixture contract accepts.
 *
 * A fact's context passes to every descendant, so a rating's numbers inside
 * nested records, a language's id inside its record, and a runtime written as
 * a record are all the fact. `strict` holds a fixture recorded at a newer
 * version, which a capture wrote, to the fact's neutral form; otherwise — a
 * minimum's fixture, recorded before facts were neutralized — a number is any
 * number, and text must still be a number, an empty string, an example
 * language, an air time, a value the fact allows, or a listed legacy value.
 */
export function isNeutralFactLeaf(
  fact,
  key,
  leaf,
  strict,
  legacy = undefined,
  application = undefined,
) {
  if (leaf === null || leaf === undefined || typeof leaf === "boolean" || leaf === "") {
    return true;
  }
  const number =
    typeof leaf === "number"
      ? leaf
      : typeof leaf === "string" && isNumericText(leaf)
        ? Number(leaf)
        : undefined;
  if (number !== undefined) {
    if (!strict || number === 0) {
      return true;
    }
    switch (fact) {
      case "year":
        return number >= earliestShiftedYear;
      case "runtime":
        return number === standInRuntimeMinutes;
      case "byteCount":
        return true;
      default:
        // A rating, a popularity, an air time, and a language's id are zero.
        return false;
    }
  }
  if (typeof leaf !== "string") {
    return false;
  }
  if (isLanguageFact(fact) && standInForms.languageName.test(leaf)) {
    return true;
  }
  if (fact === "airTime") {
    return strict ? leaf === standInAirTime : /^\d{1,2}:\d{2}$/u.test(leaf);
  }
  if (Object.hasOwn(factTextStandIns, fact)) {
    return leaf === factTextStandIns[fact];
  }
  if (factTextAllowed[fact]?.[key]?.has(leaf, application) === true) {
    return true;
  }
  return !strict && legacy?.text?.includes(leaf) === true;
}

/**
 * What a capture writes into a fixture's metadata to say it wrote the body.
 *
 * A scaled byte count looks like any other, so a newer fixture's sizes can
 * only be trusted as far as its provenance can: the fixture contract requires
 * a newer fixture to carry this mark, which a body copied by hand from an
 * instance does not. It guards against an unsanitized body being committed by
 * mistake, not against one forged on purpose, and it records nothing about the
 * capture's offset or factor, which would undo them.
 */
export const capturedBy = "identifying-content-capture-1";
