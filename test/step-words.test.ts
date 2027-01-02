import { describe, expect, test } from "bun:test";
import {
  statesProblem,
  StepStatesForm,
  VmWordsForm,
  vmWordsProblem,
  wordsOf,
  type VmWords,
} from "../src/plugins";
import {
  approved,
  Evidence,
  one,
  Proposal,
  Report,
  step,
  type StepState,
  type StepStates,
} from "../src/plugins/api";
import { createSpeaker, fixedWords } from "../src/workflows/step-says";

const rolling: StepState = {
  ...{ means: "working", line: "{ready} of {all} servers are updated on {host}" },
  ...{ outside: "{ready} of {all} servers are updated", detail: "The last answer: {answer}" },
  facts: { ready: "count", all: "count", host: "name", answer: "text" },
};
const facts = { ready: 2, all: 5, host: "shop-1", answer: "ok" };
const say = (given: object, says?: string) => {
  const about = { says, secrets: ["hunter2"] };
  const came = wordsOf({ rolling }, "rolling", { ...facts, ...given }, about);
  if (typeof came === "string") throw new Error(came);
  return came;
};

describe("a state that Paws refuses", () => {
  const wrong = (state: object, name = "one", hasCode = true) => {
    const given = { [name]: { means: "working", line: "Works", ...state } };
    const read = StepStatesForm.safeParse(given);
    return read.success ? statesProblem(read.data as StepStates, hasCode) : "form";
  };
  const host = { facts: { host: "name" } };
  const answer = { facts: { answer: "text" } };

  test("what is right stays right", () => {
    expect(statesProblem({ rolling }, true)).toBeNull();
    expect(wrong({})).toBeNull();
    expect(wrong({ detail: "It said {answer}", ...answer })).toBeNull();
    expect(wrong({ means: "problem", who: "admin", act: "plugin-settings" })).toBeNull();
    expect(wrong({ means: "person", who: "team" }, "asking", false)).toBeNull();
  });
  test.each([
    ["an unknown meaning", { means: "passed" }],
    ["somebody that Paws doesn't know", { means: "problem", who: "boss" }],
    ["nobody who has to act", { means: "problem" }],
    ["somebody who has to act while it works", { who: "admin" }],
    ["a button that Paws doesn't have", { means: "problem", who: "admin", act: "merge" }],
    ["a kind of fact that Paws doesn't know", { facts: { host: "secret" } }],
    ["another field", { link: "x" }],
    ["a line that is too long", { line: "x".repeat(121) }],
    ["too many facts", { facts: Object.fromEntries([..."abcdefghijk"].map((a) => [a, "count"])) }],
  ])("%s", (_, state) => expect(wrong(state)).toBe("form"));
  test.each([
    ["a fact that it doesn't have", { line: "On {host}" }, "{host}, which isn't one of its facts"],
    ["text in a line", { line: "It said {answer}", ...answer }, `because it is a "text"`],
    ["text in an outside line", { outside: "Said {answer}", ...answer }, `because it is a "text"`],
    ["a private name outside", { outside: "On {host}", ...host }, `because it is a "name"`],
    ["a lost brace", { line: "On {host", ...host }, "belongs to no fact"],
    ["a line break", { line: "One\ntwo" }, "plain text"],
    ["a link", { line: "See https://example.com" }, "plain text"],
    ["a link without a scheme", { line: "See www.example.com" }, "plain text"],
    ["a link in Markdown", { line: "See [it](example.com)" }, "plain text"],
    ["a mention", { line: "Ask @everyone" }, "plain text"],
    ["a secret", { line: "password=hunter2" }, "plain text"],
    ["a text that turns around", { line: "Works \u202e.won" }, "plain text"],
    ["half of a character", { line: "Works \ud83d" }, "plain text"],
    ["a person in a step with code", { means: "person", who: "team" }, "asks a person"],
  ])("%s", (_, state, says) => expect(wrong(state)).toContain(says));
  test("the two fixed names keep their meaning and have no facts", () => {
    expect(wrong({ means: "waiting" }, "running")).toContain(`has to mean "working"`);
    expect(wrong({ line: "On {host}", ...host }, "running")).toContain("has no facts");
    expect(wrong({}, "asking", false)).toContain(`has to mean "person"`);
  });
  test("more than twelve states", () => {
    const many = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (__, at) => [`s${at}`, { means: "working", line: "Works" }]),
      );
    expect(StepStatesForm.safeParse(many(12)).success).toBe(true);
    expect(StepStatesForm.safeParse(many(13)).success).toBe(false);
  });
});

