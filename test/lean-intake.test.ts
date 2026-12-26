import { attachWithScriptedIntake as attachOrchestrator } from "./scripted-intake";
import { writeAgentSettings } from "./fixture-agent-defaults";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AgentProfile } from "../src/config";
import { systemClock } from "../src/core";
import {
  syncSteps,
  JobLoop,
  OutboxDispatcher,
  getLinearSession,
  getTaskMode,
  getWorkItem,
} from "../src/db";
import type { GitHubBinding } from "../packages/plugin-github/src/github";
import {
  acknowledgeNewSession,
  createFakeTracker,
  type AcceptedLinearEvent,
  type TrackerAdapter,
} from "../src/linear";
import type { EpicSnapshot } from "../src/core";
import { setJournalSink } from "../src/journal";
import { type AgentLaunch } from "../src/loop";
import { tempHome } from "./helpers";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";

const created: AcceptedLinearEvent = {
  dedupeKey: "session:session:created",
  deliveryId: null,
  source: "webhook",
  action: "created",
  sessionId: "session",
  issueId: "solo",
  activityId: null,
  actorId: "human",
  body: null,
  signal: null,
  updatedAtMs: Date.now(),
  payload: JSON.stringify({
    agentSession: { creatorId: "human" },
    promptContext: "Explain how this works without changing any files.",
  }),
};

type PullList = () => { status: number; body: unknown };

function githubListing(pulls: PullList): GitHubBinding {
  return {
    appId: "1",
    installationId: "2",
    privateKeyPem: "unused",
    tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
    client: { request: async () => pulls() },
  };
}

async function setup(
  epic: EpicSnapshot,
  pulls?: PullList,
  implementer?: AgentProfile,
  noRunner = false,
) {
  const { db, close } = await tempStore();
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  if (implementer)
    await writeAgentSettings(root, {
      defaults: { implementer, reviewer: { agent: "codex", model: null } },
    });
  const launches: string[] = [];
  const profiles: Array<AgentLaunch extends (input: infer I) => unknown ? I : never> = [];
  const calls: string[] = [];
  const launch: AgentLaunch = (input) => {
    profiles.push(input);
    launches.push(`${input.purpose}@${calls.length}`);
    const script = join(home, `${launches.length}.script.json`);
    const text = input.purpose === "classify" ? JSON.stringify({ mode: "answer" }) : "Answer.";
    writeFileSync(
      script,
      JSON.stringify({
        fast: "boolean",
        efforts: ["low", "medium", "high"],
        steps: [
          {
            type: "update",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
            fastUpdate: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `> ${text}` },
            },
          },
          { type: "end" },
        ],
      }),
    );
    return {
      command: process.execPath,
      args: [
        resolve(import.meta.dir, "../src/acp/testing/fake-agent.ts"),
        join(home, `${launches.length}.result.json`),
        script,
      ],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    };
  };
  const fake: TrackerAdapter = {
    ...createFakeTracker([epic]),
    async getSession() {
      return {
        id: "session",
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        dismissedAt: null,
        appUserId: "app",
        creatorId: "human",
        issue: {
          id: epic.linearIssueId,
          identifier: epic.identifier,
          title: epic.title,
          description: null,
        },
        comment: null,
        sourceComment: null,
        summary: null,
        plan: null,
        context: null,
        externalLinks: [],
        pullRequest: null,
      };
    },
    async listSessionActivities() {
      return [];
    },
  };
  const tracker = new Proxy(fake, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(key));
        return value.apply(target, args);
      };
    },
  });
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: root,
    home,
    tracker,
    launch,
    linearTaskModes: true,
    ...(noRunner ? { itemRunners: () => syncSteps(() => null) } : {}),
    ...(pulls && {
      repositories: [{ owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app.git" }],
      githubForRepository: forGitHub(() => githubListing(pulls)),
    }),
    secretsDir: join(root, "secrets"),
  });
  const intakeCalls: string[] = [];
  const intake = () =>
    acknowledgeNewSession(tracker, created, async (event) => {
      const acknowledged = calls.length;
      await orchestrator.onLinearEvent(event);
      intakeCalls.push(...calls.slice(acknowledged));
    });
  return { db, close, jobs, orchestrator, calls, intakeCalls, launches, profiles, home, intake };
}

const solo: EpicSnapshot = {
  linearIssueId: "solo",
  identifier: "ENG-1",
  title: "Explain the architecture",
  description: "Existing issue",
  subIssues: [],
};

