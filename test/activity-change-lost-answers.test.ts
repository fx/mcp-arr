import { afterEach, describe, expect, it } from "vitest";
import { describeApplication, type MediaApplication } from "../src/applications.js";
import {
  type FixtureInstance,
  type FixtureInstanceOptions,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { jsonResponse } from "./support/library.js";
import {
  activityChange,
  call,
  onlyOutcome,
  referenceOf,
} from "./support/mutation-matrix/activity-cases.js";
import { createTestToolContext } from "./support/tool-context.js";

/**
 * `arr_activity_change` where the instance never answered a write: what a later
 * read has to show before the change is reported as applied.
 */

const applications = ["sonarr", "radarr", "lidarr"] as const;

const started: FixtureInstance[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

interface Requests {
  /** Every write sent and every read after the setup, in order. */
  readonly log: string[];
  /** How many writes were sent. */
  sent: number;
}

interface Upstream extends FixtureInstanceOptions {
  /** Whether a write whose answer is lost reaches the instance; it does by default. */
  readonly applies?: () => boolean;
  /** Whether the answer to a write is lost; it is by default. */
  readonly loses?: (route: string) => boolean;
  /** Answers a read in place of the instance. */
  readonly read?: (route: string, query: URLSearchParams, sent: number) => unknown;
}

async function upstream(application: MediaApplication, options: Upstream = {}) {
  const { applies = () => true, loses = () => true, read, ...instanceOptions } = options;
  const instance = await startFixtureInstance(application, instanceOptions);
  started.push(instance);
  const prefix = `${describeApplication(application).apiBasePath}/`;
  const requests: Requests = { log: [], sent: 0 };
  const context = createTestToolContext({
    environment: instanceEnvironment([instance]),
    fetch: async (input, init) => {
      const url = new URL(input);
      const route = url.pathname.replace(prefix, "");
      requests.log.push(`${init.method} ${route}${url.search}`);
      if (init.method === "GET") {
        const answer = read?.(route, url.searchParams, requests.sent);
        if (answer === undefined) {
          return fetch(input, init);
        }
        return answer instanceof Response ? answer : jsonResponse(answer);
      }
      requests.sent += 1;
      if (!loses(route)) {
        return fetch(input, init);
      }
      if (applies()) {
        await fetch(input, init);
      }
      throw new Error("connection reset");
    },
  });
  return { instance, context, requests };
}

describe("a blocklist removal whose answer was lost", () => {
  const blocked = { sonarr: 7001, radarr: 7101, lidarr: 85 } as const;
  const removal = (records: readonly string[]) => ({
    intent: "remove_blocklist_record",
    mode: "apply",
    records,
  });

  it.each(applications)(
    "succeeds on %s once a whole read no longer lists it",
    async (application) => {
      const { instance, context, requests } = await upstream(application);
      const reference = await referenceOf(context, "blocklist", blocked[application], application);

      const result = await call(activityChange, context, removal([reference]));

      expect(onlyOutcome(result).items?.[0]).toMatchObject({
        status: "ok",
        warnings: [
          "the answer to this write was lost, and re-reading the instance confirmed it applied",
        ],
      });
      expect(result.mutation?.receipt?.state).toBe("succeeded");
      expect(instance.removedBlocklist).toEqual([blocked[application]]);
      expect(requests.log.slice(-2)).toEqual([
        `DELETE blocklist/${blocked[application]}`,
        "GET blocklist?page=1&pageSize=5000&sortDirection=descending&sortKey=date",
      ]);
    },
  );

  it.each(
    applications.flatMap((application) =>
      (
        [
          ["reports no total", { records: [] }],
          ["reports more records than it holds", { records: [], totalRecords: 1 }],
          ["names a record with no id", { records: [{}], totalRecords: 1 }],
        ] as const
      ).map(([name, body]) => [application, name, body] as const),
    ),
  )("stays unknown on %s where the read %s", async (application, _case, body) => {
    const { context } = await upstream(application, {
      read: (route, _query, sent) => (route === "blocklist" && sent > 0 ? body : undefined),
    });
    const reference = await referenceOf(context, "blocklist", blocked[application], application);

    const result = await call(activityChange, context, removal([reference]));

    expect(onlyOutcome(result).items?.[0]?.status).toBe("error");
    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
  });

  it("stays unknown where the read fails", async () => {
    const { context } = await upstream("sonarr", {
      read: (route, _query, sent) =>
        route === "blocklist" && sent > 0 ? jsonResponse({ message: "busy" }, 500) : undefined,
    });
    const reference = await referenceOf(context, "blocklist", blocked.sonarr, "sonarr");

    const result = await call(activityChange, context, removal([reference]));

    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
  });

  it.each(applications)(
    "stays unknown on %s while the record is listed, and is sent again only for a new reference",
    async (application) => {
      let reaches = false;
      const { instance, context, requests } = await upstream(application, {
        applies: () => reaches,
        loses: () => !reaches,
      });
      const id = blocked[application];
      const reference = await referenceOf(context, "blocklist", id, application);

      const first = await call(activityChange, context, removal([reference]));
      expect(onlyOutcome(first).items?.[0]?.status).toBe("error");
      expect(first.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(requests.sent).toBe(1);

      reaches = true;
      const repeated = await call(activityChange, context, removal([reference]));
      expect(repeated.mutation?.receipt).toEqual(first.mutation?.receipt);
      expect(requests.sent).toBe(1);

      const fresh = await referenceOf(context, "blocklist", id, application);
      const retried = await call(activityChange, context, removal([fresh]));
      expect(retried.mutation?.receipt?.state).toBe("succeeded");
      expect(requests.sent).toBe(2);
      expect(instance.removedBlocklist).toEqual([id]);
    },
  );
});
