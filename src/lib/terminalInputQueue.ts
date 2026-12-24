/** Serialize input per session and cancel old pastes before a process id is reused. */
export class TerminalInputQueue {
  private pending = new Map<string, Promise<void>>();
  private epochs = new Map<string, number>();
  private closed = new Set<string>();
  private send: (id: string, data: string) => Promise<void>;
  constructor(send: (id: string, data: string) => Promise<void>) { this.send = send; }

  write(id: string, data: string): Promise<void> {
    if (this.closed.has(id)) return Promise.reject(new Error("La entrada de esta sesión está cerrada"));
    const epoch = this.epochs.get(id) ?? 0;
    const previous = this.pending.get(id) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      for (let start = 0; start < data.length;) {
        if ((this.epochs.get(id) ?? 0) !== epoch) throw new Error("La entrada se canceló al cerrar la sesión");
        let end = Math.min(data.length, start + 16384);
        if (end < data.length && data.charCodeAt(end - 1) >= 0xd800 && data.charCodeAt(end - 1) <= 0xdbff) end--;
        await this.send(id, data.slice(start, end));
        start = end;
      }
    });
    this.pending.set(id, task);
    const clean = () => { if (this.pending.get(id) === task) this.pending.delete(id); };
    void task.then(clean, clean);
    return task;
  }

  async cancel(id: string): Promise<void> {
    this.closed.add(id);
    this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1);
    await this.pending.get(id)?.catch(() => {});
  }
  open(id: string): void { this.closed.delete(id); }
}
