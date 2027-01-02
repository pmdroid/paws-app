const REMOVED = "[removed by Paws]";
const SLASH = "\\";
const MAX_SPELLINGS = 65_536;

/* Why: Text that may be part of the key, as repeated pieces. A run of backslashes is one piece with a count,
 * also when each is written `\u005c`. `start` and `end` count from the start of the answer.
 */
class HeldText {
  private pieces: { text: string; times: number }[] = [];
  start = 0;
  end = 0;

  add(text: string) {
    this.end += text.length;
    const last = this.pieces.at(-1);
    if (last?.text === text) last.times++;
    else this.pieces.push({ text, times: 1 });
    // Security: Only a run that keeps changing how it writes its backslashes ends here. The key could follow.
    if (this.pieces.length > MAX_SPELLINGS) throw new Error("Paws can't check this answer.");
  }

  // Invariant: The text ends with `u005c` in any case, after a backslash, and all of it is held.
  joinEscapedSlash() {
    let text = `u005${this.pieces.at(-1)!.text}`;
    this.pieces.length -= 4;
    const before = this.pieces.at(-1)!;
    if (before.text === SLASH) {
      if (--before.times === 0) this.pieces.pop();
      text = SLASH + text;
    }
    this.end -= text.length;
    this.add(text);
  }

  takeUntil(position: number) {
    let out = "";
    let used = 0;
    while (this.start < position) {
      const { text, times } = this.pieces[used]!;
      const taken = Math.min(position - this.start, text.length * times);
      const whole = Math.floor(taken / text.length);
      const cut = taken % text.length;
      out += text.repeat(whole) + text.slice(0, cut);
      this.start += taken;
      if (whole === times) used++;
      else this.pieces[used] = { text, times: times - whole - (cut ? 1 : 0) };
      if (cut) this.pieces.splice(used, 0, { text: text.slice(cut), times: 1 });
    }
    if (used) this.pieces.splice(0, used);
    return out;
  }
}

/* Why: One way to read the held text as a part of the key. `tail` is what came of an escape: "" between two
 * characters, a backslash in a run of them, or "u" and its digits.
 */
type Reading = Readonly<{ start: number; matched: number; tail: string }>;

/* Security: Finds the key as it is and with JSON escapes, in JSON inside of JSON at any depth. It doesn't find
 * a key that the service returns in base64, percent-encoded, spread over several fields, or with the letters
 * and digits of an escape escaped once more. Takes and returns text with one character per byte.
 */
export function createKeyFilter(key: string) {
  if (!/^[A-Za-z0-9._~+/=:-]{8,}$/.test(key))
    throw new Error("Paws can't use this API key: it is too short or has an unusual character.");
  const escapes = [...key].map((letter) => `u00${letter.charCodeAt(0).toString(16)}`);
  const held = new HeldText();
  let readings: Reading[] = [];

  const step = (reading: Reading, character: string): Reading | null => {
    const { matched, tail } = reading;
    const next = { ...reading, matched: matched + 1, tail: "" };
    if (tail === SLASH) {
      if (character === SLASH) return reading;
      if (character === "u") return { ...reading, tail: "u" };
      return character === "/" && key[matched] === "/" ? next : null;
    }
    if (!tail) {
      if (character === key[matched]) return next;
      return character === SLASH ? { ...reading, tail: SLASH } : null;
    }
    const digits = tail + character.toLowerCase();
    if (digits === escapes[matched]) return next;
    if (digits === "u005c") return { ...reading, tail: SLASH };
    const known = [escapes[matched]!, "u005c"].some((escape) => escape.startsWith(digits));
    return known ? { ...reading, tail: digits } : null;
  };

  const read = (character: string) => {
    const following: Reading[] = [];
    // Invariant: In the order of their start, so of two equal readings the longer text stays.
    const keep = (next: Reading | null) => {
      const same = ({ matched, tail }: Reading) => matched === next?.matched && tail === next.tail;
      if (next && !following.some(same)) following.push(next);
    };
    let joined = false;
    const position = held.end;
    held.add(character);
    for (const reading of readings) {
      const next = step(reading, character);
      joined ||= next?.tail === SLASH && reading.tail.startsWith("u");
      keep(next);
      // Why: The backslashes before the key go with it, or the one left over would escape the "[".
      if (reading.matched === 0 && reading.tail === SLASH && character === key[0])
        keep({ start: reading.start, matched: 1, tail: "" });
    }
    if (character === SLASH) keep({ start: position, matched: 0, tail: SLASH });
    if (character === key[0]) keep({ start: position, matched: 1, tail: "" });
    if (joined) held.joinEscapedSlash();
    const found = following.find(({ matched }) => matched === key.length);
    readings = found ? [] : following;
    const out = held.takeUntil(found?.start ?? readings[0]?.start ?? held.end);
    if (found) held.takeUntil(held.end);
    return found ? out + REMOVED : out;
  };

  return {
    push(text: string) {
      let out = "";
      for (const character of text)
        if (readings.length || character === SLASH || character === key[0]) out += read(character);
        else {
          held.start = ++held.end;
          out += character;
        }
      return out;
    },
    end() {
      readings = [];
      return held.takeUntil(held.end);
    },
  };
}

