const REMOVED = "[removed by Paws]";
const SLASH = "\\";
const ESCAPED_SLASHES = ["u005c", "u005C", "\\u005c", "\\u005C"];
const LETTERS = 0x110000;
const ONCE = 2 ** 21;

/* Why: Text that may be part of the key. A piece says how often a letter or an escaped backslash comes in a row.
 * Only a run that keeps changing how it writes its backslashes takes more, a number for each change, because
 * it has to come back as it was when no key follows.
 */
class HeldText {
  private pieces: number[] = [];
  // Invariant: Both start again after each key.
  start = 0;
  end = 0;

  add(text: string) {
    this.end += text.length;
    const id = text.length < 5 ? text.codePointAt(0)! : LETTERS + ESCAPED_SLASHES.indexOf(text);
    const last = this.pieces.length - 1;
    if (last >= 0 && this.pieces[last]! % ONCE === id) this.pieces[last]! += ONCE;
    else this.pieces.push(ONCE + id);
  }

  // Invariant: The text ends with `u005c` in any case, after a backslash, and all of it is held.
  joinEscapedSlash(last: string) {
    let text = `u005${last}`;
    this.pieces.length -= 4;
    const before = this.pieces.length - 1;
    if (this.pieces[before]! % ONCE === SLASH.charCodeAt(0)) {
      if ((this.pieces[before]! -= ONCE) < ONCE) this.pieces.pop();
      text = SLASH + text;
    }
    this.end -= text.length;
    this.add(text);
  }

  // Invariant: The position is never inside of an escaped backslash, because no reading starts there.
  takeUntil(position: number) {
    let out = "";
    let used = 0;
    while (this.start < position) {
      const piece = this.pieces[used]!;
      const id = piece % ONCE;
      const text = ESCAPED_SLASHES[id - LETTERS] ?? String.fromCodePoint(id);
      const times = Math.min(Math.floor(piece / ONCE), (position - this.start) / text.length);
      out += text.repeat(times);
      this.start += times * text.length;
      if ((this.pieces[used] = piece - times * ONCE) < ONCE) used++;
    }
    if (used) this.pieces.splice(0, used);
    return out;
  }
}

/* Why: `tail` is what came of an escape: "" between two characters, a backslash in a run, or "u" and its digits. */
type Reading = Readonly<{ start: number; matched: number; tail: string }>;

/* Security: Finds the key as it is and with JSON escapes, in JSON inside of JSON at any depth. It doesn't find
 * a key that the service returns in base64, percent-encoded, spread over several fields, or with the letters
 * and digits of an escape escaped once more. Takes and returns text with one character per byte.
 */
export function createKeyFilter(key: string) {
  // Why: A number in JSON could hold a key that reads as one, and the text put for it would not be valid there.
  const number = /^:?-?\d*\.?\d*(?:[eE][+-]?\d*)?$/;
  if (!/^[A-Za-z0-9._~+/=:-]{8,}$/.test(key) || number.test(key))
    throw new Error("Paws can't use this API key: it is short, a number or has an unusual letter.");
  const escapes = [...key].map((letter) => `u00${letter.charCodeAt(0).toString(16)}`);
  const starts = SLASH + key[0];
  let held = new HeldText();
  let readings: Reading[] = [];

  const step = (reading: Reading, character: string): Reading | null => {
    const { matched, tail } = reading;
    const next = { ...reading, matched: matched + 1, tail: "" };
    if (tail === SLASH) {
      if (character === SLASH) return reading;
      if (character === "u") return { ...reading, tail: "u" };
      return character === "/" && key[matched] === "/" ? next : null;
    }
    if (!tail && character === key[matched]) return next;
    if (!tail) return character === SLASH ? { ...reading, tail: SLASH } : null;
    const digits = tail + character.toLowerCase();
    if (digits === escapes[matched]) return next;
    if (digits === "u005c") return { ...reading, tail: SLASH };
    // Why: The key can start inside of any escape, which then goes with it as a whole.
    const known = matched
      ? [escapes[matched]!, "u005c"].some((escape) => escape.startsWith(digits))
      : /^u[0-9a-f]{0,3}$/.test(digits);
    return known ? { ...reading, tail: digits } : null;
  };

  const read = (character: string) => {
    const following: Reading[] = [];
    // Invariant: In the order of their start, so of two equal readings the longer text stays.
    const kept = new Set<string>();
    const keep = (next: Reading | null) => {
      if (!next || kept.size === kept.add(next.matched + next.tail).size) return;
      following.push(next);
    };
    let joined = false;
    const position = held.end;
    held.add(character);
    for (const reading of readings) {
      const next = step(reading, character);
      joined ||= next?.tail === SLASH && reading.tail.startsWith("u");
      keep(next);
      // Why: What an escape has before the key goes with it, or the backslash left over would escape the "[".
      if (reading.matched === 0 && character === key[0])
        keep({ start: reading.start, matched: 1, tail: "" });
    }
    if (character === SLASH) keep({ start: position, matched: 0, tail: SLASH });
    if (character === key[0]) keep({ start: position, matched: 1, tail: "" });
    if (joined) held.joinEscapedSlash(character);
    const found = following.find(({ matched }) => matched === key.length);
    readings = found ? [] : following;
    const out = held.takeUntil(found?.start ?? readings[0]?.start ?? held.end);
    if (found) held = new HeldText();
    return found ? out + REMOVED : out;
  };

  return {
    push(text: string) {
      let out = "";
      for (const character of text)
        // Invariant: Nothing is held without a reading.
        out += readings.length || starts.includes(character) ? read(character) : character;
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
    const passes = to.maker ? !NEVER_SENT.test(name) : OTHER_PROVIDER_HEADERS.includes(name);
    if (passes && !ofConnection.includes(name)) headers.set(name, value);
  }
  // Security: The body was checked as JSON in UTF-8, and the filter can't find the key in a compressed answer.
  const fixed = { "content-type": "application/json", "accept-encoding": "identity" };
  for (const [name, value] of Object.entries({ ...fixed, ...to.keyHeaders }))
    headers.set(name, value);
  return headers;
}
