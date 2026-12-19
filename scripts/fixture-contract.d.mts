/**
 * The declared surface of `fixture-contract.mjs`.
 *
 * The approved tuples themselves live in that module and nowhere else. What is
 * restated here is only which labels are possible, and the contract test
 * asserts the whole inventory those labels produce — so a version raised in one
 * file and not the other fails the suite rather than passing quietly.
 */
export type MinimumFixtureTuple =
  | { readonly application: "sonarr"; readonly apiVersion: "v3"; readonly version: "4.0.19.2979" }
  | { readonly application: "radarr"; readonly apiVersion: "v3"; readonly version: "6.3.0.10514" }
  | { readonly application: "lidarr"; readonly apiVersion: "v1"; readonly version: "3.1.6.5079" }
  | {
      readonly application: "prowlarr";
      readonly apiVersion: "v1";
      readonly version: "2.5.2.5491";
    };

/**
 * Every recorded version: each application's minimum, and the newer versions
 * a fixture may also be captured from.
 */
export type FixtureTuple =
  | MinimumFixtureTuple
  | { readonly application: "sonarr"; readonly apiVersion: "v3"; readonly version: "4.0.20.3014" }
  | { readonly application: "radarr"; readonly apiVersion: "v3"; readonly version: "6.4.4.10685" }
  | {
      readonly application: "prowlarr";
      readonly apiVersion: "v1";
      readonly version: "2.7.0.5723";
    };

// Derived from the one declared list above rather than restated, so a label
// cannot exist here in a combination the inventory does not approve.
export type FixtureApplication = FixtureTuple["application"];
export type FixtureApiVersion = FixtureTuple["apiVersion"];
export type FixtureVersion = FixtureTuple["version"];

/** The versions one application records fixtures at. */
export type FixtureVersionOf<TApplication extends FixtureApplication> = Extract<
  FixtureTuple,
  { readonly application: TApplication }
>["version"];

export declare const approvedFixtureTuples: readonly FixtureTuple[];

export declare const minimumFixtureTuples: readonly MinimumFixtureTuple[];

export interface FixtureMetadata {
  application: FixtureApplication;
  apiVersion: FixtureApiVersion;
  version: FixtureVersion;
  endpoint: string;
}

export interface VersionedFixture<TBody = unknown> {
  metadata: FixtureMetadata;
  body: TBody;
}

export interface ApprovedFixture {
  readonly application: FixtureApplication;
  readonly apiVersion: FixtureApiVersion;
  readonly version: FixtureVersion;
  readonly route: string;
  readonly endpoint: string;
  readonly relativePath: string;
}

export declare const approvedFixtures: readonly ApprovedFixture[];

export declare const approvedFixtureInventory: string[];

export declare function fixtureFileForRoute(route: string): string;

/**
 * Without `options.version`, the fixture recorded at the application's minimum
 * supported version; with it, the one recorded at exactly that version.
 */
export declare function fixturePathFor<TApplication extends FixtureApplication>(
  application: TApplication,
  route: string,
  options?: { readonly version?: FixtureVersionOf<TApplication> },
): string;

export type CaptureTarget<TFixture = ApprovedFixture> =
  | { readonly kind: "approved"; readonly fixture: TFixture }
  | { readonly kind: "unrecorded-version"; readonly recordedVersions: readonly string[] }
  | { readonly kind: "route-not-recorded-at-version"; readonly routeVersions: readonly string[] };

export declare function captureTargetFor(
  application: string,
  route: string,
  reportedVersion: string | undefined,
): CaptureTarget;

/**
 * The shape of the recorded-version record, for exercising the derivation with
 * labels the real record does not hold. Labels are plain strings here: the
 * narrow unions above describe the real record only.
 */
export interface RecordedApplication {
  readonly apiVersion: string;
  readonly minimum: string;
  readonly routes: Readonly<Record<string, readonly string[]>>;
}

export interface RecordedFixture {
  readonly application: string;
  readonly apiVersion: string;
  readonly version: string;
  readonly route: string;
  readonly endpoint: string;
  readonly relativePath: string;
}

