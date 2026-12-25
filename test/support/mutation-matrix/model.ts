import type { ApplicationId } from "../../../src/applications.js";
import type { OperationId } from "../../../src/tools/operations.js";

/**
 * The six cases the Testing Contract requires of every `arr` toolset mutation.
 *
 * `partialFailure` is one call that names several records, not all of which it
 * can act on. Its test shows either that each outcome is reported apart, or
 * that the whole call is refused with nothing sent.
 */
export const mutationCaseNames = [
  "directApply",
  "plannedApply",
  "stalePlan",
  "retry",
  "partialFailure",
  "redaction",
] as const;

export type MutationCaseName = (typeof mutationCaseNames)[number];

/** One case as a test the matrix runs itself, on the pair of the row it is in. */
export type CaseFunction = (pair: ServedPair) => Promise<void>;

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
      const cell: unknown = row.cases[name];
      const listed = unclaimed.delete(key);
      if (cell === undefined) {
        faults.push(`${key}: the row has no such case`);
      } else if (!isCase(cell)) {
        faults.push(`${key}: neither a test, a reason, nor a known gap`);
      } else if (cell === knownGap) {
        if (!listed) {
          faults.push(`${key}: marked a known gap, but not listed as one`);
        }
      } else if (listed) {
        faults.push(`${key}: listed as a known gap, but the row has the case`);
      }
      if (hasReason(cell) && cell.notApplicable.trim() === "") {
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

/** Checked at runtime too, since an untyped value can stand in any cell. */
function isCase(cell: unknown): cell is MutationCase {
  return typeof cell === "function" || cell === knownGap || hasReason(cell);
}

function hasReason(cell: unknown): cell is { readonly notApplicable: string } {
  return (
    typeof cell === "object" &&
    cell !== null &&
    "notApplicable" in cell &&
    typeof cell.notApplicable === "string"
  );
}

function pairOf({ operation, application }: ServedPair): string {
  return `${operation} ${application}`;
}
