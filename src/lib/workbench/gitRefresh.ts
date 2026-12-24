/** One Git query at a time; changes during a query request a single follow-up. */
export function createGitRefreshQueue<T>(query: () => Promise<T>, publish: (value: T) => void, failed: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let running = false;
  let pending = false;
  const run = async () => {
    timer = undefined;
    if (disposed) return;
    pending = false;
    running = true;
    try {
      const value = await query();
      if (!disposed) publish(value);
    } catch {
      if (!disposed) failed();
    } finally {
      running = false;
      if (pending) refresh();
    }
  };
  const refresh = () => {
    if (disposed) return;
    pending = true;
    if (running) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void run(); }, 120);
  };
  return {
    refresh,
    dispose() { disposed = true; pending = false; clearTimeout(timer); },
  };
}
