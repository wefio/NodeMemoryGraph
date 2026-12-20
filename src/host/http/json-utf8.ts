export const JSON_UTF8 = "application/json; charset=utf-8";

export function jsonResponse(body: object, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "content-type": JSON_UTF8, "cache-control": "no-store" },
  });
}

// JSON defaults to UTF-8. Reject conflicting declarations before parsing the bytes.
export function acceptsUtf8(contentType: string | null): boolean {
  return (
    !contentType ||
    contentType
      .split(";")
      .slice(1)
      .every(
        (parameter) =>
          !/^\s*charset\s*=/iu.test(parameter) ||
          /^\s*charset\s*=\s*(?:utf-?8|"utf-?8")\s*$/iu.test(parameter),
      )
  );
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export function decodeUtf8(bytes: ArrayBuffer | Uint8Array): string {
  return decoder.decode(bytes);
}
