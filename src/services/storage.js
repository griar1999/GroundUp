// src/services/storage.js
// Where file contents are kept: Cloudflare R2 in production, memory in tests
// and local development. Used by src/services/attachments.js; the Worker
// (src/worker.js) passes the real bucket to createApp in src/app.js.
//
// Only the bytes live here. Which company and line a file belongs to, its
// name and its type stay in the database (attachments table), and every
// read goes through the database first, so row-level security still decides
// who may open a file. The bucket itself is private: nothing in it has a
// public address.
//
// Keys start with the company id (then the job id, when there is one), so
// one company's files sit together: "<company>/<job or 'company'>/<file id>".
// The key is built by the server from ids it already checked, never from a
// file name or anything else the browser sends.

/** Storage on a Cloudflare R2 bucket binding. */
export function r2Storage(bucket) {
  return {
    async put(key, bytes, mime) {
      await bucket.put(key, bytes, { httpMetadata: { contentType: mime } });
    },
    /** @returns {Promise<Uint8Array|null>} null when the object is missing */
    async get(key) {
      const object = await bucket.get(key);
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
    async delete(key) {
      await bucket.delete(key);
    },
  };
}

/** Storage in memory, for tests and local development. Lost on restart. */
export function memoryStorage() {
  const objects = new Map();
  return {
    objects,
    async put(key, bytes) {
      objects.set(key, bytes);
    },
    async get(key) {
      return objects.get(key) ?? null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

/** The key for one file. ids must already be checked by the caller. */
export const fileKey = (companyId, projectId, fileId) => `${companyId}/${projectId ?? 'company'}/${fileId}`;
