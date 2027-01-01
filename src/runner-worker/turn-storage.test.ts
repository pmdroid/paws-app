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
import {
  listExecutionProcesses,
  runnerSignInsLeft,
  RUNNER_ACCOUNT_HOMES,
} from "../runner-execution";
import { fullMessage, prepareTurnStorage, SessionStorageFull } from "./turn-storage";
import { withoutTurnTag } from "../../test/no-turn-tag";

withoutTurnTag();

const uid = process.getuid?.() ?? 0;
const check = test.skipIf(!uid || process.platform !== "linux" || !existsSync("/dev/shm"));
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
    const a = (await prepareTurnStorage(home, "opencode", id, true, () => free))!;
    const b = (await prepareTurnStorage(home, "opencode", second, true, () => free))!;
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
    await expect(prepareTurnStorage(home, "opencode", id, true, () => 0)).rejects.toThrow(
      fullMessage("OpenCode"),
    );
  },
);

check("a surviving OpenCode process prevents cleanup, even after its worker dies", async () => {
  const { home, root } = fixture();
  const dir = join(root, `.opencode-99999999-1-0000000000000000-${id}-abcdef`);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "secret"), "held");
  chmodSync(dir, 0);
  expect(runnerSignInsLeft(home)).toEqual([dir.split("/").at(-1)!]);
  const survivor = Bun.spawn(["/bin/sleep", "90"], {
    env: { [EXECUTION_TAG_ENV]: "0000000000000000/" + id },
  });
  try {
    while (!listExecutionProcesses("0000000000000000").length) await Bun.sleep(1);
    await prepareTurnStorage(home, "opencode", second, false);
    expect(existsSync(dir)).toBe(true);
  } finally {
    survivor.kill(9);
    await survivor.exited;
  }
  await expect(prepareTurnStorage(home, "opencode", second, false)).rejects.toThrow();
  chmodSync(dir, 0o700);
  await prepareTurnStorage(home, "opencode", second, false);
  expect(readdirSync(root)).toEqual([]);
});

for (const boundary of ["prepare", "import", "agent", "export", "handoff"])
  check(
    `SIGKILL at ${boundary} releases locks and cleanup removes only the dead execution`,
    async () => {
      const { home, root } = fixture();
      const live = (await prepareTurnStorage(home, "opencode", second, true))!;
      const module = new URL("./turn-storage.ts", import.meta.url).pathname;
      const program = `import {prepareTurnStorage} from "${module}";
 const job=await prepareTurnStorage("${home}","opencode","${id}",true);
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
      const worker = Bun.spawn([process.execPath, "-e", program], {
        env: process.env,
        stdout: "pipe",
      });
      try {
        expect(new TextDecoder().decode((await worker.stdout.getReader().read()).value)).toBe(
          "ready\n",
        );
        expect(readdirSync(root)).toHaveLength(2);
      } finally {
        worker.kill(9);
        await worker.exited;
      }
      await prepareTurnStorage(home, "opencode", second, false);
      expect(readdirSync(root)).toHaveLength(1);
      live.finish();
    },
  );
