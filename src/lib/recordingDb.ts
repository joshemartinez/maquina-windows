/** Recordings are bigger than localStorage can hold next to the workspaces, so they live in IndexedDB. */

export interface RecEvent {
  /** milliseconds since the recording started */
  t: number;
  kind: "command" | "output" | "url" | "snapshot" | "note";
  terminalId?: string;
  terminal?: string;
  text?: string;
  /** snapshot commit */
  hash?: string;
  /** previous snapshot, to show what changed in between */
  prevHash?: string;
  stat?: { files: number; added: number; removed: number };
}

export interface Recording {
  id: string;
  name: string;
  repo: string;
  startedAt: number;
  endedAt?: number;
  events: RecEvent[];
}

const DB_NAME = "maquina_recordings";
const STORE = "recordings";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export const saveRecording = (r: Recording) => run("readwrite", (s) => s.put(r)).then(() => undefined);
export const deleteRecording = (id: string) => run("readwrite", (s) => s.delete(id)).then(() => undefined);
export const loadRecording = (id: string) => run<Recording | undefined>("readonly", (s) => s.get(id));

export async function listRecordings(): Promise<Recording[]> {
  const all = await run<Recording[]>("readonly", (s) => s.getAll());
  return all.sort((a, b) => b.startedAt - a.startedAt);
}
