let opening;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("speccraft-author-access", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("documents");
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        opening = undefined;
      };
      resolve(database);
    };
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

export function mergeAuthorAccess(current, saved) {
  if (!current) return saved;
  if (!saved || current.id !== saved.id || current.owner !== saved.owner)
    return current;
  return {
    ...current,
    ...(saved.published ? { published: true } : {}),
    ...((saved.syncedRevision ?? 0) > (current.syncedRevision ?? 0)
      ? { syncedRevision: saved.syncedRevision } : {}),
  };
}

async function access(key, change) {
  const database = await open();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("documents", change ? "readwrite" : "readonly");
    const store = transaction.objectStore("documents");
    const request = store.get(key);
    let value;
    request.onsuccess = () => {
      value = change ? change(request.result) : request.result;
      if (change) {
        if (value) store.put(value, key);
        else store.delete(key);
      }
    };
    transaction.oncomplete = () => resolve(value);
    transaction.onabort = () => reject(transaction.error);
  });
}

export const readAuthorAccess = (key) => access(key);
export const keepAuthorAccess = (key, share) =>
  access(key, (current) => mergeAuthorAccess(current, share));
export const readSourceCheckpoint = (key) => access("source:" + key);
export const keepSourceCheckpoint = (key, checkpoint) =>
  access("source:" + key, (current) =>
    current?.sharedId === checkpoint.sharedId && current.revision > checkpoint.revision
      ? current : checkpoint,
  );
export const removeAuthorAccess = (key) => Promise.all([
  access(key, () => undefined),
  access("source:" + key, () => undefined),
]);

export async function savedAuthorAccesses() {
  const database = await open();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("documents");
    const store = transaction.objectStore("documents");
    const ranges = ["buro", "speccraft"].map((key) =>
      IDBKeyRange.bound(key + ":", key + ";", false, true));
    const groups = ranges.map((range) => [store.getAllKeys(range), store.getAll(range)]);
    transaction.oncomplete = () => resolve(new Map(groups.flatMap(([keys, records]) =>
      keys.result.map((key, index) => [key, records.result[index]]))));
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function clearAuthorAccess() {
  const database = await open();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("documents", "readwrite");
    transaction.objectStore("documents").clear();
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
}

export const readSharedDraft = (document, tab) => access("draft:" + document + ":" + tab);
export const writeSharedDraft = (document, tab, draft) =>
  access("draft:" + document + ":" + tab, () => draft);
