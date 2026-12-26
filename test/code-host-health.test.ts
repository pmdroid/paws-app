import type { GitHubResponse } from "../src/git";
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createGitHubCodeHost } from "../packages/plugin-github/src/host";
import { GITHUB_APP_EVENTS, type GitHubClient } from "../packages/plugin-github/src/github";
import {
  createFakeCodeHost,
  fakeCodeHostContext,
  type CodeHostPlugin,
  type HostConnection,
  type IssueProviderHealthRow,
} from "../src/plugins";
import { codeHostChecks } from "../src/server";

const NOW = Date.UTC(2026, 0, 2);
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const REPOSITORY = "acme/widgets";
const connection = (over: Partial<HostConnection> = {}): HostConnection => ({
  id: "ws",
  workspaceId: "ws",
  account: null,
  repositories: [REPOSITORY],
  generation: 1,
  details: { installationId: "5" },
  ...over,
});
const INSTALLED = {
  id: 5,
  suspended_at: null,
  permissions: { contents: "write", pull_requests: "write", issues: "write" },
  events: [...GITHUB_APP_EVENTS, "issues"],
};

type Answers = Record<string, GitHubResponse>;
const ok = (body: unknown, status = 200): GitHubResponse => ({ status, body });
const HEALTHY: Answers = {
  "GET /app": ok({ events: [...GITHUB_APP_EVENTS] }),
  "GET /repos/acme/widgets/installation": ok(INSTALLED),
  "GET /rate_limit": ok({ resources: { core: { remaining: 4999 } } }),
};

const minted = (path: string, body: unknown) =>
  path === "/app/installations/5/access_tokens"
    ? ok(
        {
          token: "installation-token",
          expires_at: new Date(NOW + 3_600_000).toISOString(),
          permissions: (body as { permissions: object }).permissions,
          repository_selection: "selected",
          repositories: [{ name: "widgets", full_name: REPOSITORY }],
        },
        201,
      )
    : null;

async function rows(answers: Answers = {}, of = connection()) {
  const client: GitHubClient = {
    async request({ method, path, body }) {
      const answer = { ...HEALTHY, ...answers }[`${method} ${path}`] ?? minted(path, body);
      if (!answer) throw new Error(`GitHub has no scripted answer for ${method} ${path}`);
      return answer;
    },
  };
  const context = fakeCodeHostContext([of], {
    settings: { appId: "7", clientId: "client" },
    secrets: { "private-key": privateKey },
  });
  const read = (await createGitHubCodeHost({ client }).host(context, of).health!()) ?? [];
  return Object.fromEntries(read.map((row) => [row.id, row]));
}
const failing = (read: Record<string, IssueProviderHealthRow>) =>
  Object.values(read).flatMap(({ id, ok: good }) => (good ? [] : [id]));

