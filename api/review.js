import { blobStore } from "../lib/cloud-json-store.js";
import {
  attachSnapshotBody, isSnapshotTransfer, sendSnapshotJson, snapshotTransfer, SnapshotUploadError,
} from "../lib/snapshot-upload.js";
import { markdownLimit, markdownLimitMessage } from "../public/snapshot-transfer.js";
import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { addReply } from "../lib/discussion.js";

const secretPattern = /^[a-f0-9]{48}$/;
const commentPattern = /^[a-f0-9-]{36}$/;
const hash = (key) => createHash("sha256").update(key).digest("hex");
const text = (value, limit) =>
  typeof value === "string" && value.trim() && value.length <= limit;

function isOwner(data, key) {
  return (
    secretPattern.test(key || "") &&
    timingSafeEqual(
      Buffer.from(hash(key), "hex"),
      Buffer.from(data.ownerHash, "hex"),
    )
  );
}

function view(data) {
  const { ownerHash, ...review } = data;
  return review;
}

function publication(input) {
  const { snapshot, anchors } = input;
  if (
    !text(snapshot?.title, 300) ||
    !text(snapshot?.name, 300) ||
    typeof snapshot.body !== "string" ||
    !Array.isArray(anchors) ||
    anchors.length > 2500 ||
    anchors.some((key) => !text(key, 500)) ||
    new Set(anchors).size !== anchors.length
  )
    return null;
  const allowed = [
    "font",
    "size",
    "leading",
    "gap",
    "formulaInlineSize",
    "formulaDisplaySize",
    "formulaSpaceBefore",
    "formulaSpaceAfter",
    "lineLength",
    "align",
    "accent",
  ];
  const style = Object.fromEntries(
    allowed
      .filter((key) =>
        ["string", "number"].includes(typeof snapshot.style?.[key]),
      )
      .map((key) => [
        key,
        typeof snapshot.style[key] === "string"
          ? snapshot.style[key].slice(0, 40)
          : snapshot.style[key],
      ]),
  );
  return {
    snapshot: {
      title: snapshot.title,
      name: snapshot.name,
      body: snapshot.body,
      style,
    },
    anchors,
  };
}

export function reviewHandler(store = blobStore) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    const id = req.query.id;
    const ownerKey = typeof req.headers["x-review-owner"] === "string"
      ? req.headers["x-review-owner"] : "";
    const reply = (status, data) => sendSnapshotJson(res, status, data);
    const error = (status, message) => reply(status, { error: message });
    if (typeof id !== "string" || !secretPattern.test(id))
      return error(404, "Версия недоступна.");
    if (!["GET", "POST"].includes(req.method)) {
      res.setHeader("Allow", "GET, POST");
      return error(405, "Метод не поддерживается.");
    }
    if (
      req.method === "POST" &&
      req.headers.origin !== "https://" + req.headers.host &&
      !(
        process.env.VERCEL_ENV !== "production" &&
        req.headers.origin === "http://" + req.headers.host
      )
    )
      return error(403, "Откройте версию в SpecCraft.");
    let input = req.body || {};
    const path = "reviews/" + id + ".json";
    try {
      if (req.method === "POST" && isSnapshotTransfer(input.action)) {
        await snapshotTransfer(store, path, ownerKey || "", input, async (purpose) => {
          if (purpose !== "publish") return false;
          const record = await store.read(path, false);
          return !record || isOwner(record.data, ownerKey);
        });
        return reply(200, { ok: true });
      }
      if (req.method === "POST" && input.action === "publish") {
        if (!secretPattern.test(ownerKey || "")) return error(404, "Версия недоступна.");
        const exists = await store.read(path, false);
        if (exists)
          return isOwner(exists.data, ownerKey)
            ? reply(200, view(exists.data))
            : error(404, "Версия недоступна.");
        if (input.upload) input = await attachSnapshotBody(store, path, ownerKey, input);
        const content = publication(input);
        if (!content) return error(400, "Проверьте название и параметры версии.");
        if (Buffer.byteLength(content.snapshot.body) > markdownLimit)
          return error(413, markdownLimitMessage);
        const data = {
          ...content, ownerHash: hash(ownerKey), closed: false, comments: [],
        };
        if (await store.write(path, data)) return reply(201, view(data));
        const stored = await store.read(path, false);
        return stored && isOwner(stored.data, ownerKey)
          ? reply(200, view(stored.data))
          : error(404, "Версия недоступна.");
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        const record = await store.read(path, req.method === "POST");
        const data = record?.data;
        if (!data) return error(404, "Версия недоступна.");
        const owner = isOwner(data, ownerKey);
        if (data.closed && !owner) return error(404, "Доступ к версии закрыт.");
        if (req.method === "GET") return reply(200, view(data));

        if (input.action === "comment") {
          if (data.closed) return error(409, "Доступ к версии закрыт.");
          if (
            !data.anchors.includes(input.target) ||
            !text(input.author, 80) ||
            !text(input.text, 2000) ||
            !commentPattern.test(input.requestId || "")
          )
            return error(
              400,
              "Укажите имя и напишите замечание до 2000 символов.",
            );
          if (data.comments.some((item) => item.requestId === input.requestId))
            return reply(200, view(data));
          if (data.comments.length >= 250)
            return error(409, "В этой версии уже 250 замечаний.");
          data.comments.push({
            id: randomUUID(),
            requestId: input.requestId,
            target: input.target,
            author: input.author.trim(),
            text: input.text.trim(),
            date: Date.now(),
            resolved: false,
          });
        } else if (input.action === "reply" && owner) {
          const result = addReply(data.comments, input, true);
          if (result.error) return error(result.status, result.error);
          if (result.unchanged) return reply(200, view(data));
        } else if (input.action === "resolve" && owner) {
          const comment = data.comments.find((item) => item.id === input.comment);
          if (!comment || typeof input.resolved !== "boolean")
            return error(400, "Замечание не найдено.");
          comment.resolved = input.resolved;
        } else if (input.action === "close" && owner) data.closed = true;
        else return error(403, "Это действие доступно автору версии.");
        if (await store.write(path, data, record.etag)) return reply(200, view(data));
      }
      return error(409, "Замечания изменились. Повторите действие.");
    } catch (cause) {
      if (cause instanceof SnapshotUploadError)
        return error(cause.status, cause.message);
      console.error("review-storage", cause?.name);
      return error(503, "Хранилище согласований временно недоступно.");
    }
  };
}

export default reviewHandler();
