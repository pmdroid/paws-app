import { describe, expect, test } from "bun:test";
import createPylon from "../packages/plugin-pylon/src";
import createWorkflowsPlugin from "../packages/plugin-workflows/src";
import { findFile, takeFiles } from "../src/configuration";
import type { InstalledExtension } from "../src/plugin-packages";
import {
  approved,
  Changed,
  Evidence,
  many,
  Merged,
  Message,
  one,
  Report,
  step,
} from "../src/plugins/api";
import { Definition, problems, type Kit } from "../src/workflows/definition";
import { readDefinition } from "../src/workflows/files";
import { offeredKit } from "../src/workflows/kit";
import { settle, stateOf, type Now } from "../src/workflows/next";
import { example } from "./workflow-files-world";
import { deploysPlugin, examplePlugin, examplePlugins } from "./workflow-plugins";

const never = async (): Promise<never> => {
  throw new Error("Nobody runs it here");
};
const change = { takes: { change: one(Changed) }, gives: Merged, run: never };
const report = { takes: { report: one(Report) }, run: never };
const odd = examplePlugin("odd", {
  steps: {
    shout: step([], {
      ...{ title: "Tell", takes: { it: one(Message) }, gives: Message, outside: true, run: never },
    }),
    send: step([], {
      ...{ title: "Send", takes: { texts: many(approved(Message)) }, gives: Message },
      ...{ outside: true, run: never },
    }),
    failed: step([], { ...report, title: "Odd", gives: Evidence, choices: () => ["failed"] }),
    change: step([], { ...report, title: "Change", gives: Changed }),
    merge: step([], { ...change, title: "Merge" }),
    tell: step([], {
      ...{ title: "Tell", takes: { merged: one(Merged) }, gives: Message, outside: true },
      run: never,
    }),
  },
});
const deploys = deploysPlugin(never);
const installed = [createWorkflowsPlugin(), createPylon(), ...examplePlugins(), odd, deploys].map(
  (extension) =>
    ({ package: "p", label: "p", build: "1", extension }) as never as InstalledExtension,
);
const kit: Kit = await offeredKit(
  { list: () => installed, ready: async () => ({ values: {}, saved: {}, revision: 1 }) },
  "w",
  {} as never,
);

const base = example("support/storefront");
const checkout = example("support/checkout");
const incident = example("operations/incident");
const wrong = (from: string, to: string, text = base, id = "support/storefront") => {
  expect(text).toContain(from);
  try {
    readDefinition(kit, text.replace(from, to), id);
    return "right";
  } catch (error) {
    return (error as Error).message;
  }
};

test("the four example files are right", () => {
  for (const id of [
    "support/storefront",
    "support/checkout",
    "quality/weekly-digest",
    "operations/incident",
  ])
    expect(readDefinition(kit, example(id), id).title).toBeString();
});

