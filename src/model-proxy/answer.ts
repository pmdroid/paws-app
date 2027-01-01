import { z } from "zod";

export const KEY_REMOVED = "[removed by Paws]";

const PASSED_BACK =
  /^(?:content-type|retry-after|retry-after-ms|request-id|x-request-id|(?:anthropic|x)-ratelimit-[a-z0-9-]+)$/;
/* Security: Sign-ins, cookies, accounts, and what belongs to this connection or to a proxy before Paws. */
const KEPT_BACK =
  /^(?:authorization|cookie2?|host|x-api-key|api-key|x-goog-api-key|chatgpt-account-id|openai-organization|openai-project|x-paws-.*|x-forwarded.*|x-real-ip|forwarded|via|proxy-.*|connection|keep-alive|te|trailer|transfer-encoding|upgrade|expect|content-length|content-encoding|accept-encoding)$/;
const OTHER_PROVIDER = new Set([
  "content-type",
  "accept",
  "user-agent",
  "anthropic-version",
  "anthropic-beta",
]);
const KeyHeaders = z.record(z.string().regex(/^[a-z0-9-]{1,64}$/), z.string().min(1).max(8192));

export function providerHeaders(from: Headers, maker: boolean, keyHeaders: unknown): Headers {
  const headers = new Headers();
  const ofConnection = new Set(
    (from.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase()),
  );
  for (const [name, value] of from)
    if (maker ? !KEPT_BACK.test(name) && !ofConnection.has(name) : OTHER_PROVIDER.has(name))
      headers.set(name, value);
  for (const [name, value] of Object.entries(KeyHeaders.parse(keyHeaders)))
    headers.set(name, value);
  // Security: Paws looks for the key in the answer, so it must be able to read it.
  headers.set("accept-encoding", "identity");
  return headers;
}

export function answerHeaders(from: Headers, key: string): Headers {
  const headers = new Headers({ "cache-control": "no-store" });
  for (const [name, value] of from)
    if (PASSED_BACK.test(name)) headers.set(name, value.replaceAll(key, KEY_REMOVED));
  return headers;
}

export function isCompressed(headers: Headers): boolean {
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  return encoding !== undefined && encoding !== "" && encoding !== "identity";
}

/* Security: Replaces the key, also when it comes in several pieces. It holds back only bytes that can be the start of
 * the key, so an answer that streams is never late.
 */
export function keyRemover(key: string) {
  const secret = Buffer.from(key);
  const removed = Buffer.from(KEY_REMOVED);
  let held: Buffer = Buffer.alloc(0);
  return {
    push(piece: Uint8Array): Uint8Array {
      const bytes = Buffer.concat([held, piece]);
      const parts: Buffer[] = [];
      let from = 0;
      for (let at = bytes.indexOf(secret); at !== -1; at = bytes.indexOf(secret, from)) {
        parts.push(bytes.subarray(from, at), removed);
        from = at + secret.length;
      }
      let keep = Math.min(secret.length - 1, bytes.length - from);
      while (keep > 0 && !bytes.subarray(bytes.length - keep).equals(secret.subarray(0, keep)))
        keep--;
      parts.push(bytes.subarray(from, bytes.length - keep));
      held = bytes.subarray(bytes.length - keep);
      return Buffer.concat(parts);
    },
    // Why: The answer ended, so these bytes were not the key.
    rest: (): Uint8Array => held,
  };
}
