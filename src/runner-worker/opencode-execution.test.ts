import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { EXECUTION_TAG_ENV } from "../process";
import { runnerSignInsLeft, RUNNER_ACCOUNT_HOMES } from "../runner-execution";
import { FULL, prepareOpenCodeExecution, SessionStorageFull } from "./opencode-execution";

const uid = process.getuid?.() ?? 0;
const check = test.skipIf(!uid || process.platform !== "linux" || !existsSync("/dev/shm"));
const owners = { agentUid: uid, agentGid: process.getgid?.() ?? 0, runnerUid: uid + 1 };
const id = "01J00000000000000000000002";
const second = "01J00000000000000000000003";
const roots: string[] = [];
function fixture() {
  const home = mkdtempSync("/dev/shm/paws-execution-");
  roots.push(home);
  const root = join(home, RUNNER_ACCOUNT_HOMES);
  mkdirSync(root, { mode: 0o700 });
  return { home, root };
}
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

check(
  "two fitting imports contend for a single peak and the second rechecks live usage",
  async () => {
    const { home } = fixture();
    let free = 256 * 1024 * 1024;
    const a = (await prepareOpenCodeExecution(home, owners, id, true, () => free))!;
    const b = (await prepareOpenCodeExecution(home, owners, second, true, () => free))!;
    expect(statSync(a.directory).mode & 0o7777).toBe(0o700);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const bytes = 80 * 1024 * 1024;
    const first = a.admit(bytes, async () => {
      entered.resolve();
      await finish.promise;
      free -= bytes;
    });
    await entered.promise;
    let imported = false;
    const next = b.admit(bytes, async () => {
      imported = true;
    });
    finish.resolve();
    await first;
    await expect(next).rejects.toBeInstanceOf(SessionStorageFull);
    expect(imported).toBe(false);
    b.finish();
    expect(existsSync(a.directory)).toBe(true);
    a.finish();
    await expect(prepareOpenCodeExecution(home, owners, id, true, () => 0)).rejects.toThrow(FULL);
  },
);

check("a surviving OpenCode process prevents cleanup, even after its worker dies", async () => {
  const { home, root } = fixture();
  const dir = join(root, `.opencode-99999999-1-0000000000000000-${id}-abcdef`);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "secret"), "held");
  chmodSync(dir, 0);
  expect(runnerSignInsLeft(home)).toEqual([dir.split("/").at(-1)!]);
  await expect(
    prepareOpenCodeExecution(home, { ...owners, runnerUid: uid }, second, false),
  ).rejects.toThrow("Only paws-agent");
  const survivor = Bun.spawn(["/bin/sleep", "90"], {
    env: { [EXECUTION_TAG_ENV]: "0000000000000000/" + id },
  });
  try {
    await prepareOpenCodeExecution(home, owners, second, false);
    expect(existsSync(dir)).toBe(true);
  } finally {
    survivor.kill(9);
    await survivor.exited;
  }
  await expect(prepareOpenCodeExecution(home, owners, second, false)).rejects.toThrow();
  chmodSync(dir, 0o700);
  await prepareOpenCodeExecution(home, owners, second, false);
  expect(readdirSync(root)).toEqual([]);
});

for (const boundary of ["prepare", "import", "agent", "export", "handoff"])
  check(
    `SIGKILL at ${boundary} releases locks and cleanup removes only the dead execution`,
    async () => {
      const { home, root } = fixture();
      const live = (await prepareOpenCodeExecution(home, owners, second, true))!;
      const module = new URL("./opencode-execution.ts", import.meta.url).pathname;
      const program = `import {prepareOpenCodeExecution} from "${module}";
 const job=await prepareOpenCodeExecution("${home}",${JSON.stringify(owners)},"${id}",true);
 const pause=async(step)=>{
   if(step!=="${boundary}")return;
   console.log("ready");setInterval(()=>{},60000);await new Promise(()=>{});
 };
 await pause("prepare");
 await job.admit(1,async()=>{await Bun.write(job.env.OPENCODE_DB,"synthetic");await pause("import");});
 await Bun.write(job.env.OPENCODE_DB+"-wal","private");
 await pause("agent");
 job.clean();
 await pause("export");
 await Bun.write(job.env.OPENCODE_DB+"-journal","temporary");
 await pause("handoff");`;
      const worker = Bun.spawn([process.execPath, "-e", program], { stdout: "pipe" });
      try {
        expect(new TextDecoder().decode((await worker.stdout.getReader().read()).value)).toBe(
          "ready\n",
        );
        expect(readdirSync(root)).toHaveLength(2);
      } finally {
        worker.kill(9);
        await worker.exited;
      }
      await prepareOpenCodeExecution(home, owners, second, false);
      expect(readdirSync(root)).toHaveLength(1);
      live.finish();
    },
  );
