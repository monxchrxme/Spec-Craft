import { createHash } from "node:crypto";
import { directSnapshotRequestLimit, markdownLimit, markdownLimitMessage,
  snapshotPartLength, snapshotPartLimit } from "../public/snapshot-transfer.js";

const tokenPattern = /^[a-f0-9]{48}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

export const isSnapshotTransfer = (action) =>
  action === "snapshot-part" || action === "snapshot-discard";

function validUpload(upload) {
  return typeof upload?.id === "string" && uuidPattern.test(upload.id) &&
    Number.isInteger(upload.parts) && upload.parts >= 1 && upload.parts <= snapshotPartLimit;
}

function prefix(path, credential, upload) {
  const scope = createHash("sha256").update(credential).digest("hex");
  return path.slice(0, -5) + "/uploads/" + scope + "/" + upload.id + "/";
}

export class SnapshotUploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const problem = (status, error) => new SnapshotUploadError(status, error);
const unfinished = () => problem(409, "Не удалось получить все части документа. Повторите отправку.");

export async function snapshotTransfer(store, path, credential, input, authorize) {
  if (!tokenPattern.test(credential))
    throw problem(403, "У этой ссылки нет прав загружать документ.");
  const { upload, part, text } = input;
  if (!validUpload(upload)) throw problem(400, "Проверьте параметры передачи документа.");
  const root = prefix(path, credential, upload);
  if (input.action === "snapshot-discard") {
    await store.remove(Array.from({ length: upload.parts }, (_, index) => root + index + ".json"));
    return;
  }
  if (!Number.isInteger(part) || part < 0 || part >= upload.parts ||
      typeof text !== "string" || text.length % 4 ||
      text.length > snapshotPartLength || !base64Pattern.test(text) ||
      (part < upload.parts - 1 && (text.length !== snapshotPartLength || text.endsWith("="))))
    throw problem(400, "Получена некорректная часть документа.");
  if (!await authorize(input.purpose))
    throw problem(403, "У этой ссылки нет прав загружать документ.");
  const target = root + part + ".json";
  if (!await store.write(target, { text }) && (await store.read(target))?.data?.text !== text)
    throw unfinished();
}

export async function attachSnapshotBody(store, path, credential, input) {
  if (!validUpload(input.upload) || !tokenPattern.test(credential) ||
      !input.snapshot || typeof input.snapshot !== "object" || input.snapshot.body !== undefined)
    throw problem(400, "Проверьте параметры передачи документа.");
  const root = prefix(path, credential, input.upload);
  const parts = await Promise.all(Array.from({ length: input.upload.parts }, (_, index) =>
    store.read(root + index + ".json").then((record) => record?.data?.text)));
  if (parts.some((part) => typeof part !== "string")) throw unfinished();
  let body;
  try {
    const bytes = Buffer.concat(parts.map((part) => Buffer.from(part, "base64")));
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw problem(400, "Не удалось прочитать загруженный Markdown. Повторите отправку.");
  }
  if (typeof body !== "string") throw problem(400, "Проверьте загруженный Markdown.");
  if (Buffer.byteLength(body) > markdownLimit) throw problem(413, markdownLimitMessage);
  return { ...input, snapshot: { ...input.snapshot, body } };
}

export function sendSnapshotJson(res, status, data) {
  if (typeof res.write !== "function") return res.status(status).json(data);
  const json = JSON.stringify(data);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (Buffer.byteLength(json) <= directSnapshotRequestLimit) return res.end(json);
  const bytes = Buffer.from(json);
  // A streaming response can carry a large snapshot or conflict response
  // without the Vercel limit for buffered JSON responses.
  res.write(bytes.subarray(0, 64 * 1024));
  return res.end(bytes.subarray(64 * 1024));
}
