import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/acp";
import { publishRunnerJob, readRunnerJobInputs, type RunnerJob } from "../src/runner-execution";
import { executeRunnerCommand } from "../src/runner-worker";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

for (const installs of [false, true])
  test(`a run whose runtime install ${installs ? "succeeds runs the agent" : "fails ends with the install message"}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-runtime-install-"));
    try {
      const source = join(root, "source");
      const workRoot = join(root, "work");
      const outputDirectory = join(root, "output");
      const home = join(root, "home");
      for (const path of [source, home, workRoot, outputDirectory])
        mkdirSync(path, { recursive: true });
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      await git(["init", "-b", "main", source]);
      writeFileSync(join(source, "readme.txt"), "acme");
      await git(["-C", source, "add", "."]);
      await git(["-C", source, "commit", "-m", "initial"], { env });
      const baseSha = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
      const repositoryBundle = join(root, "source.bundle");
      await git(["-C", source, "bundle", "create", repositoryBundle, "--all"]);
      chmodSync(repositoryBundle, 0o600);
      const job: RunnerJob = {
        executionId: "01J00000000000000000000004",
        command: {
          type: "run",
          id: "cmd",
          runnerId: "runner",
          workspaceId: "workspace",
          runId: "run",
          itemId: "item",
          generation: 1,
          issuedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          profile: { agent: "claude", model: "fixture-model" },
          account: RUNNER_ACCOUNT,
          repository: {
            owner: "acme",
            repo: "repo",
            remoteUrl: "https://github.com/acme/repo.git",
            baseSha,
          },
          prompt: "Implement",
          checkpointBot: { appId: "99", login: "paws-test[bot]", id: 88 },
          runtimes: [{ tool: "xcodegen", version: "2.49.0" }],
        },
      };
      const spool = {
        root: join(root, "spool"),
        runnerUid: process.getuid!(),
        agentGid: process.getgid!(),
      };
      mkdirSync(spool.root);
      chmodSync(spool.root, 0o750);
      signInRunnerAccount(home, "claude");
      publishRunnerJob(spool, job, { repositoryBundle });
      const runtime = join(root, "runtime");
      mkdirSync(join(runtime, "bin"), { recursive: true });
      const mise = join(root, "mise");
      writeFileSync(
        mise,
        installs
          ? `#!/bin/sh\nif [ "$1" = where ]; then printf '%s' '${runtime}'; elif [ "$1" = bin-paths ]; then echo '${runtime}/bin'; fi\n`
          : "#!/bin/sh\necho 'xcodegen@2.49.0 is not available' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      const script = join(root, "script.json");
      writeFileSync(
        script,
        JSON.stringify({
          model: "fixture-model",
          steps: [{ type: "end", stopReason: "end_turn" }],
        }),
      );
      const trace = join(root, "trace.json");
      const fake = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
      const result = await executeRunnerCommand({
        job,
        repositoryBundle,
        inputs: readRunnerJobInputs(spool, job.executionId),
        outputDirectory,
        workRoot,
        home,
        resultsGid: process.getgid!(),
        mise: { path: mise },
        launch: { command: process.execPath, args: [fake, trace, script], env: { PATH: "" } },
      });
      expect(JSON.parse(readFileSync(join(outputDirectory, "result.json"), "utf8"))).toEqual(
        result,
      );
      expect(existsSync(trace)).toBe(installs);
      if (installs) {
        expect(result.run.stopReason).toBe("end_turn");
        expect(result.run.errorMessage).toBeUndefined();
        return;
      }
      expect(result.run).toEqual({
        role: "implementer",
        stopReason: "error",
        errorMessage:
          "Paws could not install the runtime xcodegen@2.49.0: mise exited with code 1: xcodegen@2.49.0 is not available",
        cancelled: false,
        timedOut: false,
        authRequired: false,
        agentExited: true,
      });
      expect(readFileSync(join(outputDirectory, "phase.txt"), "utf8")).toBe("mise");
      expect(result.candidateSha).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