export interface FixtureInventory {
  readonly tuples: readonly {
    readonly application: string;
    readonly apiVersion: string;
    readonly version: string;
  }[];
  readonly minimumTuples: FixtureInventory["tuples"];
  readonly fixtures: readonly RecordedFixture[];
  readonly inventory: readonly string[];
  pathFor(application: string, route: string, options?: { readonly version?: string }): string;
  forReportedVersion(
    application: string,
    route: string,
    reportedVersion: string | undefined,
  ): CaptureTarget<RecordedFixture>;
}

export declare function createFixtureInventory(
  recorded: Readonly<Record<string, RecordedApplication>>,
): FixtureInventory;

/** Where a value one structural rule or one named field judges sits, for a probe. */
export interface ProbePlacement {
  readonly parent: Readonly<Record<string, unknown>>;
  readonly container?: string;
}

/** The structural allowlist: each rule's keys, and where a value it judges sits. */
export declare const structuralRules: readonly {
  readonly why: string;
  readonly keys: readonly string[];
  readonly probe?: (value: string) => ProbePlacement;
}[];

/** What a capture writes into a newer fixture's metadata to say it wrote the body. */
export declare const capturedBy: string;

/** Every key a fact is named by, and how a newer fixture's value is verified. */
export declare const factFieldKeys: readonly {
  readonly key: string;
  readonly field: string;
  readonly verified: "value" | "provenance";
}[];

/** Every key an identifying field is named by. */
export declare const identifyingFieldKeys: readonly string[];

/** Where each identifying field named by its context sits. */
export declare const contextualFieldProbes: readonly (ProbePlacement & {
  readonly field: string;
  readonly key: string;
})[];

/** Where each fact named by its context sits. */
export declare const contextualFactProbes: readonly (ProbePlacement & {
  readonly field: string;
  readonly key: string;
})[];

/** The provider vocabulary each group of applications ships. */
export declare const providerVocabularies: readonly {
  readonly applications: readonly string[];
  readonly implementations: Readonly<
    Record<string, { readonly names: readonly string[]; readonly contracts: readonly string[] }>
  >;
  readonly descriptorText: Readonly<Record<string, readonly string[]>>;
}[];

/** Which sensitive-text screens one piece of text trips, read whole. */
export declare function sensitiveScreensOf(text: string): string[];

/** The file extensions a stand-in path keeps, and the only ones the hostname screen sets aside. */
export declare const keptFileExtensions: readonly string[];

/** The languages the applications ship, held to their recorded language routes. */
export declare const shippedLanguages: readonly string[];

/**
 * The applications a recorded body may be labelled with, which every closed
 * list is keyed by. Wider than {@link FixtureApplication}: an application can
 * be screened for before any of its fixtures is recorded.
 */
export declare const fixtureApplications: readonly string[];

/** Every closed list a structural rule consults, as groups of words and the applications each is listed for. */
export declare const listedVocabularies: Readonly<
  Record<string, readonly (readonly [readonly string[], readonly string[]])[]>
>;

/** Every application a structural rule recognizes one string for, where it sits. */
export declare function structuralApplicationsOf(
  key: string,
  parent: Readonly<Record<string, unknown>>,
  container: string | undefined,
  value: unknown,
): string[];

export declare function validateSanitizedValue(
  value: unknown,
  location: string,
  legacy?: Readonly<Record<string, readonly unknown[]>>,
  context?: {
    readonly key?: string;
    readonly parent?: Readonly<Record<string, unknown>>;
    readonly container?: string;
    readonly classified?: boolean;
    /** The application the body is recorded from; with none, no listed word is admitted. */
    readonly application?: string;
    /** The route the body answers, which decides what a record at its top holds. */
    readonly route?: string;
    /** Marks the value as the body itself, whose direct items are its route's records. */
    readonly body?: boolean;
  },
): void;

export declare function validateFixture<TBody = unknown>(
  value: unknown,
  options: { filePath: string; fixtureRoot: string; legacy?: boolean },
): VersionedFixture<TBody>;

export declare function loadFixture<TBody = unknown>(
  fixtureRoot: string,
  relativePath: string,
): Promise<VersionedFixture<TBody>>;
