import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { exportTree, importFolder, zipExport } from "../public/workspace-transfer.js";

const context = {};
runInNewContext(readFileSync(new URL("../public/vendor/markdown-it.min.js", import.meta.url), "utf8"), context);
const md = context.markdownit();
const pixel = "data:image/png;base64,AAECAw==";
const doc = (id, name, extra = {}) => ({ id, name, body: "# " + id, ...extra });
const selected = (tree) => tree.files.map(({ path, content }) => ({
  webkitRelativePath: "SpecCraft/" + path,
  text: () => new Blob([content]).text(),
  arrayBuffer: () => new Blob([content]).arrayBuffer(),
}));

test("folder export avoids case-insensitive collisions and restores document metadata and empty folders", async () => {
  const bundle = {
    format: "speccraft-backup", version: 1, active: "a",
    folders: [
      { id: "folder", name: "CON", parentId: "" },
      { id: "empty", name: "Пустая", parentId: "folder" },
    ],
    documents: [
      doc("a", "Файл.md", { folderId: "folder", style: { size: 20 },
        versions: [doc("version", "Было")], collaboration: { id: "share", owner: "owner" } }),
      doc("b", "файл.md", { folderId: "folder" }),
      doc("c", "В корзине.md", { trashed: true }),
    ],
    templates: [{ label: "Шаблон", body: "# Текст" }],
  };
  const tree = await exportTree(bundle, md);
  assert.deepEqual(tree.directories, ["_CON", "_CON/Пустая"]);
  assert.deepEqual(tree.files.map(({ path }) => path),
    ["_CON/Файл.md", "_CON/файл (2).md", "SpecCraft-папка.json"]);
  assert.deepEqual(await importFolder(selected(tree), md), bundle);

  const changed = selected(tree);
  changed[0].arrayBuffer = () => new Blob(["# Поменяли на диске"]).arrayBuffer();
  const uploaded = await importFolder(changed, md);
  assert.equal(uploaded.documents[0].body, "# Поменяли на диске");
  assert.deepEqual(uploaded.documents[0].versions, bundle.documents[0].versions);
  await assert.rejects(importFolder(changed.slice(1), md), /В папке отсутствует файл/);

  const archive = await zipExport(tree);
  assert.equal(archive.type, "application/zip");
  assert.deepEqual(new Uint8Array(await archive.slice(0, 4).arrayBuffer()),
    Uint8Array.of(0x50, 0x4b, 0x03, 0x04));
});

test("folder import supports regular Markdown trees and ignores unrelated files", async () => {
  const bundle = await importFolder(selected({ files: [
    { path: "Тема/A.md", content: "# A" },
    { path: "Тема/Подтема/B.markdown", content: "# B" },
    { path: "C.txt", content: "# C" },
  ] }));
  assert.deepEqual(bundle.documents.map(({ name }) => name), ["A.md", "B.markdown"]);
  assert.equal(bundle.documents[0].folderId, bundle.folders[0].id);
  assert.equal(bundle.documents[1].folderId, bundle.folders[1].id);
  assert.equal(bundle.folders[1].parentId, bundle.folders[0].id);
});

test("portable Markdown resolves relative pictures in nested folders and re-embeds them on import", async () => {
  const ordinary = "![Внутри](<" + pixel + '> "подпись"){width=40%}';
  const code = "`![](" + pixel + ")`";
  const reference = "![По ссылке][ref]\n\n[ref]: " + pixel;
  const body = [ordinary, code, reference].join("\n\n");
  const bundle = {
    version: 1,
    folders: [{ id: "folder", name: "Папка" }],
    documents: [doc("pictures", "Фото.md", { body, folderId: "folder" })],
  };
  const tree = await exportTree(bundle, md);
  assert.deepEqual(tree.files.map(({ path }) => path),
    ["Папка/Фото.md", "_speccraft-images/image-1.png", "SpecCraft-папка.json"]);
  assert.equal(tree.files[0].content, body.replace(ordinary, ordinary.replace(pixel, "../_speccraft-images/image-1.png"))
    .replace(reference, reference.replace(pixel, "../_speccraft-images/image-1.png")));
  assert.deepEqual(tree.files[1].content, Uint8Array.of(0, 1, 2, 3));
  assert.equal((await importFolder(selected(tree), md)).documents[0].body, body);

  const markdown = await importFolder(selected({ files: [
    { path: "Notes/My.md", content: "![Picture](<../Images/My photo.png>)" },
    { path: "Images/My photo.png", content: Uint8Array.of(0, 1, 2, 3) },
  ] }), md);
  assert.equal(markdown.documents[0].body, "![Picture](<" + pixel + ">)");
});
