/**
 * The kinds of title the `media` toolset talks about, and the deployment
 * settings each one needs, declared once.
 *
 * The environment parser has to know the kinds to accept their variables, and
 * the toolset has to know them to serve them; the parser cannot import from the
 * tool layer without inverting the dependency the project keeps, so the list
 * lives here and both read it. Each kind's variable names are derived from the
 * kind and its settings rather than written out, so a kind declared here is
 * configured by exactly the variables the specification names for it.
 */

export const titleKinds = ["movie", "series"] as const;

export type TitleKind = (typeof titleKinds)[number];

/**
 * The music kinds, described in full but not yet published: no input names
 * them, no variable configures them, and no tool reaches their descriptions
 * until a later change adds them to {@link titleKinds}.
 */
export const musicKinds = ["artist", "album"] as const;

export type MusicKind = (typeof musicKinds)[number];

/** Every kind the toolset describes, published or not. */
export type DeclaredKind = TitleKind | MusicKind;

/**
 * Every setting a kind may name a deployment default for: the quality profile
 * name new titles are added with, and the root folder path they are added
 * under.
 */
export const mediaDefaultSettings = ["qualityProfile", "rootFolder"] as const;

export type MediaDefaultSetting = (typeof mediaDefaultSettings)[number];

/** The settings a new title of each kind is added with, in the order they are read. */
export const kindSettings = {
  movie: ["qualityProfile", "rootFolder"],
  series: ["qualityProfile", "rootFolder"],
  // The metadata profile a new artist also needs joins these with the add
  // that chooses it, since every setting declared here must have its chooser.
  artist: ["qualityProfile", "rootFolder"],
  // An album's settings are the ones the artist an album add creates is added
  // with; an album added under an artist already in the library reads none.
  album: ["qualityProfile", "rootFolder"],
} as const satisfies Readonly<Record<DeclaredKind, readonly MediaDefaultSetting[]>>;
