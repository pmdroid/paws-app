import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { throwawayEnvironment } from "../scripts/throwaway-environment";

test("verify-proof runs eight scenarios four at a time and reports a failing bundle", async () => {
  const { root, home, env } = throwawayEnvironment();
  try {
    const scripts = join(home, "scripts");
    const proofs = join(home, "test/proofs");
    const evidence = join(home, "evidence");
    mkdirSync(scripts);
    mkdirSync(proofs, { recursive: true });
    for (const script of ["verify-proof.ts", "throwaway-environment.ts"]) {
      copyFileSync(join(import.meta.dir, "../scripts", script), join(scripts, script));
    }
    const names = Array.from({ length: 8 }, (_, index) => `scenario-${index}`);
    for (const name of names) writeFileSync(join(proofs, `${name}.ts`), "");
    writeFileSync(
      join(scripts, "run-proof.ts"),
      `
      import { setTimeout as delay } from "node:timers/promises";
      const name = process.argv[2];
      const started = Date.now();
      console.log(name + " stdout");
      await delay(2000);
      console.error(name + " stderr");
      const bundle = process.env.PAWS_EVIDENCE_DIR + "/proof-" + name;
      const passed = name !== "scenario-0";
      await Bun.write(bundle + ".md", name);
      await Bun.write(bundle + ".json", JSON.stringify({
        started, finished: Date.now(),
        assertions: [{ name: "fixture assertion", passed, observed: name }],
      }));
      process.exitCode = passed ? 0 : 1;
    `,
    );

    const start = performance.now();
    const { stdout, stderr, exitCode } = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(scripts, "verify-proof.ts")],
      { cwd: home, env: { ...env, PAWS_PROOF_CONCURRENCY: "4", PAWS_EVIDENCE_DIR: evidence } },
    );
    expect(performance.now() - start).toBeLessThan(8000);
    expect(exitCode).toBe(1);
    expect(stderr.toString().trim()).toBe('FAIL scenario-0\n  fixture assertion: "scenario-0"');
    const events = [];
    for (const name of names) {
      const bundle = join(evidence, `proof-${name}`);
      expect(await Bun.file(`${bundle}.md`).text()).toBe(name);
      const { started, finished } = (await Bun.file(`${bundle}.json`).json()) as {
        started: number;
        finished: number;
      };
      events.push({ time: started, change: 1 }, { time: finished, change: -1 });
      expect(stdout.toString()).toContain(`\n${name} stdout\n${name} stderr\n${name}\n`);
    }
    events.sort((a, b) => a.time - b.time || a.change - b.change);
    let running = 0;
    let peak = 0;
    for (const { change } of events) {
      running += change;
      peak = Math.max(peak, running);
    }
    expect(peak).toBe(4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
