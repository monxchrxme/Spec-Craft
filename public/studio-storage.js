const databaseName = "speccraft-studio";
const epochKey = "!generation";
const encoder = new TextEncoder();
const imageData = /data:image\/[a-z\d.+-]+;base64,([A-Za-z\d+/]+={0,2})/gi;
const encodedImages = new Map();
let cachedCharacters = 0;
const channel = typeof window !== "undefined" && "BroadcastChannel" in window
  ? new BroadcastChannel(databaseName)
  : null;

const request = (operation) => new Promise((resolve, reject) => {
  operation.onsuccess = () => resolve(operation.result);
  operation.onerror = () => reject(operation.error);
});

async function transact(db, stores, mode, run) {
  const tx = db.transaction(stores, mode);
  const completed = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || Error("Запись в браузере прервана."));
  });
  // A request can cause an abort before the caller starts awaiting completion.
  void completed.catch(() => {});
  try {
    const value = await run(tx);
    await completed;
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* The browser may already have aborted. */ }
    await completed.catch(() => {});
    throw error;
  }
}

function openDatabase() {
  const opening = indexedDB.open(databaseName, 1);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore("records");
    opening.result.createObjectStore("attachments");
  };
  return request(opening);
}

function bytesOf(base64) {
  const bytes = globalThis.Uint8Array.fromBase64?.(base64);
  return bytes || Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function toBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const segments = [];
  for (let offset = 0; offset < bytes.length; offset += 24_576)
    segments.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576))));
  return segments.join("");
}

async function encodeImage(base64) {
  if (encodedImages.has(base64)) return encodedImages.get(base64);
  const bytes = bytesOf(base64);
  if (toBase64(bytes) !== base64) return null;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const id = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const item = { id, blob: new Blob([bytes]) };
  if (base64.length <= 8_000_000) {
    while (cachedCharacters + base64.length > 8_000_000) {
      const oldest = encodedImages.keys().next().value;
      cachedCharacters -= oldest.length;
      encodedImages.delete(oldest);
    }
    encodedImages.set(base64, item);
    cachedCharacters += base64.length;
  }
  return item;
}

async function prepare(value, media) {
  const json = JSON.stringify(value);
  const pieces = [], attachments = new Map();
  let end = 0;
  if (media) for (const match of json.matchAll(imageData)) {
    const base64 = match[1];
    if (base64.length % 4) continue;
    const asset = await encodeImage(base64);
    if (!asset) continue;
    const start = match.index + match[0].length - base64.length;
    pieces.push(json.slice(end, start), asset.id);
    end = start + base64.length;
    attachments.set(asset.id, asset.blob);
  }
  pieces.push(json.slice(end));
  const record = {
    version: crypto.randomUUID(),
    content: pieces.length === 1 ? json : pieces,
    attachments: [...attachments.keys()],
    size: pieces.reduce((size, value) => size + encoder.encode(value).byteLength, 0),
  };
  return { record, attachments };
}

function range(prefix) {
  // Select all keys with this prefix, including keys ending with non-BMP text.
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return IDBKeyRange.bound(prefix, end, false, true);
}

function decode(content, assets) {
  if (typeof content === "string") return JSON.parse(content);
  return JSON.parse(content.map((piece, index) => {
    if (index % 2 === 0) return piece;
    const base64 = assets.get(piece);
    if (base64 === undefined) throw Error("Браузер не смог прочитать вложение.");
    return base64;
  }).join(""));
}

