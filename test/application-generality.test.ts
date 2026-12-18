import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { assertNever } from "../src/adapters/media-application.js";
import { type MediaApplication, mediaApplicationIds } from "../src/applications.js";

/**
 * Holds the adapters and both toolsets to deciding per-application behavior in
 * one place.
 *
 * A condition such as `application === "sonarr" ? seriesThing : movieThing`
 * compiles whatever the media application set becomes, and hands a third
 * application the second branch — Radarr's routes, fields, and vocabulary —
 * without a word from the compiler. So outside the modules that declare the set
 * and describe each member, the adapters and the tool handlers must not
 * compare an application to a name at all: what differs is read from the
 * member's profile in `src/adapters/media-application.ts`, or — in the `media`
 * toolset — from the kind's profile in `src/tools/media/kinds.ts`, which reads
 * an application's own fields only through a guard that compares against the
 * kind's declared application rather than a name. Narrowing a value already
 * discriminated by application is a `switch` whose default is `assertNever`,
 * which the type-level assertion below holds to failing to compile when a
 * member has no branch.
 */

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

const scannedDirectories = ["src/adapters", "src/tools"] as const;

/**
 * The modules allowed to compare an application to a name: only the profiles
 * that describe each member. The declaration of the set lies outside the
 * scanned directories, and everything derived from it — the library model's
 * list and guard among them — derives without naming a member.
 */
const allowedFiles = ["src/adapters/media-application.ts"] as const;

/**
 * The names a comparison must not test an application against: every declared
 * media application, read from the one declaration, so an application declared
 * later is guarded from the moment it is declared.
 */
const applicationNames: ReadonlySet<string> = new Set(mediaApplicationIds);

/** Strict and loose equality and inequality alike. */
const equalityOperators: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

/** An operand with the parentheses and type-only wrappers around it removed. */
function unwrapped(node: ts.Expression): ts.Expression {
  let inner = node;
  while (
    ts.isParenthesizedExpression(inner) ||
    ts.isAsExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isTypeAssertionExpression(inner) ||
    ts.isNonNullExpression(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

/** Whether an operand is one of the names, in any quoting. */
function namesAnApplication(node: ts.Expression, names: ReadonlySet<string>): boolean {
  const inner = unwrapped(node);
  return (
    (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) &&
    names.has(inner.text)
  );
}

/**
 * The line and text of every comparison of anything to one of the media
 * application names in one source text.
 *
 * Read from the parsed syntax tree rather than the characters: a comparison is
 * an equality expression whatever whitespace, line breaks, or comments sit
 * between its tokens and whichever side the name is on, and text that only
 * looks like one — inside a string or a comment — is not one.
 */
function comparisonsIn(
  source: string,
  names: ReadonlySet<string> = applicationNames,
): readonly { line: number; text: string }[] {
  const file = ts.createSourceFile("scanned.ts", source, ts.ScriptTarget.Latest, true);
  const found: { line: number; text: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      equalityOperators.has(node.operatorToken.kind) &&
      (namesAnApplication(node.left, names) || namesAnApplication(node.right, names))
    ) {
      found.push({
        line: file.getLineAndCharacterOfPosition(node.operatorToken.getStart(file)).line + 1,
        text: [node.left, node.operatorToken, node.right]
          .map((part) => part.getText(file))
          .join(" "),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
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
      if (file.endsWith(".ts")) {
        files.push(file);
      }
    }
  }
  return files.sort();
}

describe("media application generality", () => {
  it("guards exactly the declared media applications, including one declared later", () => {
    expect([...applicationNames]).toEqual([...mediaApplicationIds]);
    for (const application of mediaApplicationIds) {
      expect(comparisonsIn(`application === "${application}"`), application).toHaveLength(1);
    }
    // A name nobody declared is not an application, until it is declared: the
    // same comparison is caught as soon as the set it is read from names it.
    const later = "example_media_app";
    const comparison = `application !== /* x */ "${later}"`;
    expect(comparisonsIn(comparison)).toEqual([]);
    expect(comparisonsIn(comparison, new Set([...mediaApplicationIds, later]))).toEqual([
      { line: 1, text: `application !== "${later}"` },
    ]);
  });

  it("recognizes a comparison however it is written", () => {
    // The matcher is checked on its own first: one that matched nothing would
    // make the scan below pass over exactly the conditions it exists to find.
    const written = [
      // Every operator, the name on the right.
      'application === "sonarr"',
      'application !== "radarr"',
      'application == "sonarr"',
      'application != "radarr"',
      // The name on the left.
      '"sonarr" === application',
      '"radarr" !== candidate.application',
      '"sonarr" == application',
      '"radarr" != application',
      // No whitespace, or any whitespace including line breaks.
      'profile.application==="sonarr"',
      'application ===\n      "sonarr"',
      '"radarr"\n  !==\n  application',
      // Comments between the tokens, block and line, on either side.
      'application === /* the series app */ "sonarr"',
      'application /* x */ !== /* y */ "radarr"',
      '"sonarr" /* x */ === application',
      'application === // the series app\n  "sonarr"',
      '"radarr" // movies\n  !== application',
      // Any quoting, and wrappers that do not change the value.
      "application === 'radarr'",
      "application === `sonarr`",
      'application === ("sonarr")',
      'application === ("radarr" as const)',
      '(<string>"sonarr") === application',
    ];
    for (const text of written) {
      expect(comparisonsIn(text), text).toHaveLength(1);
    }
    expect(comparisonsIn('application === "sonarr" ? a : b;\nx /* y */ !=\n "radarr";')).toEqual([
      { line: 1, text: 'application === "sonarr"' },
      { line: 2, text: 'x != "radarr"' },
    ]);

    const notComparisons = [
      'mediaRef("sonarr", "episode", id)',
      'switch (application) { case "sonarr": break; }',
      'const target = { application: "radarr" };',
      'kind === "series"',
      'name === "sonarrish"',
      'application === "prowlarr"',
      // Text that only looks like a comparison.
      "const sample = 'application === \"sonarr\"';",
      '// application === "sonarr"',
      '/* "radarr" !== application */',
      "const message = `application === 'radarr'`;",
    ];
    for (const text of notComparisons) {
      expect(comparisonsIn(text), text).toEqual([]);
    }
  });

  it("scans every adapter, arr tool, and media tool module, and only those", async () => {
    const files = await scannedFiles();
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain("src/adapters/library/service.ts");
    expect(files).toContain("src/adapters/import/candidates.ts");
    expect(files).toContain("src/tools/library.ts");
    expect(files).toContain("src/adapters/media-application.ts");
    // The media toolset is held to the rule like everything else, with no
    // module of its own allowed: its kinds are where it reads what differs.
    for (const file of [
      "src/tools/media/kinds.ts",
      "src/tools/media/downloads.ts",
      "src/tools/media/status.ts",
      "src/tools/media/fix.ts",
      "src/tools/media/find.ts",
      "src/tools/media/add.ts",
      "src/tools/media/search-again.ts",
    ]) {
      expect(files).toContain(file);
      expect(allowedFiles as readonly string[]).not.toContain(file);
    }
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
    case "lidarr":
      return "artist";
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