export function withoutKey(key: string): TransformStream<Uint8Array, Uint8Array> {
  const filter = createKeyFilter(key);
  const send = (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (text) controller.enqueue(Buffer.from(text, "latin1"));
  };
  return new TransformStream({
    transform: ({ buffer, byteOffset, byteLength }, controller) =>
      send(filter.push(Buffer.from(buffer, byteOffset, byteLength).toString("latin1")), controller),
    flush: (controller) => send(filter.end(), controller),
  });
}

const LIMITS = ["limit", "remaining", "reset"];
/* Security: Whole names. A service's other headers can name the account that owns the key. */
const ANSWER_HEADERS = [
  ...["content-type", "retry-after", "retry-after-ms", "request-id", "x-request-id"],
  ...["requests", "tokens", "input-tokens", "output-tokens"].flatMap((kind) =>
    LIMITS.map((part) => `anthropic-ratelimit-${kind}-${part}`),
  ),
  ...["", "-requests", "-tokens"].flatMap((kind) =>
    LIMITS.map((part) => `x-ratelimit-${part}${kind}`),
  ),
];

export function answerHeaders(from: Headers, key: string): Headers {
  const headers = new Headers();
  for (const name of ANSWER_HEADERS) {
    const value = from.get(name);
    const filter = createKeyFilter(key);
    if (value !== null) headers.set(name, filter.push(value) + filter.end());
  }
  return headers;
}

const OTHER_PROVIDER_HEADERS = ["accept", "user-agent", "anthropic-version", "anthropic-beta"];

/* Security: Sign-ins and accounts of the caller, what Paws and its proxies add, and what belongs to one connection. */
const NEVER_SENT = new RegExp(
  `^(?:${[
    "(?:x-)?(?:goog-)?api-key|authorization|cookie2?|host|openai-(?:organization|project)|x-paws-.*",
    "proxy-.*|x-forwarded(?:-.*)?|forwarded|via|x-real-ip|(?:true|x|cf)-(?:client|connecting)-ip|(?:tailscale|cf)-.*",
    "connection|keep-alive|te|trailer|transfer-encoding|upgrade|expect|content-(?:length|encoding)",
  ].join("|")})$`,
);

export function requestHeaders(
  from: Headers,
  to: Readonly<{ maker: boolean; keyHeaders: Readonly<Record<string, string>> }>,
): Headers {
  const ofConnection = (from.get("connection") ?? "").toLowerCase().split(/\s*,\s*/);
  const headers = new Headers();
  for (const [name, value] of from) {
    const maker = !NEVER_SENT.test(name) && !ofConnection.includes(name);
    if (to.maker ? maker : OTHER_PROVIDER_HEADERS.includes(name)) headers.set(name, value);
  }
  /* Security: The body was checked as JSON in UTF-8, and another charset could give it another meaning.
   * In a compressed answer, the filter can't find the key.
   */
  const fixed = { "content-type": "application/json", "accept-encoding": "identity" };
  for (const [name, value] of Object.entries({ ...fixed, ...to.keyHeaders }))
    headers.set(name, value);
  return headers;
}
