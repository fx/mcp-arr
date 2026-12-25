/**
 * The fastest of several timed runs of `work` and of `baseline`, taking turns
 * after one untimed run each: a paused or busy worker can only lengthen a run,
 * so the fastest is the one nearest the work itself, and taking turns lets
 * both sides of the comparison see the same machine. Many runs of a long text
 * can pass the default timeout on a loaded runner, so callers set a longer one:
 * the comparison, not the timeout, is the check.
 */
export function fastest(work: () => unknown, baseline: () => unknown): readonly [number, number] {
  const timed = (run: () => unknown) => {
    const start = performance.now();
    run();
    return performance.now() - start;
  };
  work();
  baseline();
  let best: [number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let run = 0; run < 7; run += 1) {
    best = [Math.min(best[0], timed(work)), Math.min(best[1], timed(baseline))];
  }
  return best;
}
