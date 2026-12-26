import { parseGitHubRemote } from "../../../../../src/core";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { GitExec } from "../../../../../src/git";
import {
  INSTALLATION_PERMISSIONS,
  createAppTokenProvider,
  openPullRequest,
  pushBranch,
  type GitHubClient,
} from "../index";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const PRIVATE_KEY = privateKey as string;

async function scratch(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "paws-token-provider-"));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

describe("GitHub operation tokens", () => {
  test("the App provider mints one scoped installation token per push", async () => {
    const fake = await scratch();
    const seen: Array<{ path: string; body?: unknown }> = [];
    const client: GitHubClient = {
      async request(req) {
        seen.push({ path: req.path, body: req.body });
        if (req.path.endsWith("/access_tokens")) {
          return { status: 201, body: tokenBody("ghs_app_only") };
        }
        return { status: 404, body: {} };
      },
    };
    const provider = createAppTokenProvider({
      client,
      appId: "99",
      installationId: "7",
      privateKeyPem: PRIVATE_KEY,
      owner: "pmdroid",
      repo: "paws-demo",
    });
    expect(provider.mode).toBe("app");
    const gitExec: GitExec = async (args) => {
      if (args.includes("rev-parse")) return { stdout: `${"b".repeat(40)}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const pushed = await pushBranch({
      expected: null,
      tokenProvider: provider,
      worktree: fake.root,
      issue: "ENG-17",
      owner: "pmdroid",
      repo: "paws-demo",
      remoteUrl: "https://github.com/pmdroid/paws-demo.git",
      gitExec,
    });
    expect(pushed.branch).toBe("paws/ENG-17");
    expect(seen[0]?.path).toBe("/app/installations/7/access_tokens");
    expect(seen[0]?.body).toEqual({
      repositories: ["paws-demo"],
      permissions: {
        ...INSTALLATION_PERMISSIONS,
        actions: "read",
        workflows: "write",
        statuses: "read",
      },
    });
    await fake.cleanup();
  });

  test("an App pull request body starts with the issue reference", async () => {
    const seen: unknown[] = [];
    const client: GitHubClient = {
      async request(req) {
        seen.push(req.body);
        if (req.path.endsWith("/access_tokens")) {
          return { status: 201, body: tokenBody("ghs_pr") };
        }
        return {
          status: 201,
          body: { number: 3, html_url: "https://github.com/pmdroid/paws-demo/pull/3", body: "" },
        };
      },
    };
    const provider = createAppTokenProvider({
      client,
      appId: "99",
      installationId: "7",
      privateKeyPem: PRIVATE_KEY,
      owner: "pmdroid",
      repo: "paws-demo",
    });
    await openPullRequest({
      tokenProvider: provider,
      client,
      issue: "ENG-17",
      owner: "pmdroid",
      repo: "paws-demo",
      evidence: "Closeout: accepted",
    });
    const body = (seen[1] as { body: string }).body;
    expect(body.startsWith("Fixes ENG-17")).toBe(true);
  });

  test("parses owner and repo from a GitHub remote", async () => {
    expect(parseGitHubRemote("https://github.com/pmdroid/paws-demo.git")).toEqual({
      owner: "pmdroid",
      repo: "paws-demo",
    });
    expect(parseGitHubRemote("git@github.com:pmdroid/paws-demo.git")).toEqual({
      owner: "pmdroid",
      repo: "paws-demo",
    });
    expect(parseGitHubRemote("ssh://git@github.com/pmdroid/paws-demo.git")).toEqual({
      owner: "pmdroid",
      repo: "paws-demo",
    });
    expect(parseGitHubRemote("https://user:gho_secret@github.com/pmdroid/paws-demo")).toEqual({
      owner: "pmdroid",
      repo: "paws-demo",
    });
    expect(() =>
      parseGitHubRemote("https://user:gho_secret@example.com/pmdroid/paws-demo.git"),
    ).toThrow(/example\.com/);
    try {
      parseGitHubRemote("https://user:gho_secret@example.com/pmdroid/paws-demo.git");
    } catch (error) {
      expect(error instanceof Error ? error.message : "").not.toContain("gho_secret");
    }
  });
});

function tokenBody(token: string) {
  return {
    token,
    expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    repository_selection: "selected",
    repositories: [{ name: "paws-demo", full_name: "pmdroid/paws-demo" }],
    permissions: { ...INSTALLATION_PERMISSIONS, metadata: "read" },
  };
}
