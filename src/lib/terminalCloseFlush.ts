/** Give terminal snapshots a chance to finish without trapping the window open. */
export async function flushBeforeClose(writers: Iterable<() => Promise<void>>, timeoutMs = 2000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(Array.from(writers, (save) => Promise.resolve().then(save))),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Main stays alive in the tray; detached workspaces can be destroyed after saving. */
export async function checkpointWindowClose(label: string, writers: Iterable<() => Promise<void>>, destroy: () => Promise<void>): Promise<void> {
  await flushBeforeClose(writers);
  if (label !== "main") await destroy();
}