describe("GitHub's own checks", () => {
  test("a healthy connection passes every check and needs no fix", async () => {
    const read = await rows();
    expect(Object.keys(read)).toEqual([
      "github-app-installation",
      "github-app-push",
      "github-rate",
      "github-app-events",
      "github-issues",
    ]);
    expect(failing(read)).toEqual([]);
    expect(Object.values(read).filter(({ fix }) => fix)).toEqual([]);
    expect(read["github-app-installation"]!.detail).toBe("installation 5 on acme/widgets");
    expect(read["github-rate"]!.detail).toBe("4999 remaining");
  });

  for (const [name, answers, detail] of [
    ["not installed", ok({ message: "Not Found" }, 404), "not installed on acme/widgets"],
    ["suspended", ok({ ...INSTALLED, suspended_at: "2026-01-01" }), "installation 5 is suspended"],
    [
      "installed by another connection",
      ok({ ...INSTALLED, id: 6 }),
      "Paws uses installation 5, but acme/widgets has installation 6",
    ],
  ] as const)
    test(`an app that is ${name} fails with how to fix it`, async () => {
      const read = await rows({ "GET /repos/acme/widgets/installation": answers });
      expect(failing(read)).toEqual(["github-app-installation", "github-app-push", "github-rate"]);
      expect(read["github-app-installation"]!.detail).toContain(detail);
      expect(read["github-app-installation"]!.fix).toContain("Install the GitHub App");
    });

  test("no push access and a low rate limit show on their own rows", async () => {
    const push = await rows({
      "POST /app/installations/5/access_tokens": ok({ message: "Permission denied" }, 422),
    });
    expect(failing(push)).toEqual(["github-app-push", "github-rate"]);
    expect(push["github-app-push"]!.detail).toContain("no push access to acme/widgets");
    const rate = await rows({
      "GET /rate_limit": ok({ resources: { core: { remaining: 12 } } }),
    });
    expect(failing(rate)).toEqual(["github-rate"]);
    expect(rate["github-rate"]!.detail).toBe("12 remaining");
  });

  test("missing events are named, and missing Issues access is only advice", async () => {
    const events = GITHUB_APP_EVENTS.filter((event) => event !== "merge_group");
    const read = await rows({ "GET /app": ok({ events }) });
    expect(failing(read)).toEqual(["github-app-events"]);
    expect(read["github-app-events"]!.detail).toBe("not subscribed to merge_group");
    const issues = await rows({
      "GET /repos/acme/widgets/installation": ok({ ...INSTALLED, permissions: {}, events: [] }),
    });
    expect(failing(issues)).toEqual([]);
    expect(issues["github-issues"]).toMatchObject({
      ok: true,
      detail: "GitHub Issues intake needs Issues read and write access and Issues events",
      fix: expect.stringContaining("Issues"),
    });
  });

  test("a connection without a repository asks GitHub nothing", async () => {
    const read = await rows({}, connection({ repositories: [] }));
    expect(read["github-app-installation"]!.detail).toBe("no repository is chosen");
    expect(Object.keys(read)).not.toContain("github-issues");
  });
});

describe("the code host in Doctor", () => {
  const scope = { workspaceId: "ws", repositories: [] };
  const host = (
    connections: HostConnection[],
    health: (connection: HostConnection) => Promise<readonly IssueProviderHealthRow[]>,
  ) => {
    const fake = createFakeCodeHost().plugin;
    const plugin: CodeHostPlugin = {
      ...fake,
      label: "Example",
      host: (context, of) => ({ ...fake.host(context, of), health: () => health(of) }),
    };
    return { plugin, context: fakeCodeHostContext(connections) };
  };
  const row = (over: Partial<IssueProviderHealthRow>): IssueProviderHealthRow => ({
    id: "example-access",
    label: "Access",
    ok: true,
    ...over,
  });

  test("no plugin has no rows, and a plugin nobody connected says so", async () => {
    expect(await codeHostChecks(null, scope)).toBeNull();
    const elsewhere = host([connection({ id: "other", workspaceId: "other" })], async () => [
      row({}),
    ]);
    expect(await codeHostChecks(elsewhere, scope)).toEqual([
      expect.objectContaining({ ok: false, detail: "Example is not connected" }),
    ]);
  });

  test("of several connections the broken one shows, and advice reads as a note", async () => {
    const both = host([connection({ id: "a" }), connection({ id: "b" })], async ({ id }) => [
      row(id === "b" ? { ok: false, detail: "expired", fix: "Connect it again." } : {}),
      row({ id: "example-issues", detail: "issues are off", fix: "Turn them on." }),
    ]);
    expect(await codeHostChecks(both, scope)).toEqual([
      { name: "example-access", ok: false, detail: "expired", fix: "Connect it again." },
      { name: "example-issues", ok: true, detail: "issues are off", note: true },
    ]);
  });

  test("a host that can't be read fails instead of passing", async () => {
    const broken = host([connection()], async () => {
      throw new Error("The host didn't answer");
    });
    expect(await codeHostChecks(broken, scope)).toEqual([
      expect.objectContaining({ ok: false, detail: "The host didn't answer" }),
    ]);
  });
});
