export type MaybePromise<T = void> = T | PromiseLike<T>;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

/**
 * Run a logging side effect without throwing or leaving rejected Promises.
 * Synchronous results stay on the current turn; Promise rejections are
 * swallowed without awaiting the operation.
 */
export function isolateSideEffect(run: () => unknown): void {
  try {
    const result = run();
    if (isPromiseLike(result)) {
      void Promise.resolve(result).then(undefined, () => {});
    }
  } catch {
    // Logging must never change business results.
  }
}
