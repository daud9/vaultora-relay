/**
 * Minimal in-memory IndexedDB fake for Relay tests (jsdom has no IndexedDB).
 * Supports only what src/relay/storage.ts uses: open + onupgradeneeded,
 * transaction(store).objectStore(store).put/get/getAll/delete, request
 * onsuccess and transaction oncomplete. One DB instance per name, shared
 * across opens within a test file via the module-level map; call
 * `resetFakeIdb()` between tests.
 */
const dbs = new Map<string, Map<string, Map<string, unknown>>>();

export function resetFakeIdb(): void {
  dbs.clear();
}

function makeRequest<T>(run: () => T): IDBRequest<T> {
  const req = {
    result: undefined as unknown as T,
    error: null,
    onsuccess: null,
    onerror: null,
  } as unknown as IDBRequest<T> & { result: T; error: DOMException | null };
  setTimeout(() => {
    try {
      req.result = run();
      req.onsuccess?.call(req, new Event("success") as Event & IDBRequestEventMap["success"]);
    } catch (err) {
      (req as { error: DOMException | null }).error = err as DOMException;
      req.onerror?.call(req, new Event("error") as Event & IDBRequestEventMap["error"]);
    }
  }, 0);
  return req as IDBRequest<T>;
}

function makeStore(map: Map<string, unknown>): IDBObjectStore {
  return {
    put: (value: unknown, key: IDBValidKey) =>
      makeRequest(() => {
        map.set(String(key), value);
        return undefined;
      }),
    get: (key: IDBValidKey) =>
      makeRequest(() => map.get(String(key))),
    getAll: () => makeRequest(() => [...map.values()]),
    delete: (key: IDBValidKey) =>
      makeRequest(() => {
        map.delete(String(key));
        return undefined;
      }),
  } as unknown as IDBObjectStore;
}

function makeTransaction(db: Map<string, Map<string, unknown>>): IDBTransaction {
  const tx = {
    oncomplete: null,
    onerror: null,
    onabort: null,
    error: null,
    objectStore: (name: string) => {
      const store = db.get(name);
      if (!store) throw new Error(`no such object store: ${name}`);
      return makeStore(store);
    },
  } as unknown as IDBTransaction & { oncomplete: ((e: Event) => void) | null };
  // put/delete resolve via their requests; complete the transaction on the
  // next tick so storage.ts's tx.oncomplete promise resolves.
  setTimeout(() => tx.oncomplete?.(new Event("complete")), 0);
  return tx as IDBTransaction;
}

export const fakeIndexedDB = {
  open(name: string): IDBOpenDBRequest {
    const req = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
    } as unknown as IDBOpenDBRequest & { result: IDBDatabase };
    setTimeout(() => {
      let db = dbs.get(name);
      const isNew = !db;
      if (!db) {
        db = new Map();
        dbs.set(name, db);
      }
      const database = {
        objectStoreNames: {
          contains: (storeName: string) => db!.has(storeName),
        },
        createObjectStore: (storeName: string) => {
          db!.set(storeName, new Map());
          return {} as IDBObjectStore;
        },
        transaction: () => makeTransaction(db!),
        close: () => undefined,
      } as unknown as IDBDatabase;
      req.result = database;
      if (isNew) req.onupgradeneeded?.call(req, new Event("upgradeneeded") as IDBVersionChangeEvent);
      req.onsuccess?.call(req, new Event("success") as IDBRequestEventMap["success"]);
    }, 0);
    return req as IDBOpenDBRequest;
  },
} as unknown as IDBFactory;
