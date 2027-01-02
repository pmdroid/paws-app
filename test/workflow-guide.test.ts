import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import issueMatch from "../packages/plugin-issue-match/src/index";
import pylon from "../packages/plugin-pylon/src/index";
import workflows from "../packages/plugin-workflows/src/index";
import type { Kit } from "../src/workflows/definition";
import { readDefinition } from "../src/workflows/files";
import { ownParts } from "../src/workflows/own-steps";

const guide = readFileSync(path.join(import.meta.dir, "../docs/workflows.md"), "utf8");
const never = async () => Promise.reject(new Error("Nothing runs here."));

function kit(): Kit {
  const own = ownParts({ save: never, start: never });
  const all = [pylon(), workflows(), issueMatch()].map((one) => ({
    name: one.definition.name,
    ...{ triggers: one.workflows?.triggers ?? {}, steps: one.workflows?.steps ?? {} },
  }));
  const named = <T>(parts: (one: (typeof all)[number]) => Readonly<Record<string, T>>) =>
    all.flatMap((one) =>
      Object.entries(parts(one)).map(([name, part]) => [`${one.name}/${name}`, part] as const),
    );
  const paws = <T>(parts: Readonly<Record<string, T>>) =>
    Object.entries(parts).map(([name, part]) => [`paws/${name}`, part] as const);
  return {
    triggers: new Map([...paws(own.triggers), ...named(({ triggers }) => triggers)]),
    steps: new Map([...paws(own.steps), ...named(({ steps }) => steps)]),
  };
}

test("the example in the guide is a file that Paws takes", () => {
  /* Why: The guide also shows a step alone, and that is no file. */
  const files = [...guide.matchAll(/```yaml\n(title:[\s\S]*?)```/g)].map(([, text]) => text!);
  expect(files).toHaveLength(1);
  expect(readDefinition(kit(), files[0]!, "support/tickets").title).toBe("Support tickets");
});

test("the guide names every trigger and step that Paws and our plugin bring", () => {
  const { triggers, steps } = kit();
  for (const name of [...triggers.keys(), ...steps.keys()]) expect(guide).toContain(`\`${name}\``);
});