describe("finished words", () => {
  test("a private name and a text stay out of what may leave Paws", () => {
    expect(say({})).toEqual({
      words: {
        ...{ state: "rolling", means: "working", who: null, act: null },
        line: "2 of 5 servers are updated on shop-1",
        detail: "The last answer: ok",
        outside: "2 of 5 servers are updated",
        outsideFile: null,
      },
      facts: { ready: 2, all: 5, host: "shop-1" },
    });
    const { outside: _, ...bare } = rolling;
    const came = wordsOf({ bare }, "bare", facts);
    expect(came).toMatchObject({ words: { outside: null } });
  });
  test("a file says it in its own words, which leave Paws only without a private name", () => {
    expect(say({}, "{ready} of {all} shops").words).toMatchObject({
      ...{ line: "2 of 5 shops", outside: "2 of 5 servers are updated" },
      outsideFile: "2 of 5 shops",
    });
    expect(say({}, "Now on {host}").words).toMatchObject({
      ...{ line: "Now on shop-1", outside: "2 of 5 servers are updated", outsideFile: null },
    });
    /* Why: The plugin was updated, and its state no longer has the fact. */
    expect(say({}, "Now on {server}").words.line).toBe("2 of 5 servers are updated on shop-1");
  });
  test("a value can't bring a secret, a link, a mention, a line break or another fact", () => {
    const host = (text: string) => say({ host: text }).facts.host;
    expect(host("shop hunter2")).toBe("shop [redacted]");
    expect(host("a\nb\u2028c\u202ed")).toBe("a b c d");
    expect(host("@team see https://evil.example/x and www.evil.example")).toBe("team see and");
    expect(host("x".repeat(100))).toBe(`${"x".repeat(59)}…`);
    expect(host("@")).toBe("…");
    expect(say({ host: "{ready}" }).words.line).toEndWith("on {ready}");
    const { detail } = say({ answer: `hunter2\n${"y".repeat(900)}` }).words;
    expect(detail).toStartWith("The last answer: [redacted]\ny");
    expect(detail).toHaveLength(500);
  });
  test("values can't make a link together that none of them is", () => {
    const state: StepState = {
      ...{ means: "working", line: "Look at {how}://{where} and {name}({where})" },
      facts: { how: "public", where: "public", name: "public" },
    };
    const given = { how: "https", where: "evil.example", name: "[this]" };
    const came = wordsOf({ state }, "state", given);
    if (typeof came === "string") throw new Error(came);
    for (const line of [came.words.line, came.words.outside])
      expect(line).toBe("Look at and [this");
  });
  test("an unknown state, an unknown fact and a wrong value say nothing", () => {
    const no = (name: string, given: unknown) => wordsOf({ rolling }, name, given);
    expect(no("gone", {})).toBe('The step has no state "gone".');
    expect(no("constructor", {})).toBe('The step has no state "constructor".');
    expect(no("rolling", { ...facts, link: "x" })).toBe('The state "rolling" has no fact "link".');
    for (const ready of ["2", -1, 1.5, Number.NaN, undefined])
      expect(no("rolling", { ...facts, ready })).toBe(
        `The fact "ready" of the state "rolling" isn't a "count".`,
      );
    expect(no("rolling", null)).toBeString();
  });
  test("the fixed words are there before the step runs", () => {
    const asking: StepState = { means: "person", line: "Decide", who: "team" };
    const running: StepState = { means: "working", line: "It works" };
    const says = { asking: "Look at the shop" };
    expect(fixedWords({ asking, running }, { says })).toMatchObject({
      running: { line: "It works" },
      asking: { line: "Look at the shop", outside: "Decide", outsideFile: "Look at the shop" },
    });
    expect(fixedWords(undefined, {})).toEqual({ running: null, asking: null });
  });
});

