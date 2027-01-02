import { expect, test } from "bun:test";
import { answerHeaders, createKeyFilter, requestHeaders, withoutKey } from ".";

const KEY = "sk-a/b+c_9";
const MARK = "[removed by Paws]";
const filtered = (pieces: Iterable<string>, key = KEY) => {
  const filter = createKeyFilter(key);
  return [...pieces].map((piece) => filter.push(piece)).join("") + filter.end();
};
const unicode = (text: string) =>
  text.replace(/./g, (letter) => `\\u00${letter.charCodeAt(0).toString(16)}`);
const nested = (json: string, levels: number): string =>
  levels ? nested(JSON.stringify([json]), levels - 1) : json;
const innermost = (json: string, levels: number): unknown =>
  levels ? innermost(JSON.parse(json)[0], levels - 1) : JSON.parse(json);
let seed = 7;
const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
const some = (pieces: readonly string[], most: number) =>
  Array.from({ length: random(most) }, () => pieces[random(pieces.length)]!);

test("the key is removed at every split position, and JSON stays valid at every level", () => {
  const upper = unicode(KEY).replace(/[a-f]/g, (digit) => digit.toUpperCase());
  const slash = ["\\/", "\\u002F"].map((escape) => KEY.replace("/", escape));
  for (const key of [KEY, unicode(KEY), upper, ...slash])
    for (const levels of [0, 1, 3]) {
      const text = nested(`["x\\n${key}y","C:\\\\dir\\u005c\\n"]`, levels);
      const expected = filtered([text]);
      expect(innermost(expected, levels)).toEqual([`x\n${MARK}y`, "C:\\dir\\\n"]);
      for (let at = 1; at < text.length; at++)
        expect(filtered([text.slice(0, at), text.slice(at)])).toBe(expected);
      expect(filtered(text)).toBe(expected);
    }
});

test("backslashes before an escape go with the key, however many and however written", () => {
  for (const count of [1, 65, 10_000])
    for (const slash of ["\\", "\\u005c", "\\u005C", "\\\\u005c"]) {
      const run = slash.repeat(count);
      const inside = unicode(KEY[0]!) + run + unicode(KEY.slice(1)).slice(1);
      for (const text of [run + unicode(KEY).slice(1), inside, KEY.replace("/", () => `${run}/`)])
        expect(filtered([`a${text}b`]) === `a${MARK}b`).toBe(true);
    }
  expect(filtered(["\\u005cu005cu005c/b+c_9xx"], "/b+c_9xx")).toBe(MARK);
  // Why: These keys can start inside of an escape, which may not stay there cut in two.
  const tokens = "\\\\ \\u005c \\u1234 \\n c abcdef u005c".split(" ");
  for (const key of ["nabcdefg", "1234abcdef", "34abcdef", "u005cu005c", "cccccccc"])
    for (let round = 0; round < 1_000; round++) {
      const pieces = [...tokens, key, unicode(key)];
      const levels = random(4);
      const json = filtered(nested(`["${some(pieces, 8).join("")}"]`, levels), key);
      expect(String(innermost(json, levels))).not.toContain(key);
    }
});

test("text that is not the key comes back unchanged, and goes on at once", () => {
  const filter = createKeyFilter(KEY);
  expect(["data: hello", "sk", "y"].map(filter.push)).toEqual(["data: hello", "", "sky"]);
  expect(filtered(["aaaaaaaaab"], "aaaaaaab")).toBe(`aa${MARK}`);
  const pieces = ["\\", "u005c", "u005C", "\\u0073", "u006b", "s", "k", "-", "a", "/", "0", "é"];
  for (let round = 0; round < 3_000; round++) {
    const parts = some(pieces, 40);
    expect(filtered(parts)).toBe(parts.join(""));
  }
  // Why: These keys are made of the letters of an escape.
  for (const key of ["u005cu005c", "005c005c", "cccccccc"])
    for (let round = 0; round < 1_000; round++) {
      const text = [...some(pieces, 12), key, ...some(pieces, 12)].join("");
      expect(filtered([text], key)).not.toContain(key);
      expect(filtered(text, key)).toBe(filtered([text], key));
    }
  // Why: Work that grows with the square of the length would not end within the test's time.
  const mixed = "\\u005c\\u005C\\".repeat(30_000);
  const runs = ["\\", "\\u005c", "sk\\"].map((slash) => slash.repeat(100_000));
  for (const run of [...runs, mixed, `sk${mixed}`]) expect(filtered([run]) === run).toBe(true);
  expect(filtered([`${mixed}u0073k${mixed}${unicode(KEY.slice(2)).slice(1)}`])).toBe(MARK);
});

test("only a key that the filter can find is taken, and the error doesn't repeat it", () => {
  const keys = 'short-7|a space-1|quote"12|back\\slash|ümlaut-1|line-12\n|12345678|:-1.5e+10';
  for (const key of keys.split("|")) {
    expect(() => withoutKey(key)).toThrow("Paws can't use this API key");
    expect(() => withoutKey(key)).not.toThrow(key);
  }
  createKeyFilter("aZ09._~+/=:-");
});

test("a stream and the known headers lose the key and nothing else", async () => {
  const answer = new Blob([`"é ${KEY} 京都"`]).stream().pipeThrough(withoutKey(KEY));
  expect(await new Response(answer).text()).toBe(`"é ${MARK} 京都"`);
  const kept = { "content-type": "a", "retry-after": "3", "x-ratelimit-reset-tokens": "6m" };
  const others = { "set-cookie": "a=b", "anthropic-ratelimit-other": "1", "x-echo": KEY };
  const headers = answerHeaders(new Headers({ ...kept, ...others, "request-id": KEY }), KEY);
  expect(Object.fromEntries(headers)).toEqual({ ...kept, "request-id": MARK });
});

test("a maker gets the agent's headers without sign-ins, and another provider only a few", () => {
  const few = { accept: "a", "user-agent": "b", "anthropic-version": "c", "anthropic-beta": "d" };
  const never = `authorization x-api-key api-key x-goog-api-key cookie host openai-organization te
    openai-project x-paws-run proxy-authorization x-forwarded-for forwarded via keep-alive trailer
    tailscale-user-login transfer-encoding upgrade content-length content-encoding x-hop`;
  const from = new Headers({ ...few, "x-app": "cli", "accept-encoding": "br" });
  for (const name of never.split(/\s+/)) from.set(name, "private");
  from.set("connection", "close, X-Hop");
  const keyHeaders = { "x-api-key": KEY };
  const set = { "content-type": "application/json", "accept-encoding": "identity", ...keyHeaders };
  const sent = (maker: boolean) => Object.fromEntries(requestHeaders(from, { maker, keyHeaders }));
  expect(sent(false)).toEqual({ ...few, ...set });
  expect(sent(true)).toEqual({ ...few, ...set, "x-app": "cli" });
  from.set("connection", "Accept");
  for (const maker of [true, false]) expect(sent(maker)).not.toHaveProperty("accept");
});
