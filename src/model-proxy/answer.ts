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

/* Security: Where the key that starts here ends, 0 when it is not the key, or null when the text ends too early to
 * know. JSON can write each character as an escape, and who reads the answer would get the key back.
 */
function keyEnd(text: string, at: number, key: string): number | null {
  for (const char of key) {
    if (at === text.length) return null;
    if (text[at] === char) {
      at++;
      continue;
    }
    if (text[at] !== "\\") return 0;
    const escape = `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
    const found = text.slice(at, at + 6).toLowerCase();
    if (found === escape) at += 6;
    else if (char === "/" && found[1] === char) at += 2;
    else return found.length < 6 && escape.startsWith(found) ? null : 0;
  }
  return at;
}

/* Security: Replaces the key, also when it comes in several pieces. It holds back only what can be the start of the
 * key, so an answer that streams is never late.
 */
export function keyRemover(key: string) {
  // Why: Latin-1 has one character for each byte, so a piece may end inside a character of the answer.
  const secret = Buffer.from(key).toString("latin1");
  let held = "";
  return {
    push(piece: Uint8Array): Uint8Array {
      const text = held + Buffer.from(piece).toString("latin1");
      let passed = "";
      let from = 0;
      held = "";
      for (let at = 0; at < text.length;) {
        const end = keyEnd(text, at, secret);
        if (end === 0) {
          at++;
          continue;
        }
        passed += text.slice(from, at);
        if (end === null) held = text.slice(at);
        else passed += KEY_REMOVED;
        from = at = end ?? text.length;
      }
      return Buffer.from(passed + text.slice(from), "latin1");
    },
    // Why: The answer ended, so this was not the key.
    rest: (): Uint8Array => Buffer.from(held, "latin1"),
  };
}
