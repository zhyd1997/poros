export interface RequestLifecycleOptions {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly deadlineAtMs?: number;
  readonly now?: () => number;
}

export interface RequestLifecycle {
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number | undefined;
  readonly remainingMs: () => number | undefined;
  readonly isCallerCancelled: () => boolean;
  readonly isTimedOut: () => boolean;
  readonly dispose: () => void;
}

export function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Request aborted", "AbortError");
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

export function isTimeoutError(
  error: unknown,
  lifecycle?: Pick<RequestLifecycle, "isTimedOut">,
): boolean {
  if (lifecycle?.isTimedOut()) return true;
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return true;
  }
  if (error instanceof Error && error.name === "TimeoutError") return true;
  return false;
}

/**
 * Race any async operation against an AbortSignal without leaking event
 * listeners or leaving unhandled rejections if the underlying promise settles
 * late after abort.
 */
export function raceWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Prevent unhandled rejection from the abandoned promise.
    void promise.catch(() => {});
    return Promise.reject(abortReasonOf(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReasonOf(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Create a single, non-resetting request lifecycle controller composing caller
 * cancellation (`signal`) with an overall host deadline (`deadlineMs` and/or
 * `deadlineAtMs`). Distinguishes caller cancellation from host timeout and
 * guarantees timer cleanup via idempotent `dispose()`.
 */
export function createRequestLifecycle(
  options: RequestLifecycleOptions = {},
): RequestLifecycle {
  const now = options.now ?? (() => Date.now());
  const startMs = now();

  let deadlineAtMs: number | undefined;
  if (options.deadlineAtMs !== undefined && options.deadlineMs !== undefined) {
    deadlineAtMs = Math.min(options.deadlineAtMs, startMs + options.deadlineMs);
  } else if (options.deadlineAtMs !== undefined) {
    deadlineAtMs = options.deadlineAtMs;
  } else if (options.deadlineMs !== undefined) {
    deadlineAtMs = startMs + options.deadlineMs;
  }

  const callerSignal = options.signal;
  const deadlineController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const abortDeadline = () => {
    if (!deadlineController.signal.aborted) {
      deadlineController.abort(
        new DOMException("Request exceeded lifecycle deadline", "TimeoutError"),
      );
    }
  };

  if (deadlineAtMs !== undefined) {
    const initialRemaining = deadlineAtMs - startMs;
    if (initialRemaining <= 0) {
      abortDeadline();
    } else if (!callerSignal?.aborted) {
      timer = setTimeout(abortDeadline, initialRemaining);
    }
  }

  let signal: AbortSignal;
  if (callerSignal && deadlineAtMs !== undefined) {
    signal = AbortSignal.any([callerSignal, deadlineController.signal]);
  } else if (callerSignal) {
    signal = callerSignal;
  } else if (deadlineAtMs !== undefined) {
    signal = deadlineController.signal;
  } else {
    signal = deadlineController.signal;
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  // Stop timer promptly if caller cancels first.
  if (callerSignal && timer !== undefined) {
    if (callerSignal.aborted) {
      dispose();
    } else {
      callerSignal.addEventListener("abort", dispose, { once: true });
    }
  }

  return {
    signal,
    deadlineAtMs,
    remainingMs: () =>
      deadlineAtMs === undefined
        ? undefined
        : Math.max(0, deadlineAtMs - now()),
    isCallerCancelled: () => Boolean(callerSignal?.aborted),
    isTimedOut: () =>
      deadlineController.signal.aborted && !callerSignal?.aborted,
    dispose,
  };
}
