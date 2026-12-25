import { describe, expect, it } from "vitest";
import { toolDefinitions } from "../src/tools/definitions.js";
import { isImplementedOperation, operationDefinitions } from "../src/tools/operations.js";
import { knownGaps } from "./support/mutation-matrix/known-gaps.js";
import {
  type KnownGaps,
  knownGap,
  type MutationRow,
  matrixFaults,
  mutationCaseNames,
  type ServedPair,
} from "./support/mutation-matrix/model.js";
import { mutationRows } from "./support/mutation-matrix/rows.js";

/**
 * Every implemented `arr` mutation, on every application it serves, against the
 * six cases the Testing Contract requires.
 *
 * What is served comes from the registry, so a new write path, or an
 * application added to an old one, fails here until its row gives each case as
 * a test, a reason it cannot apply, or a listed gap. An operation counts as a
 * mutation when its tool publishes itself as one, whatever effect it declares.
 */

const mutationTools = new Set<string>(
  toolDefinitions
    .filter((definition) => definition.annotations.readOnlyHint === false)
    .map((definition) => definition.name),
);

const servedPairs: readonly ServedPair[] = operationDefinitions
  .filter((operation) => mutationTools.has(operation.tool) && isImplementedOperation(operation))
  .flatMap(({ id, applications }) =>
    applications.map((application) => ({ operation: id, application })),
  );

describe("the mutation case matrix", () => {
  it("accounts for all six cases of every served mutation", () => {
    expect(servedPairs.length).toBeGreaterThan(0);
    expect(matrixFaults(servedPairs, mutationRows, knownGaps)).toEqual([]);
  });

  for (const { operation, application, cases } of mutationRows) {
    for (const name of mutationCaseNames) {
      const cell = cases[name];
      if (typeof cell === "function") {
        it(`${operation} on ${application}: ${name}`, async () => {
          expect.hasAssertions();
          await cell({ operation, application });
        });
      }
    }
  }
});

describe("the matrix check", () => {
  const pair = { operation: "job.cancel", application: "sonarr" } as const;
  const run = async () => {};
  const row: MutationRow = {
    ...pair,
    cases: {
      directApply: run,
      plannedApply: run,
      stalePlan: run,
      retry: knownGap,
      partialFailure: { notApplicable: "one job per call" },
      redaction: run,
    },
  };
  const gaps: KnownGaps = { "job.cancel sonarr retry": "no test" };

  it("passes a row whose every case is accounted for", () => {
    expect(matrixFaults([pair], [row], gaps)).toEqual([]);
  });

  it("faults a served pair with no row, and a row no mutation serves", () => {
    const radarr = { ...pair, application: "radarr" } as const;
    expect(matrixFaults([pair, radarr], [row], gaps)).toEqual([
      "job.cancel radarr: a served mutation with no row",
    ]);
    expect(matrixFaults([], [row], gaps)).toEqual([
      "job.cancel sonarr: has a row, but the registry serves no such mutation",
    ]);
    expect(matrixFaults([pair], [row, row], gaps)).toContain(
      "job.cancel sonarr: more than one row",
    );
  });

  it("faults a gap that is stale, unlisted, or of no row", () => {
    expect(
      matrixFaults([pair], [row], {
        ...gaps,
        "job.cancel sonarr redaction": "no test",
        "job.cancel sonarr partialFailure": "no test",
        "job.cancel radarr retry": "no test",
      }),
    ).toEqual([
      "job.cancel sonarr partialFailure: listed as a known gap, but the row has the case",
      "job.cancel sonarr redaction: listed as a known gap, but the row has the case",
      "job.cancel radarr retry: listed as a known gap, but no row has that case",
    ]);
    expect(matrixFaults([pair], [row], {})).toEqual([
      "job.cancel sonarr retry: marked a known gap, but not listed as one",
    ]);
  });

  it("faults a row missing one case", () => {
    const { redaction: _dropped, ...rest } = row.cases;
    const cases = rest as MutationRow["cases"];
    expect(matrixFaults([pair], [{ ...row, cases }], gaps)).toEqual([
      "job.cancel sonarr redaction: the row has no such case",
    ]);
  });

  it("faults a cell that is not a test, a reason, or a known gap", () => {
    const smuggled: readonly unknown[] = [
      "a test title",
      true,
      null,
      {},
      { notApplicable: true },
      Symbol("known gap"),
    ];
    for (const cell of smuggled) {
      const cases = { ...row.cases, redaction: cell } as MutationRow["cases"];
      expect(matrixFaults([pair], [{ ...row, cases }], gaps), String(cell)).toEqual([
        "job.cancel sonarr redaction: neither a test, a reason, nor a known gap",
      ]);
    }
  });

  it("faults a reason or a note left empty", () => {
    const unexplained = { ...row, cases: { ...row.cases, redaction: { notApplicable: " " } } };
    expect(matrixFaults([pair], [unexplained], { "job.cancel sonarr retry": "" })).toEqual([
      "job.cancel sonarr redaction: not applicable for no stated reason",
      "job.cancel sonarr retry: a known gap with no note",
    ]);
  });
});
