import { readFolders, folderStorageKey } from "./workspace-folders.js";

export const activeWorkspaceKey = "speccraft:private-workspace";
const sourceKey = (id) => "speccraft:private-source:" + id;
const sourcesInThisTab = new Set();

export function rememberWorkspaceSource(id) {
  sourcesInThisTab.add(id);
  try {
    localStorage.setItem(sourceKey(id), "true");
  } catch {
    // Keep showing the newly created key if browser storage is full.
  }
}

export function isWorkspaceSource(id) {
  if (sourcesInThisTab.has(id)) return true;
  try {
    return localStorage.getItem(sourceKey(id)) === "true";
  } catch {
    return false;
  }
}

export function workspaceKeys(id) {
  const prefix = id ? "speccraft:private:" + id + ":" : "buro:";
  return {
    docs: prefix + "doc:",
    folders: id ? prefix + "folders" : folderStorageKey,
    active: prefix + "active",
    stamp: prefix + "workspace-version",
  };
}

export function activeWorkspace() {
  try {
    const id = localStorage.getItem(activeWorkspaceKey);
    return /^[a-f0-9]{64}$/.test(id) ? id : "";
  } catch {
    return "";
  }
}

export async function readWorkspace(storage, keys) {
  const entries = await storage.read({
    prefix: keys.docs, keys: [keys.folders, keys.stamp],
  });
  const documents = [...entries].filter(([key]) => key.startsWith(keys.docs))
    .map(([, record]) => record.value);
  const folders = readFolders(entries.get(keys.folders)?.value);
  return Object.defineProperty({ documents, folders }, "entries", { value: entries });
}

export async function writeWorkspace(storage, keys, snapshot, previous) {
  const next = new Map(snapshot.documents.map((doc) => [keys.docs + doc.id, doc]));
  next.set(keys.folders, snapshot.folders);
  const checked = new Map([[keys.stamp, previous.entries.get(keys.stamp)?.version]]);
  const changes = new Map();
  for (const [key, record] of previous.entries)
    if (key !== keys.stamp && !next.has(key)) changes.set(key, undefined);
  for (const [key, value] of next)
    if (JSON.stringify(value) !== JSON.stringify(previous.entries.get(key)?.value))
      changes.set(key, value);
  return storage.commit(changes, { expected: checked, stamp: keys.stamp });
}
