import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import {
  approved,
  contract,
  extension,
  many,
  Proposal,
  step,
  trigger,
  type Extension,
} from "../src/plugins/api";
import { deskWorld } from "./workflow-desk";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

test("a step that changes something outside never runs without a person's yes, also after its plugin changed", async () => {
  const sent: unknown[] = [];
  const all = step([], {
    ...{ title: "Send all", takes: { texts: many(approved(Proposal)) } },
    gives: contract("done@1", z.strictObject({})),
    run: async (_, { takes }) => {
      sent.push(takes);
      return { gives: {} };
    },
  });
  const desk = extension({
    definition: {
      ...{ kind: "extension", name: "desk", apiVersion: 1, implementationVersion: "1.0.0" },
      needs: ["workflows"],
    },
    workflows: {
      triggers: { ticket: trigger({ title: "A ticket", gives: Proposal }) },
      steps: { all },
    },
  }) as unknown as Extension;
  const f = await deskWorld(
    desk,
    "title: Mail\ntrigger: [{ use: desk/ticket }]\nsteps: { all: { use: desk/all } }\n",
  );
  cleanups.push(f.close);
  const plan = { title: "T", problem: "P", evidence: "", scope: "", accept: "A" };
  await f.start("a", { ...plan, repository: "acme/web" });
  expect(await f.executions()).toHaveLength(1);
  /* Why: The plugin can change while a run waits, and nobody reads the file again for that run. */
  Object.assign(all, { outside: true });
  await f.work();
  expect(sent).toEqual([]);
  expect(await f.executions()).toMatchObject([
    { state: "failed", reason: "Nobody approved what this step takes." },
  ]);
});
