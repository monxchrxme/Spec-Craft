import { readSharedDraft, writeSharedDraft } from "./author-access.js";

export async function sharedDraft(id) {
  const key = "speccraft:draft:" + id;
  let stored, large, writes = Promise.resolve();
  try {
    stored = JSON.parse(sessionStorage.getItem(key));
    if (typeof stored?.large === "string") {
      large = stored.large;
      stored = await readSharedDraft(id, large);
    }
  } catch {
    // The editor can still open the saved cloud copy.
  }
  const recovered = Number.isSafeInteger(stored?.base?.revision) &&
      [stored.base.snapshot, stored.mine].every((item) =>
        typeof item?.body === "string" && typeof item.name === "string")
    ? stored : undefined;

  function write(value) {
    if (!value) {
      try { sessionStorage.removeItem(key); } catch { /* Optional. */ }
      if (!large) return;
      const previous = large;
      large = undefined;
      writes = writes.then(() => writeSharedDraft(id, previous)).catch(() => {});
      return;
    }
    if (!large && value.mine.body.length + value.base.snapshot.body.length < 1_000_000) {
      try {
        sessionStorage.setItem(key, JSON.stringify(value));
        return;
      } catch {
        // A tab can reach its session-storage quota even with smaller drafts.
      }
    }
    if (!large) {
      large = crypto.randomUUID();
      try { sessionStorage.setItem(key, JSON.stringify({ large })); } catch { /* Optional. */ }
    }
    const pointer = large;
    writes = writes.then(() => writeSharedDraft(id, pointer, value)).catch(() => {
      // The text remains open and can still be downloaded.
    });
  }

  return { recovered, write, flush: () => writes };
}
