import { onTestFinished } from "vitest";
import { getCurrentTest } from "vitest/suite";

/**
 * Runs the check after all of the test's cleanup, which can still send requests.
 * Vitest calls these last registered first, so the check goes to the front of
 * its internal list. injected-failures.test.ts fails if that stops working.
 */
function onCleanupFinished(check: () => void): void {
  onTestFinished(check);
  const callbacks = (getCurrentTest() as { onFinished?: unknown[] } | undefined)?.onFinished;
  const registered = callbacks?.pop();
  if (registered === undefined) throw new Error("Vitest no longer lists its onTestFinished calls");
  callbacks?.unshift(registered);
}

/**
 * Watches the failures injected into one stand-in until the running test ends.
 * The returned function adds a failure, and returns what the stand-in calls
 * each time it answers a request with it.
 *
 * A failure that answered fewer requests than it was installed for fails the
 * test, since the step it was meant for was not reached. `neverServed` is for a
 * test proving that a request is not sent, or is answered some other way: there
 * the failure must answer none. Requests the test's cleanup sends count too.
 */
export function watchFailures() {
  const watched: { failure: string; times: number; neverServed: boolean; served: number }[] = [];
  onCleanupFinished(() => {
    const problems = watched.flatMap(({ failure, times, neverServed, served }) => {
      if (neverServed) {
        return served > 0 ? [`Injected failure marked neverServed was served: ${failure}`] : [];
      }
      return served < times
        ? [`Injected failure was served ${served} of ${times} times: ${failure}`]
        : [];
    });
    if (problems.length > 0) throw new Error(problems.join("\n"));
  });
  return (
    failure: string,
    {
      times = 1,
      neverServed = false,
    }: { readonly times?: number | undefined; readonly neverServed?: boolean | undefined } = {},
  ): (() => void) => {
    const entry = { failure, times, neverServed, served: 0 };
    watched.push(entry);
    return () => {
      entry.served += 1;
    };
  };
}