describe("a wrong file says what is wrong", () => {
  const cases: [string, string, string, string, string?][] = [
    [
      "the plan instead of the decision",
      ...([
        "when: decide.go\n    takes: { proposal: decide }",
        "takes: { proposal: plan }",
      ] as const),
      "start: proposal needs approved proposal@1, but plan gives proposal@1.",
    ],
    [
      "no way named",
      ...(["    when: decide.go\n", ""] as const),
      'start: it needs "when: decide." with the choice that runs it.',
    ],
    [
      "a second way around the decision",
      ...(["when: decide.go", "when: [decide.go, cause.sure]"] as const),
      'start: it needs "when: decide." with the choice that runs it.',
    ],
    [
      "an unknown choice",
      "when: decide.go",
      "when: decide.launch",
      "start: decide has no choice launch.",
    ],
    [
      "a circle",
      ...(["notes: [known, cause] }", "notes: [known, decide] }"] as const),
      "These steps wait for each other: plan, decide, start, save.",
    ],
    [
      "an unknown step",
      ...(["use: workflows/find-work", "use: workflows/find"] as const),
      "known: No installed plugin has the step workflows/find.",
    ],
    [
      "an unknown trigger",
      ...(["use: pylon/ticket", "use: pylon/tickets"] as const),
      "No installed plugin has the trigger pylon/tickets.",
    ],
    [
      "a wrong setting of the trigger",
      ...(["route: storefront", "rout: storefront"] as const),
      "pylon/ticket: route: Invalid input: expected string, received undefined",
    ],
    [
      "a wrong setting of a step",
      ...(["question: Look", "questions: Look"] as const),
      'cause: with: Unrecognized key: "questions"',
    ],
    [
      "another contract",
      ...(["show: plan, notes: [known]", "show: plan, notes: [plan]"] as const),
      "decide: notes needs evidence@1, but plan gives proposal@1.",
    ],
    ["no such step", "notes: [known] }", "notes: [knwon] }", "decide: there is no step knwon."],
    [
      "no such input",
      ...([
        "takes: { show: plan, notes: [known] }",
        "takes: { show: plan, note: [known] }",
      ] as const),
      "decide: paws/decision has no input note.",
    ],
    [
      "an empty input",
      "takes: { show: plan, notes",
      "takes: { notes",
      "decide: the input show is empty.",
    ],
    [
      "a list where one belongs",
      ...(["takes: { show: plan,", "takes: { show: [plan],"] as const),
      "decide: the input show takes only one, without a list.",
    ],
    ["a taken name", "  known:\n", "  trigger:\n", "trigger: this name is taken."],
    ["a wrong name", "  known:\n", "  Known:\n", "steps.Known: Invalid key in record"],
    [
      "an unknown field",
      "title: Storefront support",
      "title: x\nmodel: big",
      'Unrecognized key: "model"',
    ],
    ["no title", "title: Storefront support", "title: ''", "title: Too small"],
    ["not YAML", "title: Storefront support", "title: [a", "Flow sequence in block collection"],
    [
      "triggers that give different things",
      ...(["trigger:\n", "trigger:\n  - { use: paws/schedule, with: { every: day } }\n"] as const),
      "The triggers give different things: period@1, report@1.",
    ],
    [
      "a machine after a step that may not fail",
      ...(["    optional: true\n\n  # When", "\n  # When"] as const),
      "try: cause has to be optional, or the run stops when it fails.",
      checkout,
    ],
    [
      "a post without a yes",
      ...([
        "    when: check.post\n    takes: { message: check }",
        "    takes: { message: update }",
      ] as const),
      "post: message needs approved message@1, but update gives message@1.",
      incident,
    ],
    [
      "a step that changes something and asks for nothing approved",
      ...([
        "use: incidents/post\n    when: check.post\n    takes: { message: check }",
        "use: odd/shout\n    takes: { it: update }",
      ] as const),
      "post: odd/shout changes something outside of Paws, so it has to take something approved.",
      incident,
    ],
    [
      "a step that changes something and could take something approved",
      ...([
        "use: incidents/post\n    when: check.post\n    takes: { message: check }",
        "use: odd/send",
      ] as const),
      "post: odd/send changes something outside of Paws, so it has to take something approved.",
      incident,
    ],
    [
      "a decision without a button",
      ...(["{ post: Post it, nothing: Don't post }", "{}"] as const),
      "check: choices: Name at least one button. post: check has no choice post.",
      incident,
    ],
    [
      "a choice with the name of a failure",
      ...(["use: workflows/investigate", "use: odd/failed"] as const),
      "try: cause can't have a choice named failed.",
      checkout.replace(
        "    with:\n      question: Look at the errors of the checkout first.\n",
        "",
      ),
    ],
  ];
  for (const [name, from, to, says, text] of cases)
    test(name, () => expect(wrong(from, to, text)).toContain(says));

  test("a wrong time or zone of a schedule", () => {
    const text = example("quality/weekly-digest");
    for (const at of ["25:99", "8:00", "08:00:00", ""])
      expect(wrong('at: "08:00"', `at: "${at}"`, text)).toContain(
        "at: Write a time such as 08:00.",
      );
    for (const zone of ["Mars/Base", "+02:00", '""'])
      expect(wrong("America/Los_Angeles", zone, text)).toContain(
        "zone: Write a time zone such as Europe/Berlin.",
      );
    expect(wrong("every: week", "every: hour", text)).toContain("paws/schedule: every:");
  });

  test("other words for a step", () => {
    const text = (more: object) =>
      problems(
        kit,
        Definition.parse({
          ...{ title: "T", trigger: [{ use: "pylon/ticket", with: { route: "r" } }] },
          steps: { watch: { use: "deploys/watch", takes: { report: "trigger" }, ...more } },
        }),
      );
    expect(text({ title: "Roll out", says: { rolling: "{ready} shops on {host}" } })).toEqual([]);
    expect(text({ title: "Ask @everyone" })).toEqual(["watch: its title has to be plain text."]);
    expect(text({ says: { passed: "It passed" } })).toEqual([
      "watch: deploys/watch has no state passed.",
    ]);
    expect(text({ says: { rolling: "{left} are left" } })).toEqual([
      "watch: what it says for rolling has {left}, which isn't one of its facts.",
    ]);
    expect(text({ says: { rolling: "See https://example.com" } })).toEqual([
      "watch: what it says for rolling can only be plain text, without line breaks, links, @ or secrets.",
    ]);
    for (const says of [{ rolling: { means: "waiting" } }, { rolling: "x".repeat(121) }])
      expect(() => text({ says })).toThrow();
  });

  test("a file for a team lies in the folder of the team", () => {
    expect(wrong("title:", "title:", base, "storefront")).toContain(
      "Put this one into the folder of a team.",
    );
  });

  test("before the merge nothing outside changes, because the commit can still change", () => {
    const text = (from: string) =>
      Definition.parse({
        ...{ title: "T", trigger: [{ use: "pylon/ticket", with: { route: "r" } }] },
        steps: {
          change: { use: "odd/change", takes: { report: "trigger" } },
          merge: { use: "odd/merge", takes: { change: "change" } },
          tell: { use: "odd/tell", takes: { merged: from } },
        },
      });
    const said = problems(kit, text("merge"));
    expect(said).toEqual([
      "tell: odd/tell changes something outside of Paws, so it has to take something approved.",
    ]);
    expect(problems(kit, text("change"))).toContain(
      "tell: the commit can still change here. Put it after the merge.",
    );
  });
});

