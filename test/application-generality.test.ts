import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertNever } from "../src/adapters/media-application.js";
import type { MediaApplication } from "../src/applications.js";

/**
 * Holds the arr layer to deciding per-application behavior in one place.
 *
 * A condition such as `application === "sonarr" ? seriesThing : movieThing`
 * compiles whatever the media application set becomes, and hands a third
 * application the second branch — Radarr's routes, fields, and vocabulary —
 * without a word from the compiler. So outside the modules that declare the set
 * and describe each member, the adapters and the `arr` tool handlers must not
 * compare an application to a name at all: what differs is read from the
 * member's profile in `src/adapters/media-application.ts`, and narrowing a
 * value already discriminated by application is a `switch` whose default is
 * `assertNever`, which the type-level assertion below holds to failing to
 * compile when a member has no branch.
 *
 * `src/tools/media/` is excluded here: the media toolset's conditions are
 * organized by kind of title rather than by application, and replacing them is
 * a later change's.
 */

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

const scannedDirectories = ["src/adapters", "src/tools"] as const;

const excludedDirectories = ["src/tools/media"] as const;

/**
 * The modules allowed to compare an application to a name: only the profiles
 * that describe each member. The declaration of the set lies outside the
 * scanned directories, and everything derived from it — the library model's
 * list and guard among them — derives without naming a member.
 */
const allowedFiles = ["src/adapters/media-application.ts"] as const;

/**
 * A comparison of anything to one of the media application names, with the
 * name on either side and any whitespace — a line break included — around the
 * operator, in any quoting.
 */
const comparison =
  /(?:[!=]==\s*(["'`])(?:sonarr|radarr)\1)|(?:(["'`])(?:sonarr|radarr)\2\s*[!=]==)/gu;

/** The line and text of every comparison in one source text. */
function comparisonsIn(source: string): readonly { line: number; text: string }[] {
  return [...source.matchAll(comparison)].map((match) => ({
    line: source.slice(0, match.index).split("\n").length,
    text: match[0].replace(/\s+/gu, " "),
  }));
}

function isExcluded(file: string): boolean {
  return excludedDirectories.some((directory) => file.startsWith(`${directory}/`));
}

/**
 * Every TypeScript source file under the scanned directories, as a repository
 * path. Walked from disk rather than listed from git, so a module not yet
 * committed is held to the rule as soon as it exists.
 */
async function scannedFiles(): Promise<readonly string[]> {
  const files: string[] = [];
  for (const directory of scannedDirectories) {
    const entries = await readdir(path.join(repositoryRoot, directory), { recursive: true });
    for (const entry of entries) {
      const file = `${directory}/${entry.split(path.sep).join("/")}`;
      if (file.endsWith(".ts") && !isExcluded(file)) {
        files.push(file);
      }
    }
  }
  return files.sort();
}

describe("media application generality", () => {
  it("recognizes a comparison however it is written", () => {
    // The matcher is checked on its own first: one that matched nothing would
    // make the scan below pass over exactly the conditions it exists to find.
    const written = [
      'application === "sonarr"',
      'application !== "radarr"',
      'profile.application==="sonarr"',
      "application === 'radarr'",
      "application === `sonarr`",
      '"sonarr" === application',
      '"radarr" !== candidate.application',
      'application ===\n      "sonarr"',
    ];
    for (const text of written) {
      expect(comparisonsIn(text), text).toHaveLength(1);
    }
    expect(comparisonsIn('application === "sonarr" ? a : b;\nx === "radarr";')).toEqual([
      { line: 1, text: '=== "sonarr"' },
      { line: 2, text: '=== "radarr"' },
    ]);

    const notComparisons = [
      'mediaRef("sonarr", "episode", id)',
      'case "sonarr":',
      'application: "radarr"',
      'kind === "series"',
      'name === "sonarrish"',
      'application === "prowlarr"',
    ];
    for (const text of notComparisons) {
      expect(comparisonsIn(text), text).toEqual([]);
    }
  });

  it("scans every adapter and arr tool module, and only those", async () => {
    const files = await scannedFiles();
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain("src/adapters/library/service.ts");
    expect(files).toContain("src/adapters/import/candidates.ts");
    expect(files).toContain("src/tools/library.ts");
    expect(files).toContain("src/adapters/media-application.ts");
    expect(files.filter(isExcluded)).toEqual([]);
    expect(files.every((file) => file.endsWith(".ts"))).toBe(true);
  });

  it("allows only modules it scans", async () => {
    // An allow-list entry the scan never reaches exempts nothing, and only
    // hides that the list has drifted from the code it describes.
    const files = await scannedFiles();
    for (const file of allowedFiles) {
      expect(files).toContain(file);
    }
  });

  it("compares an application to a name nowhere outside the set's declaration and profiles", async () => {
    const files = await scannedFiles();
    const findings: string[] = [];
    for (const file of files) {
      if ((allowedFiles as readonly string[]).includes(file)) {
        continue;
      }
      const source = await readFile(path.join(repositoryRoot, file), "utf8");
      for (const found of comparisonsIn(source)) {
        findings.push(`${file}:${String(found.line)}: ${found.text}`);
      }
    }
    // Each finding is a condition a third media application would be routed
    // through on another application's terms. Describe the difference in the
    // application's profile, or narrow with a switch that ends in assertNever.
    expect(findings).toEqual([]);
  });
});

/**
 * Type-level: a `switch` over the application discriminant that leaves a
 * member without a branch hands that member to `assertNever`, whose parameter
 * is `never`, and so does not compile. The type check runs this; if the switch
 * ever compiled, the `@ts-expect-error` below would itself be the error.
 */
function omitsAMember(application: MediaApplication): string {
  switch (application) {
    case "sonarr":
      return "series";
    default:
      // @ts-expect-error -- "radarr" has no branch, so it is not assignable to never.
      return assertNever(application);
  }
}

/** The same switch with every member given a branch compiles. */
function coversEveryMember(application: MediaApplication): string {
  switch (application) {
    case "sonarr":
      return "series";
    case "radarr":
      return "movie";
    default:
      return assertNever(application);
  }
}

describe("assertNever", () => {
  it("fails loudly if a value its type rules out arrives anyway", () => {
    expect(coversEveryMember("radarr")).toBe("movie");
    // The switch the type check refuses is still the switch that runs: the
    // member it left without a branch reaches the helper and is refused.
    expect(omitsAMember("sonarr")).toBe("series");
    expect(() => omitsAMember("radarr")).toThrow('Unexpected value: "radarr"');
  });
});
