/**
 * One in-flight JSON-RPC on the live MCP session.
 * Overlapping chat_get + add_allowed_dir (folder drop) can reset Streamable HTTP
 * and look like the orchestrator died.
 */
export function createRpcQueue() {
  let tail: Promise<void> = Promise.resolve();
  return function enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = tail.then(() => {
      signal?.throwIfAborted();
      return fn();
    });
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}
