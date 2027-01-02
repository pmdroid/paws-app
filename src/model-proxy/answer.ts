import { z } from "zod";

export const KEY_REMOVED = "[removed by Paws]";

// Security: Whole names only, because a provider could write the key into the rest of one.
const PASSED_BACK =
  /^(?:content-type|retry-after|retry-after-ms|request-id|x-request-id|anthropic-ratelimit-(?:(?:requests|(?:priority-)?(?:input-|output-)?tokens)-)?(?:limit|remaining|reset)|x-ratelimit-(?:limit|remaining|reset)(?:-(?:requests|(?:project-|input-|output-)?tokens))?)$/;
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
  for (const [name, value] of from) {
    if (!PASSED_BACK.test(name)) continue;
    const remover = keyRemover(key);
    const clean = [remover.push(Buffer.from(value, "latin1")), remover.rest()];
    headers.set(name, Buffer.concat(clean).toString("latin1"));
  }
  return headers;
}

export function isCompressed(headers: Headers): boolean {
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  return encoding !== undefined && encoding !== "" && encoding !== "identity";
}

/* Security: Whether `keyRemover` finds this key. Another one may not be sent, because the answer could repeat it. */
export const isRemovable = (key: string) => /^[!-~]+$/.test(key) && /[^\\]/.test(key);

const BACKSLASH = "005c";
const MOST_SLASHES = 64;

/* Security: Where the key that starts here ends, 0 when it is not the key, or null when the text ends too early to
 * know. JSON can write each character as an escape, also in JSON within JSON, and who reads the answer would get the key
 * back. So any backslashes may stand before a character, and all of them go with the key. One that stayed would break the
 * JSON around it. `key` has no backslashes of its own.
 */
function keyEnd(text: string, at: number, key: string): number | null {
  for (const char of key) {
    const code = char.charCodeAt(0).toString(16).padStart(4, "0");
    for (let slashes = 0; ; slashes++) {
      if (at === text.length) return null;
      if (slashes > MOST_SLASHES) return 0;
      if (text[at] === "\\") {
        at++;
        continue;
      }
      if (slashes > 0 && text[at] === "u") {
        const hex = text.slice(at + 1, at + 5).toLowerCase();
        if (hex.length < 4 && (code.startsWith(hex) || BACKSLASH.startsWith(hex))) return null;
        if (hex === BACKSLASH || hex === code) at += 5;
        if (hex === BACKSLASH) continue;
        if (hex === code) break;
      }
      if (text[at] !== char) return 0;
      at++;
      break;
    }
  }
  return at;
}

/* Security: Replaces the key, also when it comes in several pieces. It holds back only what can be the start of the
 * key, so an answer that streams is never late.
 */
export function keyRemover(key: string) {
  const secret = key.replaceAll("\\", "");
  let held = "";
  return {
    push(piece: Uint8Array): Uint8Array {
      // Why: Latin-1 has one character for each byte, so a piece may end inside a character of the answer.
      const text = held + Buffer.from(piece).toString("latin1");
      let passed = "";
      let from = 0;
      held = "";
      for (let at = 0; at < text.length;) {
        const end = keyEnd(text, at, secret);
        if (end === 0) {
          // Invariant: Backslashes go in pairs, so none that is escaped is taken for the start of an escape.
          at += text.startsWith("\\\\", at) ? 2 : 1;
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
