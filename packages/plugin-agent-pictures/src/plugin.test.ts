import { expect, test } from "bun:test";
import type { AgentEvidence, AgentFile, CheckInput, JsonValue } from "../../../src/plugins/api";
import plugin from "./index";

const { check, definition } = plugin();

async function run(found: AgentEvidence, config: Record<string, JsonValue> = {}) {
  const asked: string[] = [];
  const input: CheckInput = {
    itemId: "item",
    checkId: "look",
    attemptId: "attempt",
    round: 1,
    repository: "test/repo",
    base: "base",
    head: "head",
    config: { evidence: "visual-proof", ...config },
  };
  const result = await check.run(
    {
      signal: new AbortController().signal,
      agentEvidence: {
        async read(checkId) {
          asked.push(checkId);
          return found;
        },
      },
    },
    input,
  );
  expect(asked).toEqual(["visual-proof"]);
  return result;
}

const file = (id: string, name = `${id}.png`, mediaType = "image/png"): AgentFile => ({
  id,
  name,
  mediaType,
  sha256: id.padEnd(64, "0"),
});
const ready = (...files: AgentFile[]): AgentEvidence => ({ state: "ready", files });

async function shown(found: AgentEvidence, config?: Record<string, JsonValue>) {
  const result = await run(found, config);
  if (result.kind !== "needs_approval") throw new Error(`The check ended with ${result.kind}`);
  return result;
}

test("asks about the pictures and videos in the order the agent recorded them", async () => {
  const result = await shown(ready(file("b"), file("a", "Menu opens", "video/webm"), file("c")));
  expect(result).toEqual({
    kind: "needs_approval",
    question: "Does this look right?",
    show: [
      { kind: "image", title: "b.png", file: { id: "b", sha256: file("b").sha256 } },
      { kind: "video", title: "Menu opens", file: { id: "a", sha256: file("a").sha256 } },
      { kind: "image", title: "c.png", file: { id: "c", sha256: file("c").sha256 } },
    ],
    draw: true,
  });
});

test("skipped files ask nobody, and unavailable or no files block with their own reason", async () => {
  expect(await run({ state: "skipped" })).toEqual({ kind: "pass", evidence: [] });
  expect(await run({ state: "unavailable", reason: "nothing was published" })).toEqual({
    kind: "blocked",
    reason: "Can't show the files of visual-proof: nothing was published",
  });
  expect(await run(ready())).toEqual({
    kind: "blocked",
    reason: "visual-proof has no pictures or videos to show",
  });
});

test("the live preview comes last, and only when the check asks for it", async () => {
  const asked = await shown(ready(file("a")), { preview: true });
  expect(asked.show.at(-1)).toEqual({ kind: "preview", title: "Live preview" });
  const without = await shown(ready(file("a")), { preview: false });
  expect(without.show.map(({ kind }) => kind)).toEqual(["image"]);
});

test.each([
  [41, false, 41, null],
  [42, false, 40, 2],
  [41, true, 39, 2],
  [40, true, 40, null],
])("%i files with preview %p show %i of them", async (count, preview, pictures, more) => {
  const files = Array.from({ length: count }, (_, index) => file(`f${index}`));
  const { show } = await shown(ready(...files), { preview });
  expect(show.length).toBeLessThanOrEqual(41);
  expect(show.flatMap((item) => (item.kind === "image" ? [item.file.id] : []))).toEqual(
    files.slice(0, pictures).map(({ id }) => id),
  );
  const text = show.find((item) => item.kind === "text");
  if (more === null) expect(text).toBeUndefined();
  else expect(text).toMatchObject({ text: `${more} more are under Evidence.` });
});

test("a file name with line breaks, direction marks or no letters still gives a title", async () => {
  const { show } = await shown(
    ready(file("a", "one\ntwo\u202e.png"), file("b", "\u0007"), file("c", "😀".repeat(150))),
  );
  expect(show.map(({ title }) => title)).toEqual([
    "one two .png",
    "File without a name",
    "😀".repeat(100),
  ]);
});

test("needs only the agent's files, and the evidence check's name", () => {
  expect(definition.needs).toEqual(["agentEvidence"]);
  expect(definition.configSchema).toMatchObject({ required: ["evidence"] });
});
