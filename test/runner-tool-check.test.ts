import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../src/acp";
import { ulid } from "../src/core";
import { openExecutionJournal } from "../src/runner-journal";
import { RunnerCommandSchema, type RunnerArtifact, type RunnerTool } from "../src/runner-protocol";
import { executeRunnerCommand } from "../src/runner-worker";
import { tempHome } from "./helpers";
import { waitFor } from "./wait-for";

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const secret = "PAWS_TOOL_TEST_TOKEN";
afterEach(() => {
  delete process.env[secret];
});

async function scene(script: string, dedicatedIssueVm = false) {
  const root = tempHome();
  const source = join(root, "source");
  const home = join(root, "home");
  for (const dir of [source, home, join(root, "work")]) mkdirSync(dir);
  const invoke = (args: string[]) => git(["-C", source, ...args]);
  await invoke(["init", "-b", "main"]);
  await invoke(["config", "user.name", "Test"]);
  await invoke(["config", "user.email", "test@example.com"]);
  writeFileSync(join(source, "mise.toml"), "# main\n");
  await invoke(["add", "."]);
  await invoke(["commit", "-m", "init"]);
  writeFileSync(join(source, "file.txt"), "from the commit\n");
  await invoke(["add", "."]);
  await invoke(["commit", "-m", "candidate"]);
  const head = (await invoke(["rev-parse", "HEAD"])).trim();
  const repositoryBundle = join(root, "repo.bundle");
  await invoke(["bundle", "create", repositoryBundle, "--all"]);
  const tool = {
    name: "scan",
    url: "https://tools.example/scan?v=1",
    sha256: sha(script),
    args: ["one arg", "$HOME"],
    timeoutSeconds: 30,
  };
  const requests: { url: string; host: string | null; server: unknown }[] = [];
  const transport = {
    dedicatedIssueVm: () => dedicatedIssueVm,
    resolve: async (_host: string) => PUBLIC,
    fetch: async (url: URL, init: RequestInit): Promise<Response> => {
      requests.push({
        url: String(url),
        host: new Headers(init.headers).get("host"),
        server: (init as { tls?: { serverName?: string } }).tls?.serverName,
      });
      return new Response(script);
    },
    limits: { toolBytes: 10_000, outputBytes: 1_000 },
  };
  let runs = 0;
  const run = (change: Partial<RunnerTool> = {}, signal?: AbortSignal) => {
    const outputDirectory = join(root, `output-${++runs}`);
    mkdirSync(outputDirectory);
    const issuedAt = Date.now();
    const command = {
      type: "checks",
      id: `cmd-${runs}`,
      runnerId: "runner",
      workspaceId: "workspace",
      runId: "run",
      itemId: "item",
      generation: runs,
      issuedAt,
      expiresAt: issuedAt + 60_000,
      repository: {
        id: "acme/repo",
        baseSha: head,
      },
      closeoutRulesFirst: true,
      rulecheckMode: "shadow",
      tool: { ...tool, ...change },
    } as const;
    return {
      command,
      outputDirectory,
      result: executeRunnerCommand({
        job: { executionId: ulid(), command: RunnerCommandSchema.parse(command) as never },
        repositoryBundle,
        outputDirectory,
        workRoot: join(root, "work"),
        home,
        toolTransport: transport,
        ...(signal ? { signal } : {}),
      }),
    };
  };
  return { root, home, run, requests, transport, tool, work: join(root, "work") };
}

const output = (directory: string, artifact: RunnerArtifact) =>
  readFileSync(join(directory, `artifact-${artifact.id}.bytes`), "utf8");

test("a tool runs on the commit, and its exit code and output come back", async () => {
  const env = await scene(
    '#!/bin/sh\ncat file.txt\nprintf "%s|%s" "$1" "$2"\necho note >&2\nexit 3\n',
  );
  const { result, outputDirectory, command } = env.run();
  const { run } = await result;

  expect(run).toMatchObject({
    stopReason: "end_turn",
    toolReport: { name: "scan", exitCode: 3, stderrTail: "note\n" },
  });
  expect(run.closeoutReport).toBeUndefined();
  expect(output(outputDirectory, run.toolReport!.output)).toBe("from the commit\none arg|$HOME");
  expect(env.requests).toEqual([
    { url: "https://93.184.216.34/scan?v=1", host: "tools.example", server: "tools.example" },
  ]);

  const journal = openExecutionJournal(env.root);
  const { id } = journal.admit(RunnerCommandSchema.parse(command) as never, command.issuedAt)!;
  await journal.ingest(id, readFileSync(join(outputDirectory, "events.jsonl")), () =>
    Buffer.alloc(0),
  );
  expect(journal.pending(id).map(({ event }) => event)).toContainEqual({
    type: "artifact",
    artifact: run.toolReport!.output,
  });
});

