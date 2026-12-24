import { afterEach, expect, test } from "bun:test";
import {
  consumeWorkspaceBootstrap,
  createAgentAccount,
  recordAccountObservation,
  putWorkspaceUser,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { createOnboardingReadiness } from "../src/onboarding-readiness";
import {
  issueWorkspaceBootstrap,
  onboardingPage,
  onboardingSteps,
  workspaceTokenHash,
  type OnboardingPageInput,
  type OnboardingReadiness,
} from "../src/workspace";
import { currentRunnerHost, seed, seedCredential } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { seedSettings } from "./saved-settings";

const NOW = 1_800_000_000_000;
const stores: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of stores.splice(0)) await close();
});

async function workspace() {
  const { db, close } = await tempStore();
  stores.push(close);
  const user = async (id: string) => {
    await putWorkspaceUser(db, {
      id,
      linearUserId: id,
      name: id,
      email: `${id}@example.invalid`,
    });
    return id;
  };
  await consumeWorkspaceBootstrap(db, {
    id: "ws",
    organizationId: "org",
    name: "Test",
    userId: await user("owner"),
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", NOW)),
    now: NOW,
  });
  for (const id of ["me", "colleague", "lead"])
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: await user(id),
      role: "member",
      active: true,
      teamIds: ["team"],
      now: NOW,
    });
  await seedSettings(db, "[issue_vm]\nper_member = 0\n");
  const read = createOnboardingReadiness(db);
  return {
    db,
    read: () => read({ workspaceId: "ws", userId: "me", teamId: "team", now: NOW }),
  };
}

async function runner(
  db: Db,
  id: string,
  input: {
    owner?: string;
    status?: string;
    seenAgoMs?: number;
    isolation?: "none" | "issue_vm";
    accountOwner?: string;
    agents?: Record<string, { ready: number; authExpired?: number }>;
  } = {},
) {
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id,
        workspaceId: "ws",
        ownerUserId: input.owner ?? "me",
        name: `${id}-host`,
        status: input.status ?? "active",
        createdAt: NOW,
        lastSeenAt: NOW - (input.seenAgoMs ?? 0),
        isolation: input.isolation ?? "none",
      }),
    (q) => currentRunnerHost(q, id, NOW),
  );
  for (const [agent, policy] of Object.entries(input.agents ?? {})) {
    const accountId = `${id}-${agent}`;
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.agentAccount).values({
          id: accountId,
          workspaceId: "ws",
          ownerUserId: input.accountOwner ?? input.owner ?? "me",
          agent,
          label: accountId,
          enabled: 1,
          createdAt: NOW,
          updatedAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.agentAccountBinding).values({
          id: accountId,
          workspaceId: "ws",
          accountId,
          agent,
          runnerId: id,
          quotaScope: "account",
          createdAt: NOW,
        }),
    );
    if (policy.ready || policy.authExpired)
      await recordAccountObservation(db, {
        bindingId: accountId,
        source: "sign_in",
        sourceId: accountId,
        observedAt: NOW,
        now: NOW,
        ...(policy.authExpired
          ? { state: "auth_required" as const }
          : { state: "ok" as const, clears: ["auth"] as const }),
      });
  }
}

function vm(db: Db, step: string, failure: string | null = null) {
  return seed(db, (q) =>
    q.orm.insert(q.t.memberVm).values({
      id: "vm",
      workspaceId: "ws",
      userId: "me",
      vmName: "me-paws",
      step,
      failure,
      stepStartedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    }),
  );
}

const WAITING = { claude: "waiting", codex: "waiting" } as const;
const NEEDED: OnboardingReadiness = {
  runner: { state: "needed" },
  agents: WAITING,
  memberVm: false,
};
const READY: OnboardingReadiness = { ...NEEDED, runner: { state: "issue-vm" } };

test("a personal runner does not make a member ready, whoever owns it", async () => {
  const w = await workspace();
  await runner(w.db, "theirs", { owner: "colleague", agents: { claude: { ready: 1 } } });
  await runner(w.db, "shared", { owner: "lead", isolation: "issue_vm" });
  await runner(w.db, "mine");
  expect(await w.read()).toEqual(NEEDED);
});

test("a member is ready with an issue VM allowance from the limit or a grant", async () => {
  const w = await workspace();
  await seedSettings(w.db, "[issue_vm]\nper_member = 2\n");
  expect(await w.read()).toEqual(READY);
  await seedSettings(w.db, "[issue_vm]\nper_member = 0\n");
  expect(await w.read()).toEqual(NEEDED);
  await seed(w.db, (q) =>
    q.orm.insert(q.t.issueVmGrant).values({
      id: "grant",
      workspaceId: "ws",
      memberUserId: "me",
      limit: 1,
      endsAt: NOW + 60_000,
      grantedBy: "owner",
      createdAt: NOW,
    }),
  );
  expect(await w.read()).toEqual(READY);
});

test("the agent step counts only the member's own accounts", async () => {
  const w = await workspace();
  await runner(w.db, "theirs", {
    accountOwner: "colleague",
    agents: { claude: { ready: 1 }, codex: { ready: 1 } },
  });
  expect((await w.read()).agents).toEqual(WAITING);
  await runner(w.db, "own", {
    agents: { claude: { ready: 1 }, codex: { ready: 0, authExpired: 1 } },
  });
  expect((await w.read()).agents).toEqual({ claude: "connected", codex: "expired" });
});