export async function openStudioStorage() {
  const db = await openDatabase();
  db.onversionchange = () => db.close();
  const epoch = await transact(db, ["records"], "readwrite", async (tx) => {
    const records = tx.objectStore("records");
    const current = await request(records.get(epochKey));
    if (current) return current;
    const initial = crypto.randomUUID();
    records.put(initial, epochKey);
    return initial;
  });

  async function checkEpoch(records) {
    if (await request(records.get(epochKey)) !== epoch)
      throw Error("Данные браузера очищены в другой вкладке. Откройте редактор заново.");
  }

  return {
    async read({ keys = [], prefix } = {}) {
      const { entries, blobs } = await transact(db, ["records", "attachments"], "readonly", async (tx) => {
        const records = tx.objectStore("records");
        await checkEpoch(records);
        const direct = Promise.all(keys.map(async (key) => [key, await request(records.get(key))]));
        const matching = prefix ? Promise.all([
          request(records.getAllKeys(range(prefix))),
          request(records.getAll(range(prefix))),
        ]) : null;
        const entries = new Map(await direct);
        if (matching) {
          const [ids, items] = await matching;
          ids.forEach((key, index) => entries.set(key, items[index]));
        }
        const ids = new Set([...entries.values()].flatMap((record) => record?.attachments || []));
        const attachments = tx.objectStore("attachments");
        const blobs = await Promise.all([...ids].map(async (id) => {
          const file = await request(attachments.get(id));
          return [id, file?.blob];
        }));
        return { entries, blobs };
      });
      const assets = new Map();
      for (const [id, blob] of blobs) {
        if (blob) assets.set(id, toBase64(new Uint8Array(await blob.arrayBuffer())));
      }
      return new Map([...entries].filter(([, record]) => record).map(([key, record]) => [
        key, { value: decode(record.content, assets), version: record.version },
      ]));
    },

    async commit(changes, { expected = new Map(), stamp, broadcast = true } = {}) {
      const entries = new Map();
      for (const [key, value] of changes) {
        entries.set(key, value === undefined ? null :
          await prepare(value, /:doc:|^buro:template:/.test(key)));
      }
      if (stamp) entries.set(stamp, await prepare(crypto.randomUUID(), false));
      const committed = await transact(db, ["records", "attachments"], "readwrite", async (tx) => {
        const records = tx.objectStore("records");
        const attachments = tx.objectStore("attachments");
        await checkEpoch(records);
        const before = new Map(await Promise.all(
          [...new Set([...entries.keys(), ...expected.keys()])]
            .map(async (key) => [key, await request(records.get(key))]),
        ));
        if ([...expected].some(([key, version]) => before.get(key)?.version !== version))
          return false;
        const deltas = new Map(), additions = new Map();
        for (const [key, item] of entries) {
          for (const id of before.get(key)?.attachments || [])
            deltas.set(id, (deltas.get(id) || 0) - 1);
          if (item) {
            for (const [id, blob] of item.attachments) {
              deltas.set(id, (deltas.get(id) || 0) + 1);
              additions.set(id, blob);
            }
            records.put(item.record, key);
          } else records.delete(key);
        }
        for (const [id, delta] of deltas) {
          if (!delta) continue;
          const previous = await request(attachments.get(id));
          const count = (previous?.count || 0) + delta;
          if (count <= 0) attachments.delete(id);
          else attachments.put({ count, blob: previous?.blob || additions.get(id) }, id);
        }
        return true;
      });
      if (!committed) return null;
      if (broadcast) channel?.postMessage({ keys: [...entries.keys()] });
      return new Map([...entries].map(([key, item]) => [key, item?.record.version]));
    },

    async stats() {
      return transact(db, ["records", "attachments"], "readonly", async (tx) => {
        const records = tx.objectStore("records");
        await checkEpoch(records);
        const [keys, items, assets] = await Promise.all([
          request(records.getAllKeys()),
          request(records.getAll()),
          request(tx.objectStore("attachments").getAll()),
        ]);
        return {
          entries: keys.flatMap((key, index) => key === epochKey ? [] : [
            { key, bytes: items[index].size, count: items[index].attachments.length },
          ]),
          attachments: assets.length,
          attachmentBytes: assets.reduce((sum, item) => sum + item.blob.size, 0),
        };
      });
    },

    async clear() {
      await transact(db, ["records", "attachments"], "readwrite", async (tx) => {
        const records = tx.objectStore("records");
        await checkEpoch(records);
        records.clear();
        records.put(crypto.randomUUID(), epochKey);
        tx.objectStore("attachments").clear();
      });
    },

    announceReset() { channel?.postMessage({ reset: true }); },

    subscribe(callback) {
      channel?.addEventListener("message", (event) => callback(event.data));
    },
  };
}

const legacyKey = /^(?:buro:(?:doc:|folders$|template:)|speccraft:private:(?:[a-f0-9]{64}):(?:doc:|folders$)|speccraft:private-base:)/;
const legacyEntries = () => Object.keys(localStorage).filter((key) => legacyKey.test(key));

export async function migrateLegacyStorage(storage) {
  const source = legacyEntries().map((key) => [key, localStorage.getItem(key)]);
  if (!source.length) return 0;
  const existing = await storage.read({ keys: source.map(([key]) => key) });
  const changes = new Map(), expected = new Map();
  const verified = [];
  let remaining = 0;
  for (const [key, raw] of source) {
    try {
      const value = JSON.parse(raw);
      if (key.includes(":doc:") && (value?.id !== key.slice(key.lastIndexOf(":doc:") + 5) ||
          typeof value.body !== "string" || typeof value.name !== "string"))
        throw Error("Некорректный файл.");
      const prior = existing.get(key);
      if (!prior) {
        changes.set(key, value);
        expected.set(key, undefined);
      } else if (JSON.stringify(value) !== JSON.stringify(prior.value)) {
        remaining++;
        continue;
      }
      verified.push([key, raw]);
    } catch {
      remaining++;
    }
  }
  if (changes.size && !await storage.commit(changes, { expected }))
    return migrateLegacyStorage(storage);
  // Remove only the exact old data after the IndexedDB transaction completes.
  const persisted = await storage.read({ keys: verified.map(([key]) => key) });
  for (const [key, raw] of verified) {
    if (localStorage.getItem(key) !== raw) continue;
    if (JSON.stringify(persisted.get(key)?.value) === JSON.stringify(JSON.parse(raw)))
      localStorage.removeItem(key);
    else remaining++;
  }
  return remaining;
}

export function clearLegacyStorage() {
  for (const key of legacyEntries()) localStorage.removeItem(key);
}
