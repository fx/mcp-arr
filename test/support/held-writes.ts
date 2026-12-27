import { afterEach } from "vitest";
import { describeApplication, type MediaApplication } from "../../src/applications.js";
import { findToolDefinition } from "../../src/tools/definitions.js";
import type { operationDefinitions } from "../../src/tools/operations.js";
import { watchFailures } from "./injected-failures.js";
import {
  type FixtureInstance,
  instanceEnvironment,
  startFixtureInstance,
} from "./instance-server.js";
import { call, onlyOutcome } from "./mutation-matrix/activity-cases.js";
import { createTestToolContext } from "./tool-context.js";

/**
 * An instance whose writes a test can hold, refuse, or lose the answer to, with
 * the reads that find something to write to.
 */

export type Args = Record<string, unknown>;
export type Tool = (typeof operationDefinitions)[number]["tool"];
/** What happens to a write: answered, or never arrived. */
export type Fate = "answered" | "vanished";
export interface Row extends Args {
  readonly reference: string;
}

const started: FixtureInstance[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

export async function upstream(application: MediaApplication = "sonarr") {
  const instance = await startFixtureInstance(application);
  started.push(instance);
  const prefix = `${describeApplication(application).apiBasePath}/`;
  const watchFailure = watchFailures();
  let fate: Fate = "answered";
  let lost = () => {};
  let answer: ((route: string, method: string) => Promise<Response> | undefined) | undefined;
  let answered = () => {};
  const wire = {
    get fate(): Fate {
      return fate;
    },
    /** A write must then lose its answer before the test ends. */
    set fate(next) {
      fate = next;
      if (next === "vanished") {
        lost = watchFailure("a write that never arrived");
      }
    },
    /** Every write sent, by method and route. A scan re-decided is a read. */
    writes: [] as string[],
    /** What a request waits for before it is sent, if anything. */
    waits: undefined as ((route: string, method: string) => Promise<void> | undefined) | undefined,
    /** Answers requests in place of the instance, and must answer at least one. */
    set answer(next: typeof answer) {
      answer = next;
      if (next !== undefined) {
        answered = watchFailure("a request answered in place of the instance");
      }
    },
  };
  const context = createTestToolContext({
    environment: instanceEnvironment([instance]),
    fetch: async (input, init) => {
      const url = new URL(input);
      const route = url.pathname.replace(prefix, "");
      const method = String(init.method);
      const write = method !== "GET" && route !== "manualimport";
      if (write) {
        wire.writes.push(`${method} ${route}`);
      }
      await wire.waits?.(route, method);
      const replaced = answer?.(route, method);
      if (replaced !== undefined) {
        answered();
        return replaced;
      }
      if (write && fate === "vanished") {
        lost();
        throw new Error("connection reset");
      }
      return fetch(input, init);
    },
  });
  const run = (tool: Tool, args: Args) => {
    const definition = findToolDefinition(tool);
    if (definition === undefined) {
      throw new Error(`No tool named ${tool}`);
    }
    return call(definition, context, args);
  };
  const rows = async (tool: Tool, args: Args): Promise<readonly Row[]> => {
    const result = await run(tool, { ...args, applications: [application] });
    const outcome = onlyOutcome(result);
    if (outcome.status !== "ok") {
      throw new Error(`The read did not succeed: ${JSON.stringify(outcome.error)}`);
    }
    const data = outcome.data as { items?: readonly Row[]; candidates?: readonly Row[] };
    return data.items ?? data.candidates ?? [];
  };
  return { instance, context, wire, run, rows, application };
}

export type Upstream = Awaited<ReturnType<typeof upstream>>;

export function first(rows: readonly Row[], matches: (row: Row) => boolean = () => true): Row {
  const found = rows.find(matches);
  if (found === undefined) {
    throw new Error("The read listed no such row");
  }
  return found;
}

export const library = (given: Upstream, args: Args) => given.rows("arr_library_query", args);
export const activity = (given: Upstream, args: Args) => given.rows("arr_activity_query", args);
export const series = async (given: Upstream) =>
  first(
    await library(given, { view: "series", detail: "full" }),
    (row) => row.title === "Example Series",
  );
export const queued = async (given: Upstream, id: string) =>
  first(await activity(given, { view: "queue" }), (row) => row.id === id);
export const importable = async (given: Upstream) =>
  first(
    await given.rows("arr_import_inspect", {
      source: "queue_item",
      queue: (await queued(given, "502")).reference,
    }),
    (row) => (row.decision as { importable: boolean }).importable,
  );