test("the limits of one file", () => {
  const steps = (count: number) =>
    Array.from({ length: count }, (_, at) => [
      `s${at}`,
      { use: "workflows/find-work", takes: { report: "trigger" } },
    ]);
  const file = (more: object) =>
    Definition.safeParse({
      ...{ title: "T", trigger: [{ use: "pylon/ticket" }], steps: {} },
      ...more,
    });
  const trigger = (count: number) => Array(count).fill({ use: "pylon/ticket" });
  expect(file({ steps: Object.fromEntries(steps(30)) }).success).toBe(true);
  expect(file({ steps: Object.fromEntries(steps(31)) }).error!.issues[0]!.message).toBe(
    "At most 30 steps.",
  );
  expect(file({ trigger: trigger(5) }).success).toBe(true);
  for (const count of [0, 6]) expect(file({ trigger: trigger(count) }).success).toBe(false);
  expect(file({ repositories: Array(51).fill("a/b") }).success).toBe(false);
});

describe("what can start", () => {
  const flow = Definition.parse({
    ...{ title: "T", trigger: [{ use: "a/b" }] },
    steps: {
      a: { use: "x/a", optional: true },
      b: { use: "x/b" },
      join: { use: "x/c", takes: { notes: ["a", "b"] } },
      only: { use: "x/d", takes: { note: "a" } },
      went: { use: "x/e", when: ["b.yes", "a.failed"] },
      after: { use: "x/f", takes: { note: "went" } },
    },
  });
  const open = Object.fromEntries(
    Object.keys(flow.steps).map((id) => [id, { state: "open" }]),
  ) as Now;
  const states = (now: Now) =>
    Object.fromEntries(Object.entries(now).map(([id, row]) => [id, row.state]));

  test("steps without needs start at once, and the others wait for all that they need", () => {
    const now = settle(flow, open);
    expect(states(now)).toMatchObject({ a: "ready", b: "ready", join: "open", only: "open" });
    expect(states(settle(flow, { ...now, a: { state: "done" } }))).toMatchObject({
      join: "open",
      only: "ready",
    });
    expect(open.a).toEqual({ state: "open" });
  });

  test("an optional failure goes on, and only what needs exactly it is skipped", () => {
    const now = settle(flow, {
      ...open,
      a: { state: "failed" },
      b: { state: "done", choice: "no" },
    });
    expect(states(now)).toMatchObject({ join: "ready", only: "skipped", went: "ready" });
    expect(stateOf(flow, now)).toBe("running");
  });

  test("a way that nobody took skips the step and what rests on it", () => {
    const now = settle(flow, { ...open, a: { state: "done" }, b: { state: "done", choice: "no" } });
    expect(states(now)).toMatchObject({ went: "skipped", after: "skipped", only: "ready" });
  });

  test("a failure that isn't optional holds up everything after it", () => {
    const now = settle(flow, { ...open, a: { state: "done" }, b: { state: "failed" } });
    expect(states(now)).toMatchObject({ join: "open", went: "open" });
    expect(stateOf(flow, { ...now, only: { state: "done" } })).toBe("stopped");
    expect(stateOf(flow, { ...now, b: { state: "unclear" }, only: { state: "done" } })).toBe(
      "stopped",
    );
  });
});

