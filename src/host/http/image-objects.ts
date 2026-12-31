import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AwsClient } from "aws4fetch";
import type { ContentPart } from "../../providers/multimodal-content.ts";
import { contentField, httpHash, isJsonObject, MAX_IMAGE_BYTES } from "./memory-http-protocol.ts";

export interface ImageObjects {
  put(key: string, bytes: Buffer, type: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete?(key: string): Promise<void>;
}

export function prefixImageObjects(objects: ImageObjects, prefix: string): ImageObjects {
  return {
    put: (key, bytes, type) => objects.put(`${prefix}/${key}`, bytes, type),
    get: (key) => objects.get(`${prefix}/${key}`),
    ...(objects.delete ? { delete: (key: string) => objects.delete!(`${prefix}/${key}`) } : {}),
  };
}

export function fileImages(root: string): ImageObjects {
  return {
    async put(key, bytes) {
      const path = join(root, key);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      // Publish only complete files. Concurrent requests for the same bytes share a key.
      const temporary = path + "." + randomUUID();
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
        await link(temporary, path).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST" || !(await readFile(path)).equals(bytes)) throw error;
        });
      } finally {
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    },
    get: (key) => readFile(join(root, key)),
    async delete(key) {
      await unlink(join(root, key)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };
}

export function parseImageS3(value: unknown) {
  if (
    !isJsonObject(value) ||
    typeof value.endpoint !== "string" ||
    typeof value.bucket !== "string" ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value.bucket) ||
    typeof value.region !== "string" ||
    !/^[a-z0-9-]+$/.test(value.region) ||
    Object.keys(value).some((k) => !["endpoint", "region", "bucket", "addressingStyle"].includes(k))
  )
    throw new Error("imageS3 requires endpoint, bucket and region");
  const addressingStyle = value.addressingStyle;
  if (
    addressingStyle !== undefined &&
    addressingStyle !== "path" &&
    addressingStyle !== "virtual-hosted"
  )
    throw new Error("imageS3.addressingStyle must be path or virtual-hosted");
  const url = new URL(value.endpoint);
  const local =
    url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (
    (!local && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("imageS3 requires HTTPS outside loopback and no URL credentials or query");
  return {
    endpoint: url.href.replace(/\/$/, ""),
    bucket: value.bucket,
    region: value.region,
    ...(addressingStyle ? { addressingStyle } : {}),
  };
}

export function s3ObjectUrl(config: ReturnType<typeof parseImageS3>, key: string): string {
  if (config.addressingStyle === "virtual-hosted") {
    const url = new URL(config.endpoint);
    url.hostname = `${config.bucket}.${url.hostname}`;
    url.pathname = url.pathname.replace(/\/$/, "") + "/nmg/images/" + key;
    return url.href;
  }
  return config.endpoint + "/" + config.bucket + "/nmg/images/" + key;
}

export function s3Images(config: ReturnType<typeof parseImageS3>): ImageObjects {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = process.env;
  if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY)
    throw new Error("imageS3 requires AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
  const client = new AwsClient({
    service: "s3",
    region: config.region,
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
    sessionToken: AWS_SESSION_TOKEN,
    retries: 0,
  });
  const request = (key: string, init: RequestInit) =>
    client.fetch(s3ObjectUrl(config, key), {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  return {
    async put(key, bytes, type) {
      const response = await request(key, {
        method: "PUT",
        headers: { "content-type": type, "x-amz-content-sha256": digest(bytes) },
        body: new Uint8Array(bytes),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error("Image upload failed");
    },
    async get(key) {
      const response = await request(key, { method: "GET" });
      const size = Number(response.headers.get("content-length"));
      if (
        !response.ok ||
        !size ||
        size > MAX_IMAGE_BYTES ||
        response.headers.has("content-encoding")
      ) {
        await response.body?.cancel();
        throw new Error("Image download failed");
      }
      return Buffer.from(await response.arrayBuffer());
    },
    async delete(key) {
      const response = await request(key, { method: "DELETE" });
      await response.body?.cancel();
      if (!response.ok && response.status !== 404) throw new Error("Image delete failed");
    },
  };
}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function objectKey(namespace: string, hash: string) {
  return httpHash(namespace) + "/" + hash;
}

/** Only validated data URLs enter here. Store the MIME type and digest in ordered evidence. */
export async function storeImages(parts: ContentPart[], namespace: string, objects: ImageObjects) {
  const stored = [];
  for (const part of parts) {
    if (part.type === "text") {
      stored.push(part);
      continue;
    }
    const { url, detail } = part.image_url;
    const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
    const hash = digest(bytes);
    const mime = url.slice(5, url.indexOf(";"));
    await objects.put(objectKey(namespace, hash), bytes, mime);
    stored.push({ type: "image_object", mime, hash, detail });
  }
  return JSON.stringify(stored);
}

export async function restoreImages(source: string, namespace: string, objects?: ImageObjects) {
  const parts: unknown = JSON.parse(source);
  if (!Array.isArray(parts) || parts.length > 32) throw new Error("Invalid image evidence");
  for (const [i, part] of parts.entries()) {
    if (part.type !== "image_object") continue;
    if (!objects || typeof part.hash !== "string" || !/^[a-f0-9]{64}$/.test(part.hash))
      throw new Error("Invalid image reference");
    const bytes = await objects.get(objectKey(namespace, part.hash));
    if (bytes.length > MAX_IMAGE_BYTES || digest(bytes) !== part.hash)
      throw new Error("Image integrity check failed");
    const url = "data:" + part.mime + ";base64," + bytes.toString("base64");
    parts[i] = { type: "image_url", image_url: { url, detail: part.detail } };
  }
  // Legacy rows already contain data URLs. Apply the same limits as /add.
  const content = contentField(parts);
  if (typeof content === "string") throw new Error("Invalid image evidence");
  return content;
}

/** Best-effort deletion of content-addressed image objects referenced by deleted memories. */
export async function deleteStoredImages(
  evidenceContents: readonly string[],
  namespace: string,
  objects?: ImageObjects,
): Promise<void> {
  if (!objects?.delete || evidenceContents.length === 0) return;
  const keys = new Set<string>();
  for (const source of evidenceContents) {
    try {
      const parts: unknown = JSON.parse(source);
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "image_object" &&
          typeof (part as { hash?: unknown }).hash === "string" &&
          /^[a-f0-9]{64}$/u.test((part as { hash: string }).hash)
        ) {
          keys.add(objectKey(namespace, (part as { hash: string }).hash));
        }
      }
    } catch {
      // Plain text or legacy evidence has no image_object entries.
    }
  }
  await Promise.all([...keys].map((key) => objects.delete!(key).catch(() => {})));
}
