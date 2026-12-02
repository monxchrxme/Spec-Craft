import {
  del,
  get,
  head,
  put,
  BlobPreconditionFailedError,
  BlobNotFoundError,
} from "@vercel/blob";

export const blobStore = {
  async read(path, writable) {
    const meta = writable
      ? await head(path).catch((error) => {
          if (error instanceof BlobNotFoundError) return null;
          throw error;
        })
      : null;
    if (writable && !meta) return null;
    const result = await get(path, { access: "private", useCache: false });
    if (result?.statusCode !== 200) return null;
    return { data: await new Response(result.stream).json(), etag: meta?.etag };
  },
  async remove(paths) {
    await del(paths);
  },
  async write(path, data, etag) {
    try {
      await put(path, JSON.stringify(data), {
        access: "private",
        contentType: "application/json",
        ...(etag === undefined ? {} : { ifMatch: etag }),
      });
      return true;
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) return false;
      if (etag === undefined && (await this.read(path, false))) return false;
      throw error;
    }
  },
};
