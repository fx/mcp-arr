import { beforeEach, describe, expect, it } from "vitest";
import { withheldTextMarker } from "../src/http/secrets.js";
import { createWorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { ToolResult } from "../src/tools/results.js";
import { activityFixture } from "./support/activity.js";
import { fixtureBody } from "./support/library.js";
import { reprocessAnswer } from "./support/manual-import.js";
import {
  allApplicationsEnvironment,
  createTestToolContext,
  jsonResponse,
  testApiKeys,
} from "./support/tool-context.js";

/**
 * Labels the sanitizer alters, imported as the application reported them.
 *
 * A quality, a language, and a release group are text the application matches
 * and stores, so what is compared and sent has to be its own spelling, while
 * what a result shows is the sanitized one. Each test runs the tools a caller
 * holds, against both applications that import file by file.
 */

const inspectTool = findToolDefinition("arr_import_inspect") as ToolDefinition;
const executeTool = findToolDefinition("arr_import_execute") as ToolDefinition;
const queryTool = findToolDefinition("arr_activity_query") as ToolDefinition;
const jobTool = findToolDefinition("arr_job_get") as ToolDefinition;

type Row = Record<string, unknown>;

/** The blocked download of each recorded queue, and the folder name its scan knows. */
const recorded = {
  sonarr: { queueId: "502", media: "series", folderName: "example-series" },
  radarr: { queueId: "601", media: "movie", folderName: "Example Movie (2021)" },
} as const;

/** The mapping text one scan reports for its file. */
interface Labels {
  readonly quality: string;
  readonly languages: readonly string[];
  readonly releaseGroup: string;
}

const ordinary: Labels = {
  quality: "Example Quality",
  languages: ["English", "Portuguese (Brazil)"],
  releaseGroup: "Example-Group [v2]",
};

const qualityNamed = (name: string) => ({ id: 6, name, source: "bluray", resolution: 1080 });
const languageNamed = (name: string, index = 0) => ({ id: index + 1, name });

interface Candidate {
  readonly reference: string;
  readonly decision?: { readonly rejections: readonly { readonly reason: string }[] };
  readonly quality?: { readonly name?: string };
  readonly languages?: readonly string[];
  readonly releaseGroup?: string;
  readonly customFormats?: readonly string[];
}

for (const application of ["sonarr", "radarr"] as const) {
  describe(`the labels a ${application} import compares and sends`, () => {
    const { queueId, media, folderName } = recorded[application];
    let row: Row;
    let details: readonly Row[];
    let qualities: readonly Row[];
    let languages: readonly Row[];
    /** What a reprocess answers over the element it was sent, where not that. */
    let decided: Row;
    let reprocessed: Row[];
    let commands: Row[];
    /** What the instance adds to the command it accepted, and to that command read later. */
    let accepted: Row;
    let later: Row;
    /** Every result a caller was given, serialized. */
    let shown: string[];
    let context: ToolContext;

    beforeEach(async () => {
      const [rows, queue, queued, records, diskspace] = await Promise.all([
        activityFixture<Row[]>(application, "manualimport"),
        activityFixture<unknown>(application, "queue"),
        activityFixture<Row[]>(application, "queue/details"),
        activityFixture<Row[]>(application, media),
        fixtureBody(application, "diskspace"),
      ]);
      row = rows[0] as Row;
      details = queued;
      accepted = {};
      later = {};
      decided = {};
      reprocessed = [];
      commands = [];
      shown = [];
      context = createTestToolContext({
        environment: { ...allApplicationsEnvironment },
        state: createWorkflowState(),
        fetch: async (input, init) => {
          const { pathname } = new URL(input);
          const route = pathname.slice(pathname.indexOf("/api/v3/") + "/api/v3/".length);
          if (init.method === "POST") {
            const body: unknown = JSON.parse(String(init.body));
            if (route === "manualimport") {
              reprocessed.push(...(body as Row[]));
              return jsonResponse(
                (body as Row[]).map((element) => reprocessAnswer({ ...element, ...decided })),
              );
            }
            commands.push(body as Row);
            return jsonResponse({ id: 7701, name: "ManualImport", status: "queued", ...accepted });
          }
          const answers: Record<string, unknown> = {
            "system/status": {
              appName: application === "sonarr" ? "Sonarr" : "Radarr",
              version: application === "sonarr" ? "4.0.19.2979" : "6.3.0.10514",
            },
            manualimport: [row],
            queue,
            "queue/details": details,
            "command/7701": { id: 7701, name: "ManualImport", ...later },
            diskspace,
            qualitydefinition: qualities,
            language: languages,
          };
          const record = records.find((item) => route === `${media}/${String(item.id)}`);
          const answer = answers[route] ?? record;
          return answer === undefined
            ? jsonResponse({ message: "not found" }, 404)
            : jsonResponse(answer);
        },
      });
    });

    /** Has the instance report its file under these labels, and define their names. */
    function scanAs(labels: Labels): void {
      row = {
        ...row,
        quality: {
          quality: qualityNamed(labels.quality),
          revision: { version: 1, real: 0, isRepack: false },
        },
        languages: labels.languages.map(languageNamed),
        releaseGroup: labels.releaseGroup,
      };
      qualities = [{ id: 1, quality: qualityNamed(labels.quality) }];
      languages = labels.languages.map(languageNamed);
    }

    async function run(definition: ToolDefinition, args: unknown): Promise<ToolResult<unknown>> {
      const result = await definition.handle(context, definition.inputSchema.parse(args));
      expect(definition.outputSchema.safeParse(result).success).toBe(true);
      shown.push(JSON.stringify(result));
      return result;
    }

    function outcomeOf(result: ToolResult<unknown>) {
      const [outcome] = (
        result as {
          applications: readonly {
            data?: { items?: { id?: string; reference: string }[]; candidates?: Candidate[] };
            error?: { code: string; message: string };
          }[];
        }
      ).applications;
      return outcome;
    }

    function candidateOf(result: ToolResult<unknown>): Candidate {
      const candidate = outcomeOf(result)?.data?.candidates?.[0];
      if (candidate === undefined) {
        throw new Error(`Expected a candidate, got ${JSON.stringify(result)}`);
      }
      return candidate;
    }

    async function scanned(labels: Labels): Promise<Candidate> {
      scanAs(labels);
      const queue = await run(queryTool, {
        view: "queue",
        detail: "summary",
        applications: [application],
      });
      const item = outcomeOf(queue)?.data?.items?.find(({ id }) => id === queueId);
      return candidateOf(
        await run(inspectTool, {
          source: "queue_item",
          queue: item?.reference,
          applications: [application],
        }),
      );
    }

    const reprocess = (candidate: Candidate, mapping: Row = {}) =>
      run(inspectTool, {
        source: "candidate_reprocess",
        candidate: candidate.reference,
        mapping,
        applications: [application],
      });

    const plan = (candidate: Candidate) =>
      run(executeTool, { mode: "plan", candidates: [candidate.reference], importMode: "auto" });

    const digestOf = (planned: ToolResult<unknown>) =>
      planned.mutation?.readSet?.find(({ key }) => key.startsWith("candidate:"))?.digest;

    /** Reprocesses, plans, and applies one candidate, expecting its labels sent as reported. */
    async function importsAs(labels: Labels): Promise<Candidate> {
      const first = await scanned(labels);
      const again = candidateOf(await reprocess(first));
      const planned = await plan(again);
      const applied = await run(executeTool, { mode: "apply", plan: planned.mutation?.plan });
      expect(applied.mutation?.receipt?.state).toBe("succeeded");

      const sent = {
        quality: expect.objectContaining({ quality: qualityNamed(labels.quality) }),
        languages: labels.languages.map(languageNamed),
        releaseGroup: labels.releaseGroup,
      };
      expect(reprocessed.length).toBeGreaterThan(1);
      for (const element of reprocessed) {
        expect(element).toMatchObject(sent);
      }
      expect(commands).toEqual([
        expect.objectContaining({ files: [expect.objectContaining(sent)] }),
      ]);
      // A reprocess shows what the scan showed.
      for (const field of ["quality", "languages", "releaseGroup"] as const) {
        expect(again[field], field).toEqual(first[field]);
      }
      return first;
    }

    for (const [name, releaseGroup, published] of [
      ["with a separator", "Example/One", "[redacted path]"],
      ["with a separator and spaces around it", "  Example/One ", "[redacted path]"],
      ["with spaces around it", "  Example One ", "Example One"],
      ["past the shown length", `Example ${"One ".repeat(40)}End`, undefined],
    ] as const) {
      it(`sends a release group ${name} as reported`, async () => {
        const candidate = await importsAs({ ...ordinary, releaseGroup });
        if (published === undefined) {
          expect(candidate.releaseGroup).toHaveLength(120);
        } else {
          expect(candidate.releaseGroup).toBe(published);
        }
        expect(shown.join("\n")).not.toContain(releaseGroup);
      });
    }

    it("imports a quality the sanitizer alters and the instance defines", async () => {
      const candidate = await importsAs({ ...ordinary, quality: "Example/One" });
      expect(candidate.quality?.name).toBe("[redacted path]");
      expect(shown.join("\n")).not.toContain("Example/One");
    });

    it("sends every language, one the sanitizer removes included", async () => {
      const candidate = await importsAs({ ...ordinary, languages: ["English", "Example/One"] });
      expect(candidate.languages).toEqual(["English"]);
      expect(shown.join("\n")).not.toContain("Example/One");
    });

    it("sends and shows ordinary labels unchanged", async () => {
      expect(await importsAs(ordinary)).toMatchObject({
        quality: { name: ordinary.quality },
        languages: ordinary.languages,
        releaseGroup: ordinary.releaseGroup,
      });
    });

    for (const [name, labelled, answered] of [
      [
        "quality",
        (text: string) => ({ ...ordinary, quality: text }),
        (text: string) => ({ quality: { quality: qualityNamed(text) } }),
      ],
      [
        "languages",
        (text: string) => ({ ...ordinary, languages: ["English", text] }),
        (text: string) => ({ languages: ["English", text].map(languageNamed) }),
      ],
      [
        "release group",
        (text: string) => ({ ...ordinary, releaseGroup: text }),
        (text: string) => ({ releaseGroup: text }),
      ],
    ] as const) {
      it(`refuses a plan once its ${name} changes to one shown alike`, async () => {
        const other = await scanned(labelled("Example/Two"));
        const otherDigest = digestOf(await plan(other));
        const candidate = await scanned(labelled("Example/One"));
        const planned = await plan(candidate);
        expect({ ...other, reference: "" }).toEqual({ ...candidate, reference: "" });
        expect(digestOf(planned)).toEqual(expect.any(String));
        expect(digestOf(planned)).not.toBe(otherDigest);
        expect(digestOf(await plan(candidate))).toBe(digestOf(planned));

        decided = answered("Example/Two");
        const refused = await run(executeTool, { mode: "apply", plan: planned.mutation?.plan });
        expect(outcomeOf(refused)?.error).toMatchObject({
          code: "stale_reference",
          message: expect.stringContaining(`(${name})`),
        });
        expect(commands).toEqual([]);
        expect(shown.join("\n")).not.toMatch(/Example\/(?:One|Two)/u);
      });
    }

    for (const [name, original, published] of [
      ["with a separator", "Example/One", "[redacted path]"],
      ["naming the scanned folder", `Example of ${folderName}`, "Example of [redacted]"],
    ] as const) {
      for (const [field, labels, reason] of [
        [
          "quality",
          { ...ordinary, quality: original },
          `this instance defines no quality named “${published}”`,
        ],
        [
          "language",
          { ...ordinary, languages: ["English", original] },
          `this instance knows no language named “${published}”`,
        ],
      ] as const) {
        it(`names a ${field} ${name} sanitized once the instance no longer defines it`, async () => {
          const candidate = await scanned(labels);
          if (field === "quality") {
            qualities = [];
          }
          languages = languages.filter((language) => language.name !== original);
          for (const refused of [await reprocess(candidate), await plan(candidate)]) {
            expect(outcomeOf(refused)?.error?.code).toBe("invalid_input");
            expect(outcomeOf(refused)?.error?.message).toBe(`${application}: ${reason}`);
          }
          expect(reprocessed).toEqual([]);
          expect(shown.join("\n")).not.toContain(original);
        });
      }
    }

    // Shortening or sanitizing first would leave part of the key to read.
    const key = testApiKeys[application];
    // Long enough that a random reference cannot spell it by coincidence.
    const keyTail = key.slice(-8);
    for (const [how, original, scannedFolder] of [
      ["the shown length cuts through", `${"Example ".repeat(14)}${key}`, folderName],
      ["the scan's folder name is part of", `Example ${key}`, key.slice(0, -keyTail.length)],
    ] as const) {
      for (const [field, labels, reason] of [
        ["quality", { ...ordinary, quality: original }, "this instance defines no quality named"],
        [
          "language",
          { ...ordinary, languages: ["English", original] },
          "this instance knows no language named",
        ],
      ] as const) {
        it(`withholds an undefined ${field} quoting a configured key ${how}`, async () => {
          row = { ...row, folderName: scannedFolder };
          const candidate = await scanned(labels);
          qualities = qualities.filter(({ quality }) => (quality as Row).name !== original);
          languages = languages.filter(({ name }) => name !== original);
          for (const refused of [await reprocess(candidate), await plan(candidate)]) {
            expect(outcomeOf(refused)?.error?.message).toBe(
              `${application}: ${reason} “${withheldTextMarker}”`,
            );
          }
          for (const part of [key, key.slice(0, 7), keyTail]) {
            expect(shown.join("\n")).not.toContain(part);
          }
        });
      }
    }

    it("hides its scan's folder name and download id in the import's answer and in later job reads", async () => {
      const [folder, download] = ["Example Folder", "exdl-2041-ab"];
      const quoting = `Importing ${folder} (${download}) from the client`;
      const hidden = "Importing [redacted id] ([redacted id]) from the client";
      row = { ...row, folderName: folder };
      details = details.map((item) =>
        String(item.id) === queueId ? { ...item, downloadId: download } : item,
      );
      accepted = { message: quoting };
      const planned = await plan(await scanned(ordinary));
      const applied = await run(executeTool, { mode: "apply", plan: planned.mutation?.plan });
      expect(commands).toEqual([
        expect.objectContaining({ files: [expect.objectContaining({ downloadId: download })] }),
      ]);
      expect(outcomeOf(applied)).toMatchObject({ warnings: expect.arrayContaining([hidden]) });

      const job = applied.mutation?.job ?? "";
      const held = () => {
        const resolution = context.state.jobs.resolve(job);
        if (!resolution.ok) {
          throw new Error("Expected a held job");
        }
        return resolution.record;
      };
      const kept = [JSON.stringify(held())];
      expect(held().redactMessage).toBeTypeOf("function");

      later = { status: "completed", result: "unsuccessful", message: quoting };
      for (const read of [await run(jobTool, { job }), await run(jobTool, { job })]) {
        expect(JSON.stringify(read)).toContain(hidden);
      }
      kept.push(JSON.stringify(held()));
      expect(held().status).toBe("failed");
      expect(held().redactMessage).toBeUndefined();
      for (const literal of [folder, download]) {
        expect([...shown, ...kept].join("\n")).not.toContain(literal);
      }
    });

    it("hides its scan's folder path, folder name, and download id in rejections", async () => {
      const name = "Example Series";
      details = details.map((item) =>
        String(item.id) === queueId
          ? { ...item, downloadId: "exdl-204", outputPath: "/downloads/Example Download" }
          : item,
      );
      const reasons = [
        ["Not found in /downloads/Example Series today", "Not found in [redacted] today"],
        ["Not found in /downloads/Example Download today", "Not found in [redacted] today"],
        ["No files in Example Series today", "No files in [redacted] today"],
        ["Unknown download exdl-204 today", "Unknown download [redacted] today"],
        // What the path rules hide without knowing the name stays hidden around it.
        ["Bad /downloads/Example Series/Season One Two/file.mkv now", "Bad [redacted] now"],
        ["Bad /mnt/My Big Disk/Example Series/x.mkv now", "Bad [redacted] now"],
        // Hiding the name uncovers no credential and takes no ordinary words.
        ["Bad x\u200Bpassword: sample for Example Series", "Bad x[redacted] for [redacted]"],
        [
          "Bad /downloads/Example Series today https://example.invalid/a later",
          "Bad [redacted] today [redacted] later",
        ],
        ["Not an upgrade for existing file, 3 of 4", "Not an upgrade for existing file, 3 of 4"],
      ] as const;
      row = {
        ...row,
        folderName: name,
        rejections: reasons.map(([reason]) => ({ reason, type: "permanent" })),
      };
      const candidate = await scanned(ordinary);
      expect(candidate.decision?.rejections.map(({ reason }) => reason)).toEqual(
        reasons.map(([, published]) => published),
      );
    });

    for (const [what, folder, folderName, reasons] of [
      [
        "with punctuation, one of which begins with the other",
        "/downloads/Example (2020) Series",
        "Example (2020) Series Extended",
        [
          "Not found in /downloads/Example (2020) Series today",
          "Not found in Example (2020) Series today",
          "Not found in Example (2020) Series Extended today",
          "Not found in /mnt/Example (2020) Series Extended today",
        ],
      ],
      [
        "that repeats itself, where a path takes its beginning",
        "/downloads/Example Download",
        "Example Example",
        ["Not found in /mnt/Example Example Example today"],
      ],
      [
        "that begins with a space",
        "/downloads/ Example Series",
        "Example Download",
        [" Example Series today", "Not found in /downloads/ Example Series today"],
      ],
    ] as const) {
      it(`hides a name ${what} whole in rejections`, async () => {
        details = details.map((item) =>
          String(item.id) === queueId ? { ...item, outputPath: folder } : item,
        );
        row = {
          ...row,
          folderName,
          rejections: reasons.map((reason) => ({ reason, type: "permanent" })),
        };
        const candidate = await scanned(ordinary);
        expect(candidate.decision?.rejections.map(({ reason }) => reason)).toEqual(
          reasons.map((reason) =>
            reason.startsWith("Not found") ? "Not found in [redacted] today" : "[redacted] today",
          ),
        );
      });
    }

    it("keeps a word that only begins like a known name before a hidden path", async () => {
      row = {
        ...row,
        folderName: "Example ]",
        rejections: [
          { reason: "Not found in Example /downloads/Other today", type: "permanent" },
          { reason: "Not found in Example ] today", type: "permanent" },
        ],
      };
      const candidate = await scanned(ordinary);
      expect(candidate.decision?.rejections.map(({ reason }) => reason)).toEqual([
        "Not found in Example [redacted] today",
        "Not found in [redacted] today",
      ]);
    });

    it("hides an identifier that crosses the length limit whole in rejections", async () => {
      const identifier = "a1b2c3d4".repeat(5);
      const before = "Example ".repeat(36);
      const reasons = [
        [`${before}${identifier}`, `${before}[redacted i…`],
        [`${before}${identifier} and more`, `${before}[redacted i…`],
      ] as const;
      row = { ...row, rejections: reasons.map(([reason]) => ({ reason, type: "permanent" })) };
      const candidate = await scanned(ordinary);
      expect(candidate.decision?.rejections.map(({ reason }) => reason)).toEqual(
        reasons.map(([, published]) => published),
      );
    });

    it("cuts an ordinary rejection to exactly 300 characters, and not one of that length", async () => {
      const reasons = [
        // The space before the ellipsis stays.
        ["Example text ".repeat(30), `${"Example text ".repeat(23)}…`],
        ["Example, ok.".repeat(25), "Example, ok.".repeat(25)],
      ] as const;
      row = { ...row, rejections: reasons.map(([reason]) => ({ reason, type: "permanent" })) };
      const candidate = await scanned(ordinary);
      const published = candidate.decision?.rejections.map(({ reason }) => reason);
      expect(published).toEqual(reasons.map(([, expected]) => expected));
      expect(published?.map(({ length }) => length)).toEqual([300, 300]);
    });

    it("hides an identifier far into a label whole", async () => {
      const identifier = "a1b2c3d4".repeat(5);
      row = {
        ...row,
        customFormats: [{ id: 9, name: `Example${" ".repeat(280)}${identifier}` }],
      };
      for (const [releaseGroup, published] of [
        [`Example${" ".repeat(280)}${identifier}`, "Example [redacted id]"],
        [Array(8).fill(identifier).join(" "), Array(8).fill("[redacted id]").join(" ")],
      ] as const) {
        const candidate = await scanned({ ...ordinary, releaseGroup });
        expect.soft(candidate.releaseGroup).toBe(published);
        expect.soft(candidate.customFormats).toEqual(["Example [redacted id]"]);
      }
    });

    it("quotes an undefined name a caller wrote as written", async () => {
      const candidate = await scanned(ordinary);
      for (const [mapping, reason] of [
        [{ quality: "Example/One" }, "defines no quality named “Example/One”"],
        [{ languages: ["Example/One"] }, "knows no language named “Example/One”"],
      ] as const) {
        const refused = await reprocess(candidate, mapping);
        expect(outcomeOf(refused)?.error?.message).toContain(reason);
      }
    });
  });
}
