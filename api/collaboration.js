import { blobStore } from "../lib/cloud-json-store.js";
import {
  attachSnapshotBody, isSnapshotTransfer, sendSnapshotJson, snapshotTransfer, SnapshotUploadError,
} from "../lib/snapshot-upload.js";
import { markdownLimit, markdownLimitMessage } from "../public/snapshot-transfer.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { addReply, requestPattern, text } from "../lib/discussion.js";
import { patchedBody, validPatch } from "../public/workflow-model.js";
import {
  advance,
  anchorFor,
  authorOf,
  historyOf,
  presenceFor,
  workflowAction,
  workflowView,
} from "../lib/collaboration-workflow.js";

const secret = /^[a-f0-9]{48}$/;
const roles = new Set(["reader", "commenter", "editor"]);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const inviteKey = (owner, id) =>
  createHmac("sha256", owner)
    .update("speccraft-invite:" + id)
    .digest("hex")
    .slice(0, 48);


function snapshot(input) {
  if (
    !text(input?.name, 300) ||
    typeof input.body !== "string" ||
    typeof input.kind !== "string" ||
    input.kind.length > 150
  )
    return null;
  const keys = [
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
    "tabSize",
    "wrap",
    "spellcheck",
  ];
  const style = Object.fromEntries(
    keys.flatMap((key) => {
      const value = input.style?.[key];
      return typeof value === "string"
        ? [[key, value.slice(0, 40)]]
        : Number.isFinite(value) || typeof value === "boolean"
          ? [[key, value]]
          : [];
    }),
  );
  return { name: input.name, body: input.body, kind: input.kind, style };
}

function permission(data, owner, key) {
  if (secret.test(owner || "") && hash(owner) === data.ownerHash)
    return "owner";
  if (!secret.test(key || "")) return null;
  const hashed = hash(key);
  return (
    data.invitations.find((invite) => invite.hash === hashed)?.role || null
  );
}

function view(data, role, owner, knownRevision, workflow = false) {
  return {
    role,
    revision: data.revision,
    ...(knownRevision === data.revision ? {} : { snapshot: data.snapshot }),
    ...(role === "reader" ? {} : { comments: data.comments }),
    ...(workflow ? workflowView(data, role) : {}),
    ...(role === "owner"
      ? {
          invitations: data.invitations.map(({ id, role, date }) => ({
            id,
            role,
            date,
            key: inviteKey(owner, id),
          })),
        }
      : {}),
  };
}

function mutate(data, input, role, owner) {
  const admin = role === "owner";
  const deny = {
    status: 403,
    error: "У этой ссылки нет прав на это действие.",
  };
  switch (input.action) {
    case "save": {
      if (!admin && role !== "editor") return deny;
      if (
        !requestPattern.test(input.requestId || "") ||
        !Number.isSafeInteger(input.revision)
      )
        return { status: 400, error: "Проверьте параметры сохранения." };
      if (data.writes.includes(input.requestId))
        return { unchanged: true, accepted: true };
      if (input.revision !== data.revision)
        return {
          status: 409,
          error: "Коллега изменил документ.",
          current: true,
        };
      let candidate = input.snapshot;
      if (input.patch && candidate?.body === undefined) {
        if (!validPatch(input.patch) ||
            !data.snapshot.body.startsWith(input.patch.before, input.patch.offset) ||
            input.patch.offset > data.snapshot.body.length)
          return { status: 409, error: "Исходный фрагмент изменился.", current: true };
        candidate = { ...candidate, body: patchedBody(data.snapshot.body, input.patch, true) };
      }
      const next = snapshot(candidate);
      if (!next) return { status: 400, error: "Проверьте параметры документа." };
      if (Buffer.byteLength(next.body) > markdownLimit)
        return { status: 413, error: markdownLimitMessage };
      if (JSON.stringify(next) === JSON.stringify(data.snapshot))
        return { unchanged: true, accepted: true };
      advance(data, next, authorOf(role, input.author));
      data.writes = [...data.writes.slice(-39), input.requestId];
      return { accepted: true };
    }
    case "invite": {
      if (!admin) return deny;
      if (!roles.has(input.role) || !requestPattern.test(input.requestId || ""))
        return { status: 400, error: "Выберите роль для ссылки." };
      if (data.invitations.some((item) => item.id === input.requestId))
        return { unchanged: true };
      if (data.invitations.length >= 40)
        return { status: 409, error: "Достигнут лимит в 40 активных ссылок." };
      const id = input.requestId;
      data.invitations.push({
        id,
        role: input.role,
        hash: hash(inviteKey(owner, id)),
        date: Date.now(),
      });
      return {};
    }
    case "revoke":
      if (!admin) return deny;
      data.invitations = data.invitations.filter(
        (item) => item.id !== input.invitation,
      );
      return {};
    case "comment": {
      if (role === "reader") return deny;
      const anchor = anchorFor(input);
      if (
        !text(input.target, 500) ||
        !text(input.targetLabel, 450) ||
        (!admin && !text(input.author, 80)) ||
        !text(input.text, 2000) ||
        !requestPattern.test(input.requestId || "") ||
        (input.anchor && !anchor)
      )
        return {
          status: 400,
          error: "Укажите имя и напишите замечание до 2000 символов.",
        };
      if (data.comments.some((item) => item.requestId === input.requestId))
        return { unchanged: true };
      if (data.comments.length >= 250)
        return { status: 409, error: "Достигнут лимит в 250 замечаний." };
      data.comments.push({
        id: randomUUID(),
        requestId: input.requestId,
        target: input.target,
        targetLabel: input.targetLabel.trim(),
        ...(anchor ? { anchor } : {}),
        author: admin ? "Автор" : input.author.trim(),
        owner: admin,
        text: input.text.trim(),
        date: Date.now(),
        resolved: false,
      });
      return {};
    }
    case "reply":
      return role === "reader" ? deny : addReply(data.comments, input, admin);
    case "resolve": {
      if (!admin) return deny;
      const item = data.comments.find(
        (comment) => comment.id === input.comment,
      );
      if (!item || typeof input.resolved !== "boolean")
        return { status: 400, error: "Замечание не найдено." };
      if (item.resolved === input.resolved) return { unchanged: true };
      item.resolved = input.resolved;
      return {};
    }
    default:
      return workflowAction(data, input, role);
  }
}