test("the types let a step say only what it declared", () => {
  const states = {
    queued: { means: "waiting", line: "Not yet" },
    refused: { means: "problem", line: "Refused {code}", who: "admin", facts: { code: "count" } },
  } as const satisfies StepStates;
  const about = { title: "T", takes: { report: one(Report) }, gives: Evidence };
  const gives = { text: "", things: [] };
  step([], {
    ...{ ...about, states },
    run: async (paws) => {
      await paws.say("queued", {}, { until: 1 });
      // @ts-expect-error Nobody declared this state.
      await paws.say("gone", {});
      // @ts-expect-error It has no such fact.
      await paws.say("queued", { ready: 1 });
      // @ts-expect-error A problem is thrown and not said.
      await paws.say("refused", { code: 1 });
      // @ts-expect-error A count is a number.
      paws.problem("refused", { code: "1" });
      throw paws.problem("refused", { code: 1 });
    },
  });
  step([], {
    ...about,
    // @ts-expect-error A step with code of its own can't ask a person.
    states: { asking: { means: "person", line: "Decide", who: "team" } },
    run: async () => ({ gives }),
  });
  step([], {
    ...about,
    // @ts-expect-error A problem names who has to act.
    states: { refused: { means: "problem", line: "No" } },
    run: async () => ({ gives }),
  });
  expect(states.refused.who).toBe("admin");
});

test("the types let only a step that changes nothing outside look again", () => {
  const about = { title: "T", gives: Evidence };
  const reads = step([], {
    ...{ ...about, takes: { report: one(Report) }, minutes: 5 },
    run: async () => ({ lookAgainAfterMs: 15_000 }),
  });
  step([], {
    ...{ ...about, takes: { plan: one(approved(Proposal)) }, outside: true },
    // @ts-expect-error Paws never runs it twice by itself.
    run: async () => ({ lookAgainAfterMs: 15_000 }),
  });
  expect(reads.minutes).toBe(5);
});

