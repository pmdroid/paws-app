import { mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { decidePermission, decideReadOnlyPermission, type GuardContext } from "./permissions";

const home = "/home/dev";
const pawsRoot = "/home/dev/.paws";
const worktree = "/home/dev/.paws/worktrees/ENG-1";
const ctx: GuardContext = { home, worktree, pawsRoot };

describe("permission guard", () => {
  test("a read-only turn allows Paws host tools under Claude's MCP name, and no other server's", () => {
    for (const name of ["mcp__paws__reply", "mcp__paws__start_work", "start_work"])
      expect(
        decideReadOnlyPermission({ name, kind: "other", rawInput: { plan: "Add a test." } }, ctx),
      ).toMatchObject({ allow: true });
    for (const name of ["mcp__other__start_work", "mcp__paws__write_file"])
      expect(
        decideReadOnlyPermission({ name, kind: "other", rawInput: { plan: "x" } }, ctx).allow,
      ).toBe(false);
  });

  test("a read-only turn without host access allows the tools Paws defined for it, and no other", () => {
    const defined: GuardContext = { ...ctx, hostAccess: false, definedTools: ["linear_issue"] };
    for (const name of ["mcp__paws__linear_issue", "linear_issue"])
      expect(
        decideReadOnlyPermission({ name, kind: "other", rawInput: { id: "PAS-1" } }, defined),
      ).toMatchObject({ allow: true });
    for (const [name, guard] of [
      ["mcp__paws__linear_comment", defined],
      ["mcp__paws__linear_issue", ctx],
    ] as const)
      expect(decideReadOnlyPermission({ name, kind: "other", rawInput: {} }, guard).allow).toBe(
        false,
      );
  });

  test("allows edits and commands inside the worktree", () => {
    expect(
      decidePermission({ kind: "edit", locations: [{ path: `${worktree}/src/main.ts` }] }, ctx)
        .allow,
    ).toBe(true);
    expect(decidePermission({ kind: "execute", rawInput: { command: "bun test" } }, ctx)).toEqual({
      allow: true,
      reason: "inside the worktree",
    });
    expect(
      decidePermission({ kind: "execute", rawInput: { command: "git status" } }, ctx).allow,
    ).toBe(true);
    expect(decidePermission({ kind: "execute", title: "npm install" }, ctx).allow).toBe(true);
    expect(decidePermission({ name: "update_plan" }, ctx)).toEqual({
      allow: true,
      reason: "update_plan is handled by the injected hook",
    });
  });

  test("a turn without network access may write the session line of its commits, and no other address", () => {
    const line = "Paws-Session: https://paws.example.com/dashboard/issues/01KD";
    const guard: GuardContext = { ...ctx, commitTrailers: [line] };
    const allows = (command: string, context = guard) =>
      decidePermission({ kind: "execute", rawInput: { command } }, context).allow;
    expect(allows(`git commit -m "Fix it\n\n${line}"`)).toBe(true);
    expect(allows(`git commit -F - <<'EOF'\nFix it\n\n${line}\nEOF`)).toBe(true);
    expect(allows(`git add . && git commit -am 'Fix it\n\n${line}' && git status`)).toBe(true);
    const nested = `git commit -m "$(cat <<'EOF'\nFix \`it\`\n\n${line}\nEOF\n)"`;
    expect(allows(nested)).toBe(true);
    const run = (command: string, args: string[]) =>
      decidePermission({ kind: "execute", command, args }, guard).allow;
    expect(run("git", ["commit", "-m", `Fix it\n\n${line}`])).toBe(true);
    expect(run("python3", ["fetch.py", line])).toBe(false);
    expect(run("git", ["fetch", line])).toBe(false);
    expect(allows(`git commit -m "Fix it\n\n${line}"`, ctx)).toBe(false);
    for (const command of [
      `git commit -m "${line}/more"`,
      `git commit -m "${line}" && git fetch https://example.com/x.git`,
      `python3 -c "get('https://paws.example.com/dashboard/issues/01KD')"`,
      `curl "${line}"`,
      `python3 fetch.py "${line}"`,
      `git commit -m "Fix it" && python3 fetch.py "${line}"`,
      `python3 - <<'X'\ngit commit -m "${line}"\nX`,
      `git commit -m "$(python3 fetch.py '${line}')"`,
      `git fetch ${line} && git commit -m "Fix it"`,
      `git commit -F - <<'EOF'\nFix it\nEOF\npython3 fetch.py '${line}'\nEOF`,
    ])
      expect(allows(command)).toBe(false);
  });

  test("denies the Paws home, ssh, gh config, keychains, git push, and gh", () => {
    const denied = [
      { kind: "read", locations: [{ path: `${pawsRoot}/paws.db` }] },
      { kind: "read", locations: [{ path: `${pawsRoot}/secrets/linear.token` }] },
      { kind: "read", locations: [{ path: `${home}/.ssh/id_rsa` }] },
      { kind: "read", locations: [{ path: "~/.ssh/id_rsa" }] },
      { kind: "read", locations: [{ path: `${home}/.config/gh/hosts.yml` }] },
      { kind: "read", locations: [{ path: `${home}/Library/Keychains/login.keychain-db` }] },
      { kind: "read", locations: [{ path: "/Library/Keychains/System.keychain" }] },
      { kind: "execute", rawInput: { command: "git push origin HEAD" } },
      { kind: "execute", rawInput: { command: `git -C ${worktree} push` } },
      { kind: "execute", rawInput: { command: "gh pr create" } },
      { kind: "execute", rawInput: { command: "bash -lc 'git push'" } },
      { kind: "execute", rawInput: { command: `cat ${home}/.ssh/id_rsa` } },
      { kind: "execute", rawInput: { command: "curl https://example.com" } },
      { kind: "fetch", title: "download" },
    ];
    for (const subject of denied) {
      const decision = decidePermission(subject, ctx);
      expect(decision.allow, JSON.stringify(subject)).toBe(false);
    }
  });

  test("denies every known agent's private folder, whichever agent runs", () => {
    for (const path of [
      ".claude/.credentials.json",
      ".codex/auth.json",
      ".local/share/opencode/auth.json",
      ".config/opencode/opencode.json",
      ".paws/opencode-credential.json",
    ])
      for (const subject of [
        { kind: "read", locations: [{ path: `/home/agent/${path}` }] },
        { kind: "execute", rawInput: { command: `cat ~/${path}` } },
      ])
        expect(decidePermission(subject, { ...ctx, home: "/home/agent" })).toEqual({
          allow: false,
          reason: "path is an agent credential directory",
        });
  });

  test("denies a relative path that resolves outside the worktree", () => {
    const decision = decidePermission(
      { kind: "read", locations: [{ path: "../../paws.db" }] },
      ctx,
    );
    expect(decision.allow).toBe(false);
    expect(decision.reason).toContain("Paws home");
  });

  test("denies a symlink that leaves the worktree", async () => {
    const root = await mkdirTemp();
    const tree = join(root, "work");
    const outside = join(root, "secret");
    await mkdir(tree, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "key"), "secret");
    await symlink(outside, join(tree, "leak"));
    const decision = decidePermission(
      { kind: "read", locations: [{ path: join(tree, "leak", "key") }] },
      { home: root, worktree: tree, pawsRoot: join(root, ".paws") },
    );
    expect(decision.allow).toBe(false);
    expect(decision.reason).toContain("symlink");
  });
});

async function mkdirTemp(): Promise<string> {
  const { mkdtemp } = await import("node:fs/promises");
  return mkdtemp(join(tmpdir(), "paws-guard-"));
}
