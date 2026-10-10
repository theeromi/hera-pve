/** Runs at most `max` tasks at once; the rest wait in order. */
export function createLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];

  const next = () => {
    if (active >= max) return;
    const run = waiting.shift();
    if (run) run();
  };

  return function limit<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        active++;
        task()
          .then(resolve, reject)
          .finally(() => {
            active--;
            next();
          });
      });
      next();
    });
  };
}
