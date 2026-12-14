export type ConcurrencyRun = <T>(
  task: () => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

/**
 * Queue individual pages so initial dispatch precedes pagination and retries.
 * Cancellation removes queued callers immediately without leaking slots.
 */
export function createConcurrencyLimiter(limit: number): ConcurrencyRun {
  let active = 0;
  const waiting: (() => void)[] = [];

  return async function run<T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const entry = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = waiting.indexOf(entry);
          if (idx !== -1) waiting.splice(idx, 1);
          reject(signal?.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        waiting.push(entry);
      });
    } else {
      active++;
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
