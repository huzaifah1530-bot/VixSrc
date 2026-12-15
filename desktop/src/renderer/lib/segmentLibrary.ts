// Recorded fingerprints, one entry per segment (the desktop counterpart of
// iOS's SegmentLibrary). They stay on this PC; the title settings only hold
// each segment's description.
import { decodePrint, encodePrint, type SegmentPrint } from '@shared/segments'

const DB = 'vela-segments'
const STORE = 'prints'

let opened: Promise<IDBDatabase> | null = null
function db(): Promise<IDBDatabase> {
  if (!opened) {
    opened = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1)
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE) }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => { opened = null; reject(req.error) }
    })
  }
  return opened
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(d => new Promise<T>((resolve, reject) => {
    const req = run(d.transaction(STORE, mode).objectStore(STORE))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  }))
}

export const SegmentLibrary = {
  save: (id: string, print: SegmentPrint) => tx('readwrite', s => s.put(encodePrint(print), id)).then(() => undefined),
  async load(id: string): Promise<SegmentPrint | null> {
    const bytes = await tx<Uint8Array | undefined>('readonly', s => s.get(id)).catch(() => undefined)
    return bytes ? decodePrint(bytes) : null
  },
  exists: (id: string) => tx<number>('readonly', s => s.count(id)).then(n => n > 0).catch(() => false),
  delete: (id: string) => tx('readwrite', s => s.delete(id)).then(() => undefined).catch(() => undefined),
  /** Removes recordings no saved segment refers to. */
  async prune(keep: Set<string>) {
    const keys = await tx<IDBValidKey[]>('readonly', s => s.getAllKeys()).catch(() => [] as IDBValidKey[])
    await Promise.all(keys.filter(k => !keep.has(String(k))).map(k => SegmentLibrary.delete(String(k))))
  }
}
