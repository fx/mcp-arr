import type { ApplicationId } from "../../../src/applications.js";
import type { OperationId } from "../../../src/tools/operations.js";

/** The six cases the Testing Contract requires of every `arr` toolset mutation. */
export const mutationCaseNames = [
  "directApply",
  "plannedApply",
  "stalePlan",
  "retry",
  "partialFailure",
  "redaction",
] as const;

export type MutationCaseName = (typeof mutationCaseNames)[number];

/** One case as a test the matrix runs itself. */
export type CaseFunction = () => Promise<void>;

/** Marks a case no test runs yet. Legal only while `knownGaps` lists it. */
export const knownGap: unique symbol = Symbol("known gap");

export type MutationCase = CaseFunction | { readonly notApplicable: string } | typeof knownGap;

/** Every case is required, so a row that leaves one out does not compile. */
export type MutationCases = Readonly<Record<MutationCaseName, MutationCase>>;

export interface ServedPair {
  readonly operation: OperationId;
  readonly application: ApplicationId;
}

export interface MutationRow extends ServedPair {
  readonly cases: MutationCases;
}

export type GapKey = `${OperationId} ${ApplicationId} ${MutationCaseName}`;

/** One entry per pair and case. A repeated key does not compile. */
export type KnownGaps = Readonly<Partial<Record<GapKey, string>>>;

/** What is wrong with a matrix, one line per fault, and nothing when it is complete. */
export function matrixFaults(
  served: readonly ServedPair[],
  rows: readonly MutationRow[],
  gaps: KnownGaps,
): readonly string[] {
  const faults: string[] = [];
  const servedPairs = new Set(served.map(pairOf));
  const rowPairs = new Set<string>();
  const unclaimed = new Set(Object.keys(gaps));

  for (const row of rows) {
    const pair = pairOf(row);
    if (rowPairs.has(pair)) {
      faults.push(`${pair}: more than one row`);
    }
    rowPairs.add(pair);
    if (!servedPairs.has(pair)) {
      faults.push(`${pair}: has a row, but the registry serves no such mutation`);
    }
    for (const name of mutationCaseNames) {
      const key = `${pair} ${name}` as GapKey;
      const cell: MutationCase | undefined = row.cases[name];
      const listed = unclaimed.delete(key);
      if (cell === undefined) {
        faults.push(`${key}: the row has no such case`);
      } else if (cell === knownGap) {
        if (!listed) {
          faults.push(`${key}: marked a known gap, but not listed as one`);
        }
      } else if (listed) {
        faults.push(`${key}: listed as a known gap, but the row has the case`);
      }
      if (typeof cell === "object" && cell.notApplicable.trim() === "") {
        faults.push(`${key}: not applicable for no stated reason`);
      }
    }
  }

  for (const pair of servedPairs) {
    if (!rowPairs.has(pair)) {
      faults.push(`${pair}: a served mutation with no row`);
    }
  }
  for (const key of unclaimed) {
    faults.push(`${key}: listed as a known gap, but no row has that case`);
  }
  for (const [key, note] of Object.entries(gaps)) {
    if (note.trim() === "") {
      faults.push(`${key}: a known gap with no note`);
    }
  }
  return faults;
}

function pairOf({ operation, application }: ServedPair): string {
  return `${operation} ${application}`;
}
