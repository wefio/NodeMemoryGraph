import { MIMEType } from "node:util";

export const JSON_UTF8 = "application/json; charset=utf-8";

export function jsonResponse(body: object, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "content-type": JSON_UTF8, "cache-control": "no-store" },
  });
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

// Decode directly to the string consumed by JSON.parse. Never guess an encoding
// from the payload or substitute replacement characters for invalid input.
export function jsonDecoder(contentType?: string | null): TextDecoder | undefined {
  if (!contentType || contentType === JSON_UTF8 || contentType === "application/json") return utf8;
  try {
    const charset = new MIMEType(contentType).params.get("charset");
    return charset === null || charset.toLowerCase() === "utf-8"
      ? utf8
      : new TextDecoder(charset, { fatal: true });
  } catch {
    return undefined;
  }
}