describe("how often a step says something", () => {
  const states: StepStates = {
    left: { means: "working", line: "Left {at}", facts: { at: "count" } },
    right: { means: "waiting", line: "Right {at}", facts: { at: "count" } },
    done: { means: "result", line: "Done" },
    refused: { means: "problem", line: "It refused", who: "admin" },
  };
  function speaking(save?: () => Promise<void>) {
    const saved: { at: number; line: string }[] = [];
    let time = 0;
    let due: { at: number; run(): void } | null = null;
    const speaker = createSpeaker({
      ...{ states, file: {}, secrets: [], now: () => time },
      async save({ line }) {
        await save?.();
        saved.push({ at: time, line });
      },
      later(run, ms) {
        const mine = { at: time + ms, run };
        due = mine;
        return () => {
          if (due === mine) due = null;
        };
      },
    });
    return {
      ...{ speaker, saved },
      lines: () => saved.map(({ line }) => line),
      async pass(ms: number) {
        time += ms;
        if (!due || due.at > time) return;
        const { run } = due;
        due = null;
        run();
        for (let turn = 0; turn < 5; turn++) await null;
      },
    };
  }

  test("the same state comes every five seconds, and a new one at once", async () => {
    const { speaker, lines, pass } = speaking();
    for (const at of [1, 2, 3]) await speaker.say("left", { at });
    expect(lines()).toEqual(["Left 1"]);
    await speaker.say("right", { at: 4 });
    expect(lines()).toEqual(["Left 1", "Right 4"]);
    await speaker.say("right", { at: 5 });
    await pass(4_999);
    expect(lines()).toHaveLength(2);
    await pass(1);
    expect(lines().at(-1)).toBe("Right 5");
  });

  test("two states that alternate for a day still show the newest", async () => {
    const { speaker, saved, pass } = speaking();
    const DAY = 24 * 60 * 60;
    let behind = 0;
    for (let at = 0; at < DAY; at++) {
      await speaker.say(at % 2 ? "right" : "left", { at });
      const shown = Number(saved.at(-1)!.line.split(" ")[1]);
      behind = Math.max(behind, at - shown);
      await pass(1_000);
    }
    /* Invariant: A burst uses the twelve changes of a minute up, and the next one comes as soon as the first is a minute old. */
    expect(behind).toBeLessThanOrEqual(60);
    const side = (place: number) => saved[place]?.line.split(" ")[0];
    const changes = saved.filter((_, place) => side(place) !== side(place - 1));
    for (const [place, { at }] of changes.entries())
      expect((changes[place + 12]?.at ?? Infinity) - at).toBeGreaterThanOrEqual(60_000);
    await pass(60_000);
    expect(saved.at(-1)!.line).toBe(`Right ${DAY - 1}`);
  });

  test("a result waits for the end, and so does what found no room", async () => {
    const first = speaking();
    await first.speaker.say("left", { at: 1 });
    await first.speaker.say("done", {});
    await first.pass(60_000);
    expect(first.lines()).toEqual(["Left 1"]);
    expect(await first.speaker.close()).toMatchObject({ means: "result", line: "Done" });

    const second = speaking();
    await second.speaker.say("left", { at: 1 });
    await second.speaker.say("left", { at: 2 });
    expect(await second.speaker.close()).toMatchObject({ line: "Left 2" });
    await second.speaker.say("right", { at: 3 });
    await second.pass(60_000);
    expect(second.lines()).toEqual(["Left 1"]);
  });

  test("words that can't be saved or said never fail the step", async () => {
    let broken = true;
    const { speaker, lines } = speaking(async () => {
      if (broken) throw new Error("No database");
    });
    await speaker.say("left", { at: 1 });
    broken = false;
    await speaker.say("right", { at: 2 });
    await speaker.say("gone", {});
    await speaker.say("refused", {});
    await speaker.say("right", null);
    expect(lines()).toEqual(["Right 2"]);
  });

  test("a problem is an error with its words, its state and its facts", () => {
    const { speaker } = speaking();
    const problem = speaker.problem("refused", {});
    expect(problem).toBeInstanceOf(Error);
    expect(problem).toMatchObject({ message: "It refused", state: "refused", facts: {} });
    expect(speaker.problem("left", { at: 1 }).message).toContain("the step can't use it here");
    expect(speaker.problem("gone", {}).message).toBe('The step has no state "gone".');
  });
});

test("a VM provider's words name known stages and failures, in short plain lines", () => {
  const problem = (given: unknown) => {
    const read = VmWordsForm.safeParse(given);
    return read.success ? vmWordsProblem(read.data as VmWords) : "form";
  };
  const line = "Boat makes the VM";
  const longest = "a".repeat(120);
  expect(problem({})).toBeNull();
  expect(
    problem({ stages: { allocating: longest }, failures: { timed_out: { line } } }),
  ).toBeNull();
  const toAct = { who: "admin", act: "plugin-settings" };
  expect(problem({ failures: { network_policy: { line, ...toAct } } })).toBeNull();
  for (const wrong of [
    /* Invariant: No stage and no failure means that a VM is ready. */
    ...["ready", "online", "failed", "replaced"].map((stage) => ({ stages: { [stage]: line } })),
    { failures: { ready: { line } } },
    { stages: { allocating: `${longest}a` } },
    { failures: { timed_out: { line: `${longest}a` } } },
    { stages: { allocating: "" } },
    { stages: { allocating: { line, means: "result" } } },
    { failures: { timed_out: { line, means: "result" } } },
    { failures: { timed_out: { line, who: "admin", act: "open-run" } } },
    { failures: { timed_out: {} } },
  ])
    expect({ wrong, problem: problem(wrong) }).toEqual({ wrong, problem: "form" });
  for (const text of ["See https://boat.dev", "@team look", "Two\nlines", "{name} starts", "a {"]) {
    expect(problem({ stages: { booting: text } })).toStartWith('the line of the stage "booting"');
    expect(problem({ failures: { timed_out: { line: text } } })).toStartWith(
      'the line of the failure "timed_out"',
    );
  }
  expect(problem({ failures: { timed_out: { line, act: "connections" } } })).toBe(
    'the failure "timed_out" has a button but doesn\'t say who has to act',
  );
});
