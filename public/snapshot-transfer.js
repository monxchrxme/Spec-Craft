export const markdownLimit = 12_000_000;
export const markdownLimitMessage = "Размер Markdown превышает 12 МБ. Уменьшите встроенные изображения или разделите документ.";
export const directSnapshotRequestLimit = 3_000_000;
export const snapshotPartLength = 2_000_000;
export const snapshotPartLimit = 16;

const encoder = new TextEncoder();

function toBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 24_576)
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576))));
  return chunks.join("");
}

// Both publication APIs use ordinary JSON for smaller documents. Only the
// Markdown body moves through temporary parts when the JSON request is large.
export async function sendSnapshot(input, send) {
  if (!input || typeof input.snapshot?.body !== "string") return send(input);
  const { body, ...metadata } = input.snapshot;
  if (encoder.encode(body).byteLength > markdownLimit) throw Error(markdownLimitMessage);
  const json = JSON.stringify(input);
  if (encoder.encode(json).byteLength <= directSnapshotRequestLimit)
    return send(input, json);

  const encoded = toBase64(encoder.encode(JSON.stringify(body)));
  const parts = Math.ceil(encoded.length / snapshotPartLength);
  if (parts > snapshotPartLimit)
    throw Error("Данные документа слишком велики для публикации. Уменьшите встроенные изображения.");
  const upload = { id: crypto.randomUUID(), parts };
  try {
    for (let part = 0; part < parts; part++) {
      const start = part * snapshotPartLength;
      await send({
        action: "snapshot-part",
        purpose: input.action,
        upload,
        part,
        text: encoded.slice(start, start + snapshotPartLength),
      });
    }
    return await send({ ...input, snapshot: metadata, upload });
  } finally {
    try {
      await send({ action: "snapshot-discard", upload });
    } catch {
      // Cleanup must not mask a successful publication or the upload error.
    }
  }
}
