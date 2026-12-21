export interface RequestLifecycleOptions {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly deadlineAtMs?: number;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, ms: number) => () => void;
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

function resolveDeadlineAtMs(
  options: RequestLifecycleOptions,
  startMs: number,
): number | undefined {
  if (options.deadlineAtMs !== undefined && options.deadlineMs !== undefined) {
    return Math.min(options.deadlineAtMs, startMs + options.deadlineMs);
  }
  if (options.deadlineAtMs !== undefined) return options.deadlineAtMs;
  if (options.deadlineMs !== undefined) return startMs + options.deadlineMs;
  return undefined;
}

function composeLifecycleSignal(
  callerSignal: AbortSignal | undefined,
  deadlineSignal: AbortSignal,
  hasDeadline: boolean,
): AbortSignal {
  if (callerSignal && hasDeadline) {
    return AbortSignal.any([callerSignal, deadlineSignal]);
  }
  return callerSignal ?? deadlineSignal;
}

function defaultSchedule(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

/**
 * Create a single, non-resetting request lifecycle controller composing caller
 * cancellation (`signal`) with an overall host deadline (`deadlineMs` and/or
 * `deadlineAtMs`). Evaluates clock-based deadline expiration synchronously so
 * delayed timer callbacks or injected clocks never grant extra execution budget.
 */
export function createRequestLifecycle(
  options: RequestLifecycleOptions = {},
): RequestLifecycle {
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? defaultSchedule;
  const startMs = now();
  const deadlineAtMs = resolveDeadlineAtMs(options, startMs);
  const callerSignal = options.signal;
  const deadlineController = new AbortController();
  let clearTimer: (() => void) | undefined;
  let disposed = false;

  const stopTimer = () => {
    if (clearTimer) {
      const clear = clearTimer;
      clearTimer = undefined;
      clear();
    }
  };
  const abortDeadline = () => {
    stopTimer();
    if (!deadlineController.signal.aborted) {
      deadlineController.abort(
        new DOMException("Request exceeded lifecycle deadline", "TimeoutError"),
      );
    }
  };
  const syncDeadlineExpiration = (): boolean => {
    if (callerSignal?.aborted) return false;
    if (deadlineController.signal.aborted) return true;
    if (deadlineAtMs !== undefined && Math.floor(deadlineAtMs - now()) <= 0) {
      abortDeadline();
      return true;
    }
    return false;
  };
  if (deadlineAtMs !== undefined) {
    const initialRemaining = deadlineAtMs - startMs;
    if (Math.floor(initialRemaining) <= 0) {
      abortDeadline();
    } else if (!callerSignal?.aborted) {
      clearTimer = schedule(abortDeadline, initialRemaining);
    }
  }
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    callerSignal?.removeEventListener("abort", dispose);
  };
  if (callerSignal && clearTimer) {
    if (callerSignal.aborted) dispose();
    else callerSignal.addEventListener("abort", dispose, { once: true });
  }
  return {
    signal: composeLifecycleSignal(
      callerSignal,
      deadlineController.signal,
      deadlineAtMs !== undefined,
    ),
    deadlineAtMs,
    remainingMs: () => {
      if (deadlineAtMs === undefined) return undefined;
      const rem = deadlineAtMs - now();
      if (Math.floor(rem) <= 0) {
        syncDeadlineExpiration();
        return 0;
      }
      return rem;
    },
    isCallerCancelled: () => Boolean(callerSignal?.aborted),
    isTimedOut: syncDeadlineExpiration,
    dispose,
  };
}
