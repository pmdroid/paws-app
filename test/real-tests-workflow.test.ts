import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

type Step = { name?: string; run?: string; env?: object; with?: object };
type Job = { if: string; environment: { name: string }; steps: Step[] };
type Workflow = {
  on: { schedule: { cron: string }[] };
  "run-name": string;
  concurrency: object;
  jobs: Record<string, Job>;
};
const workflow = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/real-tests.yml", import.meta.url), "utf8"),
) as Workflow;
const secretsIn = (value: unknown) => [
  ...new Set(JSON.stringify(value).match(/(?<=secrets\.)\w+/g)),
];

test("Security: only main's own starts reach the keys, and only in the steps that need them", () => {
  expect(Object.keys(workflow.on).toSorted()).toEqual(["schedule", "workflow_dispatch"]);
  const { jobs, ...shared } = workflow;
  expect(secretsIn(shared)).toEqual([]);
  const readers = Object.values(jobs).flatMap(({ steps, ...job }) => {
    expect(job.environment.name).toBe("real-tests");
    expect(secretsIn(job)).toEqual([]);
    return steps
      .filter((step) => secretsIn(step).length > 0)
      .map((step) => [step.run?.split("main.ts ")[1] ?? step.name, secretsIn(step)]);
  });
  const boat = ["PAWS_REAL_BOAT_KEY", "PAWS_REAL_BOAT_ACCOUNT"];
  expect(readers).toEqual([
    ["clean-up --on boat", boat],
    ["Join the test network", ["PAWS_REAL_TAILSCALE_JOIN_SECRET"]],
    ["vm --on boat", [...boat, "PAWS_REAL_TAILSCALE_SECRET"]],
    ["issue --on boat", [...boat, "PAWS_REAL_TAILSCALE_SECRET"]],
  ]);
});

test("the second start of a night only cleans up, and two starts never overlap", () => {
  const cleaning = workflow.on.schedule[1]!.cron;
  expect(workflow.jobs.runs!.if).toBe(`github.event.schedule != '${cleaning}'`);
  expect(workflow["run-name"]).toContain(`github.event.schedule == '${cleaning}'`);
  expect(workflow.concurrency).toEqual({ group: "real-tests", "cancel-in-progress": false });
});
