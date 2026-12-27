import { createCodexProvider } from "../../test/plugin-sources";
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { accessCredentialExpiry, rotatingRunnerCredential } from "../runner-protocol";
import { onTmpfs } from "../runner-execution";
import { refreshAgentCredential } from "./credential-refresh";

const path = ".claude/.credentials.json";
const encode = (value: string) => Buffer.from(value).toString("base64");

test("the Claude CLI gets a private in-memory home and returns a renewal even when interrupted", async () => {
  const before = JSON.stringify({ claudeAiOauth: { refreshToken: "synthetic-old" } });
  const after = JSON.stringify({ claudeAiOauth: { refreshToken: "synthetic-new" } });
  let home = "";
  const result = await refreshAgentCredential(
    "/dev/shm",
    "claude",
    [{ path, data: encode(before) }],
    (argv, options) => {
      home = String(options.cwd);
      expect(onTmpfs(home)).toBe(true);
      expect(statSync(home).mode & 0o077).toBe(0);
      expect(options.env?.HOME).toBe(home);
      expect(options.env?.CLAUDE_CONFIG_DIR).toBe(join(home, ".claude"));
      expect(JSON.stringify({ argv, options })).not.toContain("synthetic");
      expect([options.stdin, options.stdout, options.stderr]).toEqual([
        "ignore",
        "ignore",
        "ignore",
      ]);
      const file = join(home, path);
      expect(statSync(file).mode & 0o077).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(before);
      writeFileSync(file, after);
      return { exited: Promise.resolve(137) };
    },
  );
  expect(result).toEqual([{ path, data: encode(after) }]);
  expect(existsSync(home)).toBe(false);
});

test("a substituted refresh home cannot supply another account's credentials", async () => {
  const other = mkdtempSync("/dev/shm/other-account-");
  let moved = "";
  try {
    mkdirSync(join(other, ".claude"));
    writeFileSync(join(other, path), "unrelated");
    await expect(
      refreshAgentCredential(
        "/dev/shm",
        "claude",
        [{ path, data: encode("synthetic") }],
        (_, options) => {
          const home = String(options.cwd);
          moved = home + "-moved";
          renameSync(home, moved);
          symlinkSync(other, home);
          return { exited: Promise.resolve(0) };
        },
      ),
    ).rejects.toThrow();
    expect(moved).not.toBe("");
    expect(existsSync(join(moved, path))).toBe(false);
    expect(readFileSync(join(other, path), "utf8")).toBe("unrelated");
  } finally {
    rmSync(other, { recursive: true, force: true });
    if (moved) rmSync(moved, { recursive: true, force: true });
  }
});

test("a failed Claude refresh leaves no temporary home and cannot return a linked file", async () => {
  for (const link of [false, true]) {
    let home = "";
    await expect(
      refreshAgentCredential(
        "/dev/shm",
        "claude",
        [{ path, data: encode("synthetic") }],
        (_, options) => {
          home = String(options.cwd);
          if (!link) throw new Error("interrupted");
          const file = join(home, path);
          const other = join(home, "other");
          writeFileSync(other, "unrelated");
          unlinkSync(file);
          symlinkSync(other, file);
          return { exited: Promise.resolve(0) };
        },
      ),
    ).rejects.toThrow();
    expect(home).not.toBe("");
    expect(existsSync(home)).toBe(false);
  }
});

const jwt = (claims: object) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
const device = (iat: number, refresh: string, account_id?: string) => ({
  path: ".codex/auth.json",
  data: encode(
    JSON.stringify({
      tokens: {
        account_id,
        id_token: jwt({}),
        access_token: jwt({ iat, exp: iat + 3600 }),
        refresh_token: refresh,
      },
    }),
  ),
});

test("Codex renews a device lease in memory and only access reaches the agent", async () => {
  const before = device(100, "synthetic-old");
  const access = jwt({ iat: 4000, exp: 7600 });
  let requests = 0;
  const issuer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json();
      if (
        new URL(req.url).pathname !== "/oauth/token" ||
        !body ||
        typeof body !== "object" ||
        !("refresh_token" in body) ||
        body.refresh_token !== "synthetic-old"
      )
        return new Response(null, { status: 400 });
      requests++;
      return Response.json({ access_token: access, refresh_token: "synthetic-new" });
    },
  });
  try {
    const [provider] = createCodexProvider(issuer.url.origin, () => 4000000).signIns;
    const result = await refreshAgentCredential(
      "/missing",
      "codex",
      [before],
      () => {
        throw new Error("unexpected subprocess");
      },
      () => provider,
    );
    expect(requests).toBe(1);
    expect(rotatingRunnerCredential(result)?.access).toBe(access);
    expect(JSON.parse(Buffer.from(result[0]!.data, "base64").toString()).tokens.refresh_token).toBe(
      "synthetic-new",
    );
    const ready = [...provider.runnerFiles({ files: result, expiresAt: 7600000 })];
    expect(rotatingRunnerCredential(ready)).toBeNull();
    expect(accessCredentialExpiry(ready)).toBe(7600000);
    expect(Buffer.from(ready[0]!.data, "base64").toString()).not.toContain("synthetic");
  } finally {
    await issuer.stop(true);
  }
});

test("Codex refuses stale, mixed and malformed renewals without exposing credentials", async () => {
  const before = device(100, "synthetic");
  const key = { path: ".paws/api-key.json", data: encode("synthetic-key") };
  const refresh = (input: (typeof before)[], output?: (typeof before)[]) =>
    refreshAgentCredential("/missing", "codex", input, undefined, () => ({
      ...createCodexProvider().signIns[0],
      async refresh() {
        if (!output) throw new Error("synthetic-secret");
        return { files: output, expiresAt: 7600000 };
      },
    }));
  const bound = device(100, "synthetic", "original");
  const next = device(101, "synthetic", "original");
  await expect(refresh([bound], [device(101, "synthetic", "another")])).rejects.toThrow(
    "not renewed",
  );
  await expect(refresh([bound], [device(101, "synthetic")])).rejects.toThrow("not renewed");
  expect(await refresh([bound], [next])).toEqual([next]);
  expect(await refresh([before], [next])).toEqual([next]);
  await expect(refresh([before])).rejects.toThrow(/^Codex device sign-in refresh failed$/);
  await expect(refresh([before, key])).rejects.toThrow("unsafe");
  await expect(refresh([key])).rejects.toThrow("Invalid Codex device sign-in");
  await expect(refresh([device(100, "")])).rejects.toThrow("Invalid Codex device sign-in");
  await expect(refresh([before], [device(99, "synthetic")])).rejects.toThrow("not renewed");
  await expect(refresh([before], [{ ...before, path }])).rejects.toThrow("unsafe");
  await expect(refresh([before], [device(101, "synthetic"), key])).rejects.toThrow("unsafe");
  expect(() => accessCredentialExpiry([{ ...before, data: encode("synthetic-secret") }])).toThrow(
    /^Invalid Codex sign-in$/,
  );
  const invalid = {
    tokens: { refresh_token: "", access_token: `e30.${encode("synthetic-secret")}.test` },
  };
  expect(() =>
    accessCredentialExpiry([{ ...before, data: encode(JSON.stringify(invalid)) }]),
  ).toThrow(/^Missing access token expiry$/);
});
