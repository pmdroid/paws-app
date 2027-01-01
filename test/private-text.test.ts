import { expect, test } from "bun:test";
import { redactAgentText } from "../src/runner-protocol";
import { withoutPrivate } from "../src/workflows/question";

/* Why: Anybody outside can write a ticket, and a text is read whole before its secrets are hidden. */
for (const [name, text] of [
  ["one word without an end", "a".repeat(256_000)],
  ["the word token again and again", "token-".repeat(40_000)],
  ["token without a break", "token".repeat(50_000)],
  ["an address that never ends", "a@".repeat(100_000)],
  ["token and many spaces", `token${" ".repeat(20_000)}`],
] as const)
  test(`secrets are searched quickly in ${name}`, () => {
    const began = performance.now();
    redactAgentText(text);
    withoutPrivate(text);
    expect(performance.now() - began).toBeLessThan(1_000);
  });

test("addresses and secrets are hidden wherever they stand", () => {
  for (const [text, clean] of [
    ["a@b.co+c@d.co", "[email][email]"],
    ["ask ada.l+x@mail.acme.example, or a@b", "ask [email], or a@b"],
    ["x-my_api-key: abc", "x-my_api-key: [redacted]"],
    ["next=token=abc", "next=token=[redacted]"],
    ["éapi_key=abc", "éapi_key=[redacted]"],
    ['--password = "a b" end', '--password = "[redacted]" end'],
    ["tokens_left: 5, cookie", "tokens_left: [redacted], cookie"],
  ] as const)
    expect(withoutPrivate(text)).toBe(clean);
});