export function collaborationHandler(store = blobStore) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    const send = (status, data) => sendSnapshotJson(res, status, data);
    const denied = () =>
      send(404, { error: "Документ недоступен. Возможно, ссылка отозвана." });
    const id = req.query.id;
    const owner =
      typeof req.headers["x-document-owner"] === "string"
        ? req.headers["x-document-owner"]
        : "";
    const key =
      typeof req.headers["x-document-invite"] === "string"
        ? req.headers["x-document-invite"]
        : "";
    const post = req.method === "POST";
    if (typeof id !== "string" || !secret.test(id)) return denied();
    if (req.method !== "GET" && !post) {
      res.setHeader("Allow", "GET, POST");
      return send(405, { error: "Метод не поддерживается." });
    }
    if (
      post &&
      req.headers.origin !== "https://" + req.headers.host &&
      !(
        process.env.VERCEL_ENV !== "production" &&
        req.headers.origin === "http://" + req.headers.host
      )
    )
      return send(403, { error: "Откройте документ в SpecCraft." });
    const path = "documents/" + id + ".json";
    let input = req.body || {};
    const workflow = req.query.workflow === "1";
    const summary = req.query.summary === "1";
    const documentView = (data, role, known) =>
      view(data, role, owner, summary ? data.revision : known, workflow);
    try {
      if (post && isSnapshotTransfer(input.action)) {
        const credential = secret.test(owner) ? owner : key;
        await snapshotTransfer(store, path, credential, input, async (purpose) => {
          if (!["publish", "save"].includes(purpose)) return false;
          const record = await store.read(path, false);
          const role = record && permission(record.data, owner, key);
          return purpose === "publish"
            ? secret.test(owner) && (!record || role === "owner")
            : role === "owner" || (role === "editor" && credential === key);
        });
        return send(200, { ok: true });
      }
      if (post && input.action === "publish") {
        if (!secret.test(owner)) return denied();
        const original = await store.read(path, false);
        if (original)
          return permission(original.data, owner) === "owner"
            ? send(200, documentView(original.data, "owner"))
            : denied();
        if (input.upload) input = await attachSnapshotBody(store, path, owner, input);
        const initial = snapshot(input.snapshot);
        if (!initial) return send(400, { error: "Проверьте параметры документа." });
        if (Buffer.byteLength(initial.body) > markdownLimit)
          return send(413, { error: markdownLimitMessage });
        const data = {
          ownerHash: hash(owner),
          snapshot: initial,
          revision: 0,
          created: Date.now(),
          invitations: [],
          comments: [],
          writes: [],
        };
        if (await store.write(path, data))
          return send(201, documentView(data, "owner"));
        const written = await store.read(path, false);
        return written && permission(written.data, owner) === "owner"
          ? send(200, documentView(written.data, "owner"))
          : denied();
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        const presence = post && input.action === "presence";
        const record = await store.read(path, post && !presence);
        if (!record) return denied();
        const { data, etag } = record;
        const role = permission(data, owner, key);
        if (!role) return denied();
        if (presence) {
          const entries = await presenceFor(
            store,
            "documents/" + id + "/presence.json",
            data,
            role === "owner" ? data.ownerHash : hash(key),
            role,
            input,
          );
          return entries.error
            ? send(entries.status, { error: entries.error })
            : send(200, { role, ...entries });
        }
        if (!post) {
          if (req.query.version !== undefined) {
            if (!["editor", "owner"].includes(role))
              return send(403, { error: "История недоступна по этой ссылке." });
            const version = historyOf(data).find(
              (item) => String(item.revision) === req.query.version,
            );
            return version
              ? send(200, { role, version })
              : send(404, { error: "Эта версия больше не хранится." });
          }
          const known = /^[0-9]+$/.test(req.query.revision || "")
            ? Number(req.query.revision)
            : undefined;
          return send(200, documentView(data, role, known));
        }
        if (input.action === "save" && input.upload && input.snapshot?.body === undefined &&
            input.revision === data.revision && !data.writes.includes(input.requestId) &&
            (role === "owner" || role === "editor")) {
          input = await attachSnapshotBody(store, path, role === "owner" ? owner : key, input);
        }
        const result = mutate(data, input, role, owner);
        if (result.error)
          return send(result.status, {
            error: result.error,
            ...(result.current ? { current: view(data, role, owner) } : {}),
          });
        if (result.unchanged || (await store.write(path, data, etag)))
          return send(200, {
            ...documentView(data, role),
            ...(result.accepted ? { accepted: true } : {}),
          });
      }
      return send(409, { error: "Документ изменился. Повторите действие." });
    } catch (error) {
      if (error instanceof SnapshotUploadError)
        return send(error.status, { error: error.message });
      console.error("collaboration-storage", error?.name);
      return send(503, {
        error: "Хранилище общих документов временно недоступно.",
      });
    }
  };
}

export default collaborationHandler();