test("a stored tool is used again, and a changed copy is downloaded again", async () => {
  const env = await scene("#!/bin/sh\necho ok\n");
  await env.run().result;
  await env.run().result;
  expect(env.requests).toHaveLength(1);

  writeFileSync(join(env.home, ".paws-tools", env.tool.sha256), "#!/bin/sh\necho changed\n");
  const third = env.run();
  const { run } = await third.result;
  expect(output(third.outputDirectory, run.toolReport!.output)).toBe("ok\n");
  expect(env.requests).toHaveLength(2);
});

test("a valid tool name cannot collide with the isolated home", async () => {
  const env = await scene("#!/bin/sh\necho ok\n");
  const { run } = await env.run({ name: "home" }).result;
  expect(run.toolReport).toMatchObject({ name: "home", exitCode: 0 });
});

test("a cached tool must still fit the current size limit", async () => {
  const env = await scene("#!/bin/sh\necho ok\n");
  expect((await env.run().result).run.toolReport?.exitCode).toBe(0);
  env.transport.limits.toolBytes = 8;
  const { run } = await env.run().result;
  expect(run.toolReport).toBeUndefined();
  expect(run.errorMessage).toContain("larger than 8 bytes");
  expect(run.toolFailure).toBe("size_limit");
});

test("two commands that need the same tool at once both get a complete file", async () => {
  const env = await scene("#!/bin/sh\necho ok\n");
  const results = await Promise.all([env.run().result, env.run().result]);
  expect(results.map(({ run }) => run.toolReport?.exitCode)).toEqual([0, 0]);
  expect(readdirSync(join(env.home, ".paws-tools"))).toEqual([env.tool.sha256]);
});

test("no credential from the worker reaches the tool", async () => {
  process.env[secret] = "fake-credential";
  const env = await scene("#!/bin/sh\nenv\n");
  const { result, outputDirectory } = env.run();
  const { run } = await result;
  const names = output(outputDirectory, run.toolReport!.output)
    .trim()
    .split("\n")
    .map((line) => line.split("=")[0]!);
  expect(names.filter((name) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(name)).sort()).toEqual([
    "HOME",
    "LANG",
    "PATH",
    "TMPDIR",
  ]);
});

test("a tool that can't be trusted or fetched is not run", async () => {
  const marker = join(tempHome(), "ran");
  const env = await scene(`#!/bin/sh\ntouch ${marker}\n`);
  const failure = async (change: Parameters<typeof env.run>[0] = {}) =>
    (await env.run(change).result).run;
  const working = env.transport.fetch;

  expect(await failure({ sha256: sha("other") })).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("does not match its checksum"),
    toolFailure: "checksum",
  });
  env.transport.fetch = async () => new Response("gone", { status: 404 });
  expect(await failure()).toMatchObject({
    errorMessage: expect.stringContaining("HTTP 404"),
    toolFailure: "download",
  });
  env.transport.fetch = async () => new Response("x".repeat(10_001));
  expect((await failure()).errorMessage).toContain("larger than 10000 bytes");
  env.transport.fetch = async () =>
    new Response(null, { status: 302, headers: { location: "http://tools.example/scan" } });
  expect((await failure()).errorMessage).toContain("must be plain HTTPS");
  env.transport.fetch = async () =>
    new Response(null, { status: 302, headers: { location: "https://tools.example/scan" } });
  expect((await failure()).errorMessage).toContain("redirects too often");
  env.transport.fetch = working;
  env.transport.resolve = async () => [...PUBLIC, { address: "10.0.0.1", family: 4 }];
  expect(await failure()).toMatchObject({
    errorMessage: expect.stringContaining("not on the public internet"),
    toolFailure: "download",
  });

  expect(existsSync(marker)).toBe(false);
  expect(readdirSync(join(env.home, ".paws-tools"))).toEqual([]);
});

test("a redirect is checked again before it is followed", async () => {
  const env = await scene("#!/bin/sh\necho ok\n");
  const final = env.transport.fetch;
  env.transport.fetch = async (url, init) =>
    url.pathname === "/scan"
      ? new Response(null, { status: 302, headers: { location: "https://files.example/x" } })
      : final(url, init);
  expect((await env.run().result).run.toolReport?.exitCode).toBe(0);
  expect(env.requests.map(({ host }) => host)).toEqual(["files.example"]);

  env.transport.resolve = async (host) =>
    host === "files.example" ? [{ address: "169.254.169.254", family: 4 }] : PUBLIC;
  const other = await env.run({ sha256: sha("other") }).result;
  expect(other.run.errorMessage).toContain("files.example is not on the public internet");
});

