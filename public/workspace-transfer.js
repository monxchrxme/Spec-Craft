import { portablePictures, reembedPictures } from "./portable-images.js";
import { readFolders } from "./workspace-folders.js";

export const backupName = "SpecCraft-резервная-копия.json";
const folderManifest = "SpecCraft-папка.json";
const markdown = /\.(?:md|markdown)$/i;

function safeName(value) {
  let name = String(value).normalize("NFC")
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, "-").replace(/^[. ]+|[. ]+$/g, "");
  if (!name || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    name = "_" + name;
  return Array.from(name).slice(0, 60).join("");
}

export async function exportTree(bundle, md, { manifest: withManifest = true } = {}) {
  const paths = new Map([["", ""]]);
  const names = new Map();
  function unique(parent, preferred, extension = "") {
    if (!names.has(parent)) names.set(parent, new Set());
    const taken = names.get(parent);
    const stem = safeName(preferred);
    let name = stem + extension;
    for (let i = 2; taken.has(name.toLowerCase()); i++)
      name = stem + " (" + i + ")" + extension;
    taken.add(name.toLowerCase());
    return parent ? parent + "/" + name : name;
  }
  names.set("", new Set([folderManifest.toLowerCase()]));
  const directories = [];
  for (const folder of readFolders(bundle.folders)) {
    const path = unique(paths.get(folder.parentId) || "", folder.name);
    paths.set(folder.id, path);
    directories.push(path);
  }
  const pictures = portablePictures(md, unique("", "_speccraft-images"));
  const files = [], documents = [];
  for (const record of bundle.documents) {
    if (record.trashed) {
      documents.push(record);
      continue;
    }
    const { body, ...metadata } = record;
    const extension = record.name.match(markdown)?.[0] || ".md";
    const path = unique(paths.get(record.folderId) || "",
      record.name.replace(markdown, ""), extension);
    files.push({ path, content: await pictures.rewrite(body, path) });
    documents.push({ ...metadata, path });
  }
  files.push(...pictures.files);
  if (withManifest) {
    const manifest = { ...bundle, format: "speccraft-folder", documents };
    files.push({ path: folderManifest, content: JSON.stringify(manifest) });
  }
  return { directories, files, external: pictures.external };
}

function relativePath(path) {
  const pieces = path.split("/");
  if (pieces.some((name) => !name || name === "." || name === ".." ||
      /[\\\p{Cc}]/u.test(name))) throw Error("В папке есть некорректный путь к файлу.");
  return pieces;
}

export async function importFolder(files, md) {
  const sources = new Map();
  for (const file of files) {
    const path = file.webkitRelativePath || file.name;
    const pieces = relativePath(path);
    if (file.webkitRelativePath) pieces.shift();
    sources.set(pieces.join("/"), file);
  }
  const cache = new Map();
  const load = async (path, file) =>
    reembedPictures(await readMarkdown(file), md, path, sources, cache);
  const manifest = sources.get(folderManifest);
  if (manifest) {
    const data = JSON.parse(await manifest.text());
    if (data?.format !== "speccraft-folder" || data.version !== 1 ||
        !Array.isArray(data.documents))
      throw Error("Не удалось прочитать данные папки SpecCraft.");
    const originals = new Set();
    const documents = [];
    for (const record of data.documents) {
      if (typeof record?.path !== "string") {
        documents.push(record);
        continue;
      }
      relativePath(record.path);
      const file = sources.get(record.path);
      if (!file) throw Error("В папке отсутствует файл «" + record.path + "».");
      originals.add(record.path);
      const { path, ...metadata } = record;
      documents.push({ ...metadata, body: await load(record.path, file) });
    }
    const extra = await markdownTree(sources, load, originals);
    return {
      ...data, format: "speccraft-backup",
      documents: [...documents, ...extra.documents],
      folders: [...readFolders(data.folders), ...extra.folders],
    };
  }
  if ([...sources.keys()].some((path) => path.endsWith("/" + folderManifest)))
    throw Error("Выберите подпапку одного списка документов из выгрузки.");
  const bundle = await markdownTree(sources, load);
  if (!bundle.documents.length) throw Error("В выбранной папке нет файлов Markdown.");
  return { format: "speccraft-backup", version: 1, ...bundle };
}

function readMarkdown(file) {
  return file.arrayBuffer().then((bytes) =>
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes));
}

async function markdownTree(sources, load, exclude = new Set()) {
  const directories = new Map(), documents = [];
  for (const [path, file] of sources) {
    if (!markdown.test(path) || exclude.has(path)) continue;
    const parts = relativePath(path);
    const name = parts.pop();
    let parentId = "", key = "";
    for (const folder of parts) {
      key += "/" + folder;
      if (!directories.has(key))
        directories.set(key, { id: crypto.randomUUID(), name: folder, parentId });
      parentId = directories.get(key).id;
    }
    documents.push({
      id: crypto.randomUUID(), name, body: await load(path, file),
      kind: "Markdown", style: {}, updated: 0, ...(parentId ? { folderId: parentId } : {}),
    });
  }
  return { documents, folders: [...directories.values()] };
}

export async function writeExport(parent, name, tree) {
  let suffix = 1, folderName = name;
  while (true) {
    try {
      await parent.getDirectoryHandle(folderName);
      folderName = name + " (" + ++suffix + ")";
    } catch (error) {
      if (error.name === "TypeMismatchError") {
        folderName = name + " (" + ++suffix + ")";
        continue;
      }
      if (error.name !== "NotFoundError") throw error;
      break;
    }
  }
  const root = await parent.getDirectoryHandle(folderName, { create: true });
  const directories = new Map([["", root]]);
  async function directory(path) {
    if (directories.has(path)) return directories.get(path);
    const parts = relativePath(path);
    const name = parts.pop();
    const parent = await directory(parts.join("/"));
    const handle = await parent.getDirectoryHandle(name, { create: true });
    directories.set(path, handle);
    return handle;
  }
  for (const path of tree.directories) await directory(path);
  for (const { path, content } of tree.files) {
    const parts = relativePath(path);
    const name = parts.pop();
    const parent = await directory(parts.join("/"));
    const file = await parent.getFileHandle(name, { create: true });
    const output = await file.createWritable();
    try {
      await output.write(content);
      await output.close();
    } catch (error) {
      await output.abort().catch(() => {});
      throw error;
    }
  }
  return folderName;
}

export async function zipExport(tree) {
  const { Zip, ZipPassThrough } = await import("./vendor/fflate-zip.min.js");
  const parts = [];
  let failed;
  const zip = new Zip((error, chunk) => {
    if (error) failed = error;
    else parts.push(chunk);
  });
  const encoder = new TextEncoder();
  for (const path of tree.directories) {
    const entry = new ZipPassThrough(path + "/");
    zip.add(entry);
    entry.push(new Uint8Array(), true);
  }
  for (const { path, content } of tree.files) {
    const entry = new ZipPassThrough(path);
    zip.add(entry);
    entry.push(typeof content === "string" ? encoder.encode(content) : content, true);
    if (failed) throw failed;
    // Keep progress updates and closing the panel responsive on large libraries.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  zip.end();
  if (failed) throw failed;
  return new Blob(parts, { type: "application/zip" });
}