test("a solo request is classified before placement without a runner", async () => {
  const f = await setup(solo, undefined, undefined, true);
  try {
    await f.intake();
    const id = (await getLinearSession(f.db, "session"))!.activeItemId!;
    expect(await getTaskMode(f.db, id)).toBe("answer");
    expect(await f.db.run((q) => q.all(q.orm.select().from(q.t.issueVm)))).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("intake of a lone issue reads the issue and its relations after the first activity, posts nothing more and classifies nothing", async () => {
  const f = await setup(solo);
  try {
    await f.intake();
    expect(f.calls[0]).toBe("postProgress");
    expect(f.intakeCalls).toEqual(["loadEpic", "listDeps"]);
    expect(f.launches).toEqual([]);
    expect(
      (await getWorkItem(f.db, (await getLinearSession(f.db, "session"))!.activeItemId!))?.state,
    ).toBe("queued");
  } finally {
    await f.close();
  }
});

test("a lone issue hydrates its session context and classifies at start", async () => {
  const f = await setup(solo);
  try {
    await f.intake();
    const intakeCalls = f.calls.length;
    await f.jobs.tick();
    const started = f.calls.slice(intakeCalls);
    expect(started).not.toContain("loadEpic");
    expect(started).toContain("getSession");
    expect(started).toContain("listSessionActivities");
    const hydrated = intakeCalls + started.indexOf("listSessionActivities") + 1;
    const [classify, answer] = f.launches.map((launch) => launch.split("@"));
    expect(classify?.[0]).toBe("classify");
    expect(Number(classify?.[1])).toBeGreaterThanOrEqual(hydrated);
    expect(answer?.[0]).toBe("answer");
    const item = (await getWorkItem(
      f.db,
      (await getLinearSession(f.db, "session"))!.activeItemId!,
    ))!;
    expect(await getTaskMode(f.db, item.id)).toBe("answer");
    expect(item.state).toBe("completed");
  } finally {
    await f.close();
  }
});

test("the classifier runs without the implementer's effort, and the answer turn keeps it", async () => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const f = await setup(solo, undefined, {
    agent: "claude",
    model: null,
    effort: "high",
  });
  try {
    await f.intake();
    await f.jobs.tick();
    expect(f.profiles.map(({ purpose, profile }) => ({ purpose, profile }))).toEqual([
      { purpose: "classify", profile: { agent: "claude", model: null } },
      { purpose: "answer", profile: { agent: "claude", model: null, effort: "high" } },
    ]);
    const [classified, answered] = [1, 2].map((n) =>
      JSON.parse(readFileSync(join(f.home, `${n}.result.json`), "utf8")),
    );
    expect(classified.fastSelection).toBeUndefined();
    expect(classified.effortSelection).toBeUndefined();
    expect(answered.effortSelection).toMatchObject({ value: "high" });
    const item = (await getWorkItem(
      f.db,
      (await getLinearSession(f.db, "session"))!.activeItemId!,
    ))!;
    expect(await getTaskMode(f.db, item.id)).toBe("answer");
    expect(item.state).toBe("completed");
    expect(lines.filter((line) => line.includes("task classification"))).toEqual([]);
  } finally {
    restore();
    await f.close();
  }
});

test("a parent with open sub-issues still classifies at intake", async () => {
  const f = await setup({
    ...solo,
    subIssues: [{ linearIssueId: "child", identifier: "ENG-2", title: "Implement a feature" }],
  });
  try {
    await f.intake();
    expect(f.launches.map((launch) => launch.split("@")[0])).toEqual(["classify"]);
    const item = (await getWorkItem(
      f.db,
      (await getLinearSession(f.db, "session"))!.activeItemId!,
    ))!;
    expect(item.linearIssueId).toBe("solo");
    expect(await getTaskMode(f.db, item.id)).toBe("answer");
  } finally {
    await f.close();
  }
});

const pull = (state: string, ref: string, repository = "acme/app") => ({
  state,
  head: { ref, repo: { full_name: repository } },
});

async function startedMode(f: Awaited<ReturnType<typeof setup>>) {
  await f.intake();
  await f.jobs.tick();
  return await getTaskMode(f.db, (await getLinearSession(f.db, "session"))!.activeItemId!);
}

test("an open pull request on the issue's Paws branch saves code without classifying", async () => {
  const f = await setup(solo, () => ({
    status: 200,
    body: [pull("open", "paws/eng-1-x", "Acme/App")],
  }));
  try {
    expect(await startedMode(f)).toBe("code");
    expect(f.launches.some((launch) => launch.startsWith("classify"))).toBe(false);
  } finally {
    await f.close();
  }
});

test.each([
  ["a closed or merged pull request", 200, [pull("closed", "paws/eng-1-01m70th")]],
  ["another issue's branch", 200, [pull("open", "paws/eng-10-01m70th")]],
  ["a fork's branch", 200, [pull("open", "paws/eng-1-01m70th", "someone/app")]],
  ["a failing lookup", 502, { message: "Bad gateway" }],
])("%s leaves the item to the classifier", async (_name, status, body) => {
  const f = await setup(solo, () => ({ status, body }));
  try {
    expect(await startedMode(f)).toBe("answer");
    expect(f.launches[0]).toStartWith("classify");
  } finally {
    await f.close();
  }
});
