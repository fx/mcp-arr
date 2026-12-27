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
import { jsonResponse } from "./library.js";
import { call, onlyOutcome } from "./mutation-matrix/activity-cases.js";
import { createTestToolContext } from "./tool-context.js";

/**
 * An instance whose writes a test can hold, refuse, or lose the answer to, with
 * the reads that find something to write to.
 */

export type Args = Record<string, unknown>;
export type Tool = (typeof operationDefinitions)[number]["tool"];
/** What happens to a write: answered, never arrived, or not yet. */
export type Fate = "answered" | "vanished" | "late";
export interface Row extends Args {
  readonly reference: string;
}

interface Listed {
  readonly id: number;
}

interface Title extends Partial<Listed> {
  readonly tvdbId: number;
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
  let answer:
    | ((route: string, method: string, url: URL) => Promise<Response> | undefined)
    | undefined;
  let answered = () => {};
  const wire = {
    get fate(): Fate {
      return fate;
    },
    /** A write must then lose its answer before the test ends. */
    set fate(next) {
      fate = next;
      if (next !== "answered") {
        lost = watchFailure(`a write whose answer was lost: ${next}`);
      }
    },
    /** Every write sent, by method and route. A scan re-decided is a read. */
    writes: [] as string[],
    /** Carries out the writes that had not arrived yet. */
    arrive: async () => {},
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
  const commands: unknown[] = [];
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
      const replaced = answer?.(route, method, url);
      if (replaced !== undefined) {
        answered();
        return replaced;
      }
      const episode = /^episode\/(\d+)$/u.exec(route)?.[1];
      if (!write && episode !== undefined) {
        // The stand-in serves its episodes in lists only.
        const listed = async (route: string) =>
          (await fetch(new URL(`${prefix}${route}`, url), init)).json();
        const every = (await listed("episode")) as readonly Listed[];
        return jsonResponse(every.find(({ id }) => id === Number(episode)));
      }
      if (!write) {
        const answer = await fetch(input, init);
        const sought = /^tvdb:(\d+)$/u.exec(url.searchParams.get("term") ?? "")?.[1];
        if (route === "series/lookup" && sought !== undefined) {
          // The stand-in answers every term alike, and names no series it holds.
          const read = async (from: Response) => (await from.json()) as readonly Title[];
          const held = await read(await fetch(new URL(`${prefix}series`, url), init));
          return jsonResponse(
            (await read(answer))
              .filter(({ tvdbId }) => tvdbId === Number(sought))
              .map((title) => ({
                ...title,
                id: held.find(({ tvdbId }) => tvdbId === title.tvdbId)?.id,
              })),
          );
        }
        // The stand-in keeps a started command apart from the ones it lists.
        return route === "command"
          ? jsonResponse([...((await answer.json()) as unknown[]), ...commands])
          : answer;
      }
      if (fate === "vanished") {
        lost();
        throw new Error("connection reset");
      }
      const carryOut = async () => {
        const answer = await fetch(input, init);
        if (route === "command") {
          commands.push(await answer.clone().json());
        }
        return answer;
      };
      if (fate === "late") {
        lost();
        wire.arrive = async () => void (await carryOut());
        throw new Error("connection reset");
      }
      return carryOut();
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