test("a signed-in account counts before any runner uses it, and an account without a sign-in does not", async () => {
  const w = await workspace();
  const { id } = await createAgentAccount(w.db, {
    workspaceId: "ws",
    ownerUserId: "me",
    agent: "claude",
    label: "Claude",
    now: NOW,
  });
  expect((await w.read()).agents).toEqual(WAITING);
  await seedCredential(w.db, id, "claude", NOW);
  expect((await w.read()).agents).toEqual({ claude: "connected", codex: "waiting" });
});

test("a member VM is still reported while its owner has one", async () => {
  const w = await workspace();
  await vm(w.db, "enroll");
  expect(await w.read()).toEqual({ ...NEEDED, memberVm: true });
});

const base: OnboardingPageInput = {
  identifier: "TEST-1",
  issueUrl: null,
  teamName: "Platform",
  member: { name: "Mia Chen", email: "mia@example.invalid" },
  memberOfTeam: true,
  readiness: { runner: { state: "needed" }, agents: WAITING, memberVm: false },
  github: null,
  csrfToken: "csrf",
};

test("the page lists Linear, membership, runner, coding agents, then the optional GitHub credit", () => {
  expect(onboardingSteps(base).map((step) => [step.title, step.label])).toEqual([
    ["Linear", "Done"],
    ["Membership", "Done"],
    ["Runner", "Needed"],
    ["Claude and Codex", "After the runner"],
    ["GitHub credit", "Optional"],
  ]);
  const ready = onboardingSteps({
    ...base,
    readiness: {
      runner: { state: "issue-vm" },
      agents: { claude: "connected", codex: "expired" },
      memberVm: true,
    },
    github: { login: "mia-chen" },
  });
  expect(ready.slice(2).map((step) => [step.label, step.detail])).toEqual([
    ["Ready", "Paws runs this task in an issue VM from your allowance."],
    [
      "Sign-in expired",
      "Ask a workspace admin to add or reconnect Codex in Settings › Agent accounts for issue VMs. The Codex account sign-in expired.",
    ],
    ["Linked", "Commits will credit @mia-chen."],
  ]);
});

test("with no usable runner and no allowance the step asks an admin and has no Create VM", async () => {
  const [needed] = onboardingSteps(base).slice(2);
  expect(needed).toMatchObject({
    state: "needed",
    detail:
      "You have no issue VM allowance. A workspace admin must give you one before Paws can run your tasks.",
  });
  const [issueVm] = onboardingSteps({
    ...base,
    readiness: { ...base.readiness, runner: { state: "issue-vm" } },
  }).slice(2);
  expect(issueVm).toMatchObject({ state: "done", label: "Ready" });
  const html = await onboardingPage(base).text();
  expect(html).not.toContain("Create VM");
  expect(html).not.toContain("create-vm");
  expect(html).not.toContain("host-form");
  const outside = onboardingSteps({ ...base, memberOfTeam: false });
  expect(outside[1]?.detail).toBe(
    "You are not a member of Platform in Linear. Ask a team admin to add you.",
  );
});

test("a fully set up member sees no remaining steps and the page stops reloading", async () => {
  const page = onboardingPage({
    ...base,
    readiness: {
      runner: { state: "issue-vm" },
      agents: { claude: "connected", codex: "connected" },
      memberVm: true,
    },
  });
  const html = await page.text();
  expect(html).toContain("Welcome, Mia");
  expect(html).toContain("You're set up. Paws runs <strong>TEST-1</strong> in an issue VM.");
  expect(html).not.toContain("http-equiv");
  expect(html).toContain('<main data-poll="">');
});

test("values on the page are escaped", async () => {
  const html = await onboardingPage({
    ...base,
    member: { name: "<script>x</script>", email: null },
    csrfToken: '"><script>',
    readiness: {
      runner: { state: "failed", name: "vm", failure: '<img src=x onerror="y">', steps: [] },
      agents: WAITING,
      memberVm: true,
    },
  }).text();
  expect(html).not.toContain("<script>x");
  expect(html).not.toContain('"><script>');
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img src=x onerror=&quot;y&quot;&gt;");
});

test("the optional GitHub step offers a consent form that posts to this page, and never blocks", async () => {
  expect(onboardingSteps(base).at(-1)).toMatchObject({
    state: "optional",
    detail: "Link GitHub to get credit on commits and pull requests (optional).",
  });
  const offered = onboardingPage({
    ...base,
    githubLink: { action: "/onboard/ABCDEFGHJKMNPQRSTVWXYZ0123", csrf: 'tok"en' },
  });
  expect(offered.headers.get("content-security-policy")).toContain(
    "form-action 'self' https://github.com",
  );
  const html = await offered.text();
  expect(html).toContain('<form method="post" action="/onboard/ABCDEFGHJKMNPQRSTVWXYZ0123">');
  expect(html).toContain('<input type="hidden" name="csrf" value="tok&quot;en">');
  expect(html).toContain('name="consent" value="yes" required');
  expect(html).toContain("2 more steps before Paws starts");

  for (const input of [
    { ...base, githubLink: null },
    { ...base, github: { login: "mia-chen" }, githubLink: { action: "/onboard/x", csrf: "t" } },
  ]) {
    const page = onboardingPage(input);
    expect(page.headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(await page.text()).not.toContain('<form method="post"');
  }
});