describe("files of a team", () => {
  const file = (path: string, text = base, object = "1") => ({
    path: `.paws/workflows/${path}`,
    object,
    text,
  });
  const check = (text: string, id: string) => readDefinition(kit, text, id);
  const take = (files: ReturnType<typeof file>[], before: Parameters<typeof takeFiles>[1] = []) =>
    takeFiles("workflows", before, files, check);

  test("only yaml files in the folder of one team count", () => {
    const ids = take(
      [
        ...["support/storefront.yaml", "support/deep/er.yaml", "Support/x.yaml", "support/x.yml"],
        ...["support/README.md", "../checks/x.yaml"],
      ].map((path) => file(path)),
    ).map(({ id }) => id);
    expect(ids).toEqual(["support/storefront"]);
  });

  test("a broken file keeps its last right version and shows the problem", () => {
    const first = take([file("support/a.yaml")]);
    const [now] = take([file("support/a.yaml", "title: [", "2")], first);
    expect(now).toMatchObject({
      good: { version: "1" },
      problem: expect.stringContaining("Flow sequence"),
    });
    const [merged] = take([file("support/a.yaml", `<<<<<<< a\n${base}`, "3")], first);
    expect(merged).toMatchObject({
      good: { version: "1" },
      problem: "It still holds the marks of a merge conflict.",
    });
    expect(take([], first)).toEqual([]);
  });

  test("a team has to exist and may use the repositories", () => {
    const taken = take([file("support/a.yaml"), file("support/b.yaml", "title: 1")]);
    const find = (id: string, repositories?: string[]) =>
      findFile(
        "workflows",
        taken,
        repositories ? { support: { people: [], repositories } } : {},
        id,
      );
    expect(find("support/a", ["acme/commerce"])).toMatchObject({
      kind: "file",
      file: { version: "1" },
    });
    expect(find("support/a", ["acme/other"])).toMatchObject({
      reason: "The team support may not use acme/commerce. An admin can allow it.",
    });
    expect(find("support/a")).toMatchObject({
      reason: "Paws has no team support. An admin can add it.",
    });
    expect(find("support/b", [])).toMatchObject({
      reason: expect.stringContaining("The file of support/b has never been right."),
    });
    expect(find("support/c", [])).toMatchObject({
      reason: "There is no workflow support/c. Its file would be .paws/workflows/support/c.yaml.",
    });
  });
});
