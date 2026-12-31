import { describe, expect, test } from "bun:test";
import { parse as yaml } from "yaml";
import { z } from "zod";
import { issueProblems, pickFlow, SHIPPED, type Flow } from "../src/issue-flows";
import { approved, contract, Merged, one, step, Work } from "../src/plugins";
import { Definition, outOfBlock, problems, type Kit } from "../src/workflows/definition";
import { ownParts } from "../src/workflows/own-steps";
import { flowFile, REPOSITORY } from "./issue-flow-world";

const never = async () => Promise.reject(new Error("Nothing runs here."));
const own = ownParts({ save: never, start: never });
const Done = contract("done@1", z.strictObject({}));
const tell = step([], {
  ...{ title: "Tell somebody", outside: true, gives: Done, run: async () => ({ gives: {} }) },
  takes: { plan: one(approved(Work)), merged: one(Merged) },
});
const kit = {
  triggers: new Map(Object.entries(own.triggers).map(([id, part]) => [`paws/${id}`, part])),
  steps: new Map([
    ...Object.entries(own.steps).map(([id, part]) => [`paws/${id}`, part] as const),
    ["mail/tell", tell] as const,
  ]),
} as unknown as Kit;

const parse = (text: string) => Definition.parse(yaml(text));
const NORMAL = flowFile("default").replace(/ #.*/g, "");
const ASK = flowFile("ask-first");
const from = (team: string) =>
  NORMAL.replace("use: paws/issue", `use: paws/issue\n    with: { from: ${team} }`);
const saysOf = (text: string) => problems(kit, parse(text));

describe("what a file for issues may say", () => {
  test("both files are right", () => {
    for (const [id, text] of [
      ["default", NORMAL],
      ["ask-first", ASK],
    ] as const) {
      const flow = parse(text);
      expect([...problems(kit, flow), ...outOfBlock(flow), ...issueProblems(id, flow)]).toEqual([]);
    }
  });

  test("it can't get around Closeout, and it can't choose an agent", () => {
    expect(saysOf(NORMAL.replace("{ passed: closeout }", "{ passed: implement }"))).toEqual([
      "pr: passed needs passed change@1, but implement gives change@1.",
    ]);
    expect(saysOf(NORMAL.replace("{ pull: pr }", "{ pull: closeout }"))).toEqual([
      "merge: pull needs passed pull@1, but closeout gives passed change@1.",
    ]);
    const model = NORMAL.replace("{ plan: trigger }", "{ plan: trigger }\n    with: { model: x }");
    expect(saysOf(model).join()).toContain("model");
  });

  test("handing over an issue allows the start of the work, and nothing outside", () => {
    const told = (plan: string) =>
      `  tell: { use: mail/tell, takes: { plan: ${plan}, merged: merge } }\n`;
    expect(saysOf(NORMAL + told("trigger"))).toEqual([
      "tell: plan needs a person's yes. Handing over an issue only starts the work.",
    ]);
    expect(saysOf(ASK + told("go").replace("takes", "when: go.go, takes"))).toEqual([]);
  });

  test("the four steps stand all once and in order, with nothing between", () => {
    const all =
      "For now a flow needs each of these once: paws/implement, paws/closeout, paws/pull-request, paws/merge.";
    expect(outOfBlock(parse(NORMAL.slice(0, NORMAL.indexOf("  merge:"))))).toEqual([all]);
    expect(
      outOfBlock(parse(`${NORMAL}  again: { use: paws/merge, takes: { pull: pr } }\n`)),
    ).toEqual([all]);
    const between =
      "  ask: { use: paws/decision, takes: { show: closeout }, with: { choices: { a: A } } }";
    expect(outOfBlock(parse(`${NORMAL}${between}\n`))).toEqual([
      "ask: for now it can only follow the merge, not closeout.",
    ]);
    expect(outOfBlock(parse(`${NORMAL}${between.replace("closeout", "merge")}\n`))).toEqual([]);
  });

  test("only default.yaml may take issues without a label", () => {
    const says = (id: string, text: string) => issueProblems(id, parse(text));
    expect(says("payments/default", from("payments"))).toEqual([]);
    expect(says("normal", NORMAL)[0]).toContain("needs a label");
    expect(says("payments/normal", NORMAL)[0]).toContain("needs a label");
    expect(says("default", ASK)[0]).toContain("can't name a label");
    expect(says("default", from("payments"))[0]).toContain("for every team");
    const ticket = NORMAL.replace("paws/issue", "pylon/ticket");
    expect(says("default", ticket)[0]).toContain("paws/issue");
    expect(says("tickets", ticket)[0]).toContain("folder of a team");
    expect(says("support/tickets", ticket)).toEqual([]);
    const typo = ASK.replace("label: ask first", "labl: ask first");
    expect(says("ask-first", typo)[0]).toContain("needs a label");
    expect(saysOf(typo).join()).toContain("labl");
  });
});

describe("which flow fits an issue", () => {
  const flow = (id: string, text: string): Flow => {
    const team = id.includes("/") ? id.split("/")[0]! : null;
    return { id, team, repositories: team ? [REPOSITORY] : null, definition: parse(text) };
  };
  const all = [flow("default", NORMAL), flow("ask-first", ASK)];
  const at = (labels: string[], more = {}) => ({ repository: REPOSITORY, labels, ...more });

  test("its label's flow, then default.yaml, then the one that is part of Paws", () => {
    expect(pickFlow(all, at([]))).toEqual({ kind: "flow", id: "default", why: "default" });
    expect(pickFlow(all, at(["ask frist"]))).toMatchObject({ id: "default" });
    expect(pickFlow(all, at(["Ask First "]))).toMatchObject({ id: "ask-first", why: "label" });
    expect(pickFlow([], at(["ask first"]))).toEqual({ kind: "flow", id: SHIPPED, why: "shipped" });
    expect(pickFlow([all[1]!], at([]))).toMatchObject({ id: SHIPPED });
  });

  test("a team's own file wins for the repositories of the team, and only there", () => {
    const more = [...all, flow("payments/default", NORMAL), flow("payments/ask-first", ASK)];
    expect(pickFlow(more, at([]))).toMatchObject({ id: "payments/default", why: "team default" });
    expect(pickFlow(more, at(["ask first"]))).toMatchObject({ id: "payments/ask-first" });
    const other = { ...at([]), repository: "acme/other" };
    expect(pickFlow(more, other)).toMatchObject({ id: "default" });
    expect(pickFlow(more, { ...other, repository: null })).toMatchObject({ id: "default" });
    expect(pickFlow(more.slice(0, 3), at(["ask first"]))).toMatchObject({ id: "ask-first" });
  });

  test("two teams tell their issues apart by the tracker, and a clash starts nothing", () => {
    const two = [
      all[0]!,
      flow("shop/default", from("shop")),
      flow("support/default", from("support")),
    ];
    expect(pickFlow(two, at([], { team: "Support" }))).toMatchObject({ id: "support/default" });
    expect(pickFlow(two, at([], { project: "shop" }))).toMatchObject({ id: "shop/default" });
    expect(pickFlow(two, at([], { team: "Billing" }))).toMatchObject({ id: "default" });
    expect(pickFlow([flow("a/default", NORMAL), flow("b/default", NORMAL)], at([]))).toEqual({
      kind: "refused",
      reason:
        'Two teams have a default.yaml for this issue: a/default, b/default. Each needs "from" with its team in the tracker.',
    });
    const hotfix = flow("hotfix", ASK.replace("ask first", "hotfix"));
    expect(pickFlow([...all, hotfix], at(["hotfix", "ask first"]))).toMatchObject({
      ...{ kind: "refused", reason: expect.stringContaining("ask-first, hotfix") },
    });
  });
});
