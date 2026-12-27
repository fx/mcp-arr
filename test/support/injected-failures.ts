import { onTestFinished } from "vitest";

/**
 * Watches the failures injected into one stand-in until the running test ends.
 * The returned function adds a failure, and returns what the stand-in calls
 * each time it answers a request with it.
 *
 * A failure that answered fewer requests than it was installed for fails the
 * test, since the step it was meant for was not reached. `neverServed` is for a
 * test proving that a request is not sent, or is answered some other way: there
 * the failure must answer none.
 *
 * Call this as the stand-in is created. Callbacks run last registered first, so
 * the check then follows any cleanup the test registers for the stand-in. Cleanup
 * registered earlier runs after the check: adding a failure there throws, and so
 * does answering a request with one marked `neverServed`.
 */
export function watchFailures() {
  const watched: { failure: string; times: number; neverServed: boolean; served: number }[] = [];
  let checked = false;
  const wronglyServed = (failure: string) =>
    `Injected failure marked neverServed was served: ${failure}`;
  onTestFinished(() => {
    checked = true;
    const problems = watched.flatMap(({ failure, times, neverServed, served }) => {
      if (neverServed) {
        return served > 0 ? [wronglyServed(failure)] : [];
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
    if (checked) throw new Error(`Injected failure was installed after the check: ${failure}`);
    const entry = { failure, times, neverServed, served: 0 };
    watched.push(entry);
    return () => {
      entry.served += 1;
      if (checked && neverServed) throw new Error(wronglyServed(failure));
    };
  };
}