test("a tool over its time or output limit ends as failed", async () => {
  const slow = await scene("#!/bin/sh\nexec tail -f /dev/null\n");
  expect((await slow.run({ timeoutSeconds: 1 }).result).run).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("ran longer than 1 seconds"),
    toolFailure: "timed_out",
  });
  const loud = await scene("#!/bin/sh\nhead -c 1001 /dev/zero\n");
  const { run } = await loud.run().result;
  expect(run.errorMessage).toContain("wrote more than 1000 bytes");
  expect(run.toolFailure).toBe("size_limit");
  expect(run.toolReport).toBeUndefined();
});

test("cancelling the command stops the tool and leaves no report", async () => {
  const started = join(tempHome(), "started");
  const env = await scene(`#!/bin/sh\ntouch ${started}\nexec tail -f /dev/null\n`);
  const stop = new AbortController();
  const { result } = env.run({}, stop.signal);
  await waitFor(() => existsSync(started));
  stop.abort(new Error("cancelled"));
  const { run } = await result;
  expect(run.stopReason).toBe("error");
  expect(run.toolReport).toBeUndefined();
});

test("a tool command refuses an unsafe address, name or argument", async () => {
  const env = await scene("#!/bin/sh\n");
  const { command, result } = env.run();
  await result;
  for (const change of [
    { url: "http://tools.example/scan" },
    { name: "../scan" },
    { sha256: "abc" },
    { args: ["a\0b"] },
    { timeoutSeconds: 601 },
  ])
    expect(
      RunnerCommandSchema.safeParse({ ...command, tool: { ...command.tool, ...change } }).success,
    ).toBe(false);
});

test("isolated scanner drops stderr and refuses unprojected stdout before any artifact is written", async () => {
  const marker = "synthetic-scanner-secret";
  const sceneWith = async (script: string) => {
    const env = await scene(script, true);
    const { url, sha256 } = env.tool;
    const stage = {
      downloads: { x64: { url, sha256 }, arm64: { url, sha256 } },
      on: "head" as const,
      discardStderr: true,
      outputJsonFields: [{ name: "File", type: "string" as const }],
      trustedFiles: [{ path: "config", content: "fixture-config" }],
    };
    const { result, outputDirectory } = env.run({ stage, args: ["${toolDir}/config"] });
    return { env, run: (await result).run, outputDirectory };
  };
  const clean = await sceneWith(
    `#!/bin/sh\n[ "$(cat "$1")" = fixture-config ] || exit 7\n[ "$(cat file.txt)" = 'from the commit' ] || exit 8\ntouch file.txt 2>/dev/null && exit 9\nprintf '%s' '${marker}' >&2\nprintf '%s' '[{"File":"src/file.ts"}]'\n`,
  );
  const persisted = (directory: string) =>
    readdirSync(directory)
      .filter((path) => path === "events.jsonl" || path.endsWith(".bytes"))
      .map((path) => readFileSync(join(directory, path), "utf8"))
      .join("\n");
  expect(persisted(clean.outputDirectory)).not.toContain(marker);
  expect(JSON.stringify(clean.run)).not.toContain(marker);
  if (!clean.run.toolReport) {
    // Security: A runner without effective user/network namespaces must fail closed.
    expect(clean.run.stopReason).toBe("error");
    expect(clean.run.errorMessage).toContain("isolated environment");
    expect(clean.run.toolFailure).toBe("sandbox");
    return;
  }
  expect(clean.run.toolReport).toMatchObject({ exitCode: 0, stderrTail: "" });
  expect(output(clean.outputDirectory, clean.run.toolReport.output)).toBe(
    '[{"File":"src/file.ts"}]',
  );
  const unsafe = await sceneWith(
    `#!/bin/sh\nprintf '%s' '[{"File":"src/file.ts","Secret":"${marker}"}]'\nprintf '%s' '${marker}' >&2\n`,
  );
  expect(unsafe.run.toolReport).toBeUndefined();
  expect(unsafe.run.errorMessage).toContain("declared safe JSON rows");
  expect(unsafe.run.toolFailure).toBe("output_format");
  expect(persisted(unsafe.outputDirectory)).not.toContain(marker);
  expect(JSON.stringify(unsafe.run)).not.toContain(marker);
});

test("a stage tool cannot start on a shared runner", async () => {
  const env = await scene("#!/bin/sh\necho forbidden\n");
  const { url, sha256 } = env.tool;
  const { run } = await env.run({
    stage: { downloads: { x64: { url, sha256 }, arm64: { url, sha256 } }, on: "head" },
  }).result;
  expect(run.toolReport).toBeUndefined();
  expect(run.errorMessage).toContain("dedicated issue VM");
  expect(run.toolFailure).toBe("shared_runner");
  expect(env.requests).toEqual([]);
});
