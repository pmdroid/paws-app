import { attachTestWork, testIssue } from "./start-work";
import { tickWithRestartsPg } from "./e2e-harness";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { worktreePath } from "../src/acp";
import { REVIEW_COMMAND_RULE } from "../src/closeout-spec";
import { JobLoop, OutboxDispatcher, getWorkItem, listWorkItems, openPawsStore } from "../src/db";
import { systemClock, defaultBriefTemplate } from "../src/core";
import { useMemorySettings, writeBriefTemplates } from "../src/config";
import { readConfigText } from "./saved-settings";
import { itemPathId } from "../src/loop";
import { workspaceAdmission } from "./fake-workspace";
import { copyMigratedPglite } from "./pglite";

const agent = new URL("./fixtures/brief-agent.ts", import.meta.url).pathname;
const childDescription =
  "Keep this entire description.\n\n## Acceptance criteria\nRequired output: `BODY_ONLY_37_雪`\n- Preserve unicode and trailing context.\n\nEnd of child description.";
const projectOverview =
  "Epic context: export must preserve user data.\n\n## Acceptance criteria\nKeep every row.";
const policy = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: brief-review
    kind: review
    gate: beforePR
    skill: .agents/skills/review/SKILL.md
    independence:
      differentSession: true
      differentModel: true
    failOn: P1
`;

test.each([
  {
    name: "workspace",
    workspace: "Workspace marker",
    override: null,
    expected: "Workspace marker",
  },
  {
    name: "workspace, ignoring an old repository table,",
    workspace: "Workspace marker",
    override: "Repository marker",
    expected: "Workspace marker",
  },
])(
  "queued turns use the current $name template",
  async ({ workspace, override, expected }) => {
    const root = mkdtempSync(join(tmpdir(), "paws-brief-"));
    const seed = join(root, "seed");
    const bare = join(root, "origin.git");
    const pawsRoot = join(root, "paws");
    const evidence = join(root, "prompts.jsonl");
    const git = (...args: string[]) =>
      execFileSync("git", args, { stdio: "pipe" }).toString().trim();
    mkdirSync(pawsRoot);
    git("init", "--bare", "-b", "main", bare);
    git("clone", bare, seed);
    git("-C", seed, "config", "user.name", "Paws Test");
    git("-C", seed, "config", "user.email", "paws@example.com");
    git("-C", seed, "config", "commit.gpgsign", "false");
    mkdirSync(join(seed, ".agents", "skills", "review"), { recursive: true });
    writeFileSync(join(seed, ".agents", "closeout.yaml"), policy);
    writeFileSync(
      join(seed, ".agents", "skills", "review", "SKILL.md"),
      "Review the change against the supplied task brief.",
    );
    git("-C", seed, "add", ".");
    git("-C", seed, "commit", "-m", "Seed policy");
    git("-C", seed, "push", "origin", "main");
    const issues = [testIssue("ENG-2", { title: "Export child", description: childDescription })];
    const sourceProjectOverview = async () => projectOverview;
    const pgliteDir = join(root, "pglite");
    await copyMigratedPglite(pgliteDir);
    let open = await openPawsStore({ url: null, pgliteDir });
    let db = open.store;
    const launch = (input: { purpose: string; role: string }) => ({
      command: process.execPath,
      args: [agent, input.purpose, evidence, input.role],
      env: process.env,
    });
    const repository = { owner: "acme", repo: "widgets", remoteUrl: bare };
    let jobs = new JobLoop(db, systemClock);
    let outbox = new OutboxDispatcher(db, systemClock);
    let orchestrator = attachTestWork({
      store: db,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      issues,
      sourceProjectOverview,
      repositories: [repository],
      pawsRoot,
      home: process.env.HOME,
      launch,
    });
    try {
      await orchestrator.startIssue();
      const itemId = (await listWorkItems(db))[0]?.id;
      expect(itemId).toBeDefined();
      await open.close();
      open = await openPawsStore({ url: null, pgliteDir });
      db = open.store;
      jobs = new JobLoop(db, systemClock);
      outbox = new OutboxDispatcher(db, systemClock);
      orchestrator = attachTestWork({
        store: db,
        admission: workspaceAdmission(db),
        jobs,
        outbox,
        issues,
        sourceProjectOverview,
        repositories: [repository],
        pawsRoot,
        home: process.env.HOME,
        launch,
      });
      const configPath = pawsRoot;
      useMemorySettings(configPath);
      await writeBriefTemplates(configPath, {
        template: `${workspace}\n\n${defaultBriefTemplate()}`,
      });
      if (override)
        useMemorySettings(
          configPath,
          `${readConfigText(configPath)}\n[brief.projects."acme/widgets"]\ntemplate = ${JSON.stringify(override)}\n`,
        );
      await tickWithRestartsPg(jobs, orchestrator, db);
      const item = await getWorkItem(db, itemId!);
      const prompts = readFileSync(evidence, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { purpose: string; prompt: string });
      if (process.env.PAWS_BRIEF_EVIDENCE)
        appendFileSync(
          process.env.PAWS_BRIEF_EVIDENCE,
          `${JSON.stringify({ source: "tracker", state: item?.state, prompts })}\n`,
        );
      for (const { prompt } of prompts.filter((entry) => entry.purpose !== "review")) {
        expect(prompt).toContain(expected);
        if (override) expect(prompt).not.toContain(override);
        expect(prompt).toContain(childDescription);
        expect(prompt).toContain(projectOverview);
        expect(prompt).toContain("ENG-2");
        expect(prompt).toContain("Export child");
      }
      for (const { prompt } of prompts.filter((entry) => entry.purpose === "review")) {
        expect(prompt).toMatch(
          /^Review [a-f0-9]{40}\.\.[a-f0-9]{40} with the agent's review command\.\n\n# Issue brief\n/,
        );
        for (const required of [
          expected,
          childDescription,
          projectOverview,
          "ENG-2",
          "Export child",
          REVIEW_COMMAND_RULE,
        ])
          expect(prompt).toContain(required);
        for (const absent of [
          "Reply with a JSON array of findings",
          "Review the change against the supplied task brief.",
        ])
          expect(prompt).not.toContain(absent);
      }
      expect(item?.state, JSON.stringify(prompts)).toBe("merge_queue");
      expect(prompts.map((entry) => entry.purpose)).toEqual([
        "implement",
        "review",
        "fix",
        "review",
      ]);
      const pathId = itemPathId(item!);
      expect(readFileSync(join(worktreePath(pawsRoot, pathId), "result.txt"), "utf8")).toBe(
        "BODY_ONLY_37_雪-fixed",
      );
    } finally {
      await open.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);
