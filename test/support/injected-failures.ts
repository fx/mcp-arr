import { onTestFinished } from "vitest";

/**
 * Watches one injected failure until the running test ends, and returns what
 * its stand-in calls each time it answers a request with it.
 *
 * A failure that answered fewer requests than it was installed for fails the
 * test, since the step it was meant for was not reached. `neverServed` is for a
 * test proving that a request is not sent, or is answered some other way: there
 * the failure must answer none.
 */
export function watchFailure(
  failure: string,
  {
    times = 1,
    neverServed = false,
  }: { readonly times?: number | undefined; readonly neverServed?: boolean | undefined } = {},
): () => void {
  let served = 0;
  onTestFinished(() => {
    if (neverServed && served > 0) {
      throw new Error(`Injected failure marked neverServed was served: ${failure}`);
    }
    if (!neverServed && served < times) {
      throw new Error(`Injected failure was served ${served} of ${times} times: ${failure}`);
    }
  });
  return () => {
    served += 1;
  };
}
