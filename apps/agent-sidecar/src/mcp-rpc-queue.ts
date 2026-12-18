/**
 * One in-flight JSON-RPC on the live MCP session.
 * Overlapping chat_get + add_allowed_dir (folder drop) can reset Streamable HTTP
 * and look like the orchestrator died.
 */
export function createRpcQueue() {
  let tail: Promise<void> = Promise.resolve();
  return function enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let started = false;
    const run = tail.then(() => {
      signal?.throwIfAborted();
      started = true;
      return fn();
    });
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    if (!signal) return run;
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (!started) reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      run.then(resolve, reject).then(() => signal.removeEventListener("abort", abort));
    });
  };
}
