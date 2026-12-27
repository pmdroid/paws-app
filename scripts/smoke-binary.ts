import { mkdtempSync, copyFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { openLocalPaws } from "../test/local-paws";
const installer = readFileSync(resolve(import.meta.dir, "../deploy/linux/install.sh"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "paws-binary-"));
const binary = join(dir, "paws");
copyFileSync(resolve(process.argv[2] ?? "dist/paws-x64"), binary);
const env = {
  ...process.env,
  PAWS_HOME: join(dir, "home"),
  PAWS_PORT: "18787",
  PAWS_SIGN_IN: "local",
};
const run = async (args: string[]) => {
  const child = Bun.spawn([binary, ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code) throw new Error(`${args}: ${err}`);
  return out;
};
let server: ReturnType<typeof Bun.spawn> | undefined;
try {
  if (!(await run(["--version"])).trim()) throw new Error("Missing version");
  const embeddedInstaller = [
    ...new Bun.Glob("cache/assets/*/deploy/linux/install.sh").scanSync({
      cwd: env.PAWS_HOME,
      absolute: true,
    }),
  ];
  if (embeddedInstaller.length !== 1 || readFileSync(embeddedInstaller[0]!, "utf8") !== installer)
    throw new Error("Compiled runner installer is missing or differs from the release script");
  server = Bun.spawn([binary], {
    cwd: dir,
    env,
    stdout: Bun.file(join(dir, "stdout")),
    stderr: Bun.file(join(dir, "stderr")),
  });
  const starts = async (times: number) => {
    const said = () => Bun.file(join(dir, "stdout")).text();
    for (let attempt = 0; attempt < 120; attempt++) {
      if ((await said()).split("paws ready").length > times) return;
      if (server!.exitCode !== null) throw new Error(await Bun.file(join(dir, "stderr")).text());
      await Bun.sleep(500);
    }
    throw new Error(`Paws did not start ${times} times: ${await said()}`);
  };
  await starts(1);
  if ((await fetch("http://127.0.0.1:18787/dashboard")).status !== 200)
    throw new Error("Dashboard did not start");
  const paws = await openLocalPaws({ port: 18787 });
  const pressed = await paws.request("/api/settings/restart", { method: "POST" });
  if (pressed.status !== 202) throw new Error(`Restart was refused: ${await pressed.text()}`);
  await starts(2);
  if ((await fetch("http://127.0.0.1:18787/dashboard")).status !== 200)
    throw new Error("Dashboard did not come back after a restart");
  server.kill("SIGTERM");
  if ((await server.exited) !== 0) throw new Error("Paws did not stop after a restart");
} finally {
  server?.kill();
  if (server) await server.exited;
  rmSync(dir, { recursive: true, force: true });
}
