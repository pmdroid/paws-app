import { MOVED_PLUGINS } from "../src/plugins";
import { mkdtempSync, copyFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { openLocalPaws } from "../test/local-paws";
const installer = readFileSync(resolve(import.meta.dir, "../deploy/linux/install.sh"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "paws-binary-"));
const binary = join(dir, "paws");
copyFileSync(resolve(process.argv[2] ?? "dist/paws-x64"), binary);
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PAWS_"))),
  PAWS_HOME: join(dir, "home"),
  PAWS_PORT: "18787",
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
  server = Bun.spawn([binary, "setup"], {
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
  const link = join(env.PAWS_HOME, "first-run.link");
  for (let attempt = 0; attempt < 120 && !(await Bun.file(link).exists()); attempt++) {
    if (server.exitCode !== null) throw new Error(await Bun.file(join(dir, "stderr")).text());
    await Bun.sleep(250);
  }
  const setup = new URL((await run(["setup-link"])).trim());
  const capability = setup.hash.slice(1);
  setup.hash = "";
  if (setup.origin !== "http://127.0.0.1:18788" || !capability)
    throw new Error("Missing loopback setup link");
  if (!(await fetch(setup)).ok || !(await fetch(setup + "/assets/start.js")).ok)
    throw new Error("Missing setup assets");
  if ((await fetch(setup.origin + "/api/auth/session")).ok)
    throw new Error("Dashboard opened before setup");
  const headers: Record<string, string> = {
    origin: setup.origin,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
  const post = (path: string, input: unknown) =>
    fetch(setup + "/" + path, { method: "POST", headers, body: JSON.stringify(input) });
  const exchanged = await post("exchange", { capability });
  if (!exchanged.ok) throw new Error("Setup session was refused");
  headers.cookie = exchanged.headers.get("set-cookie")!.split(";")[0]!;
  if ((await post("exchange", { capability })).status !== 403)
    throw new Error("Setup link was reused");
  const status = (await (await fetch(setup + "/status", { headers })).json()) as {
    csrf: string;
    revision: number;
  };
  headers["x-paws-csrf"] = status.csrf;
  const validated = await post("validate", {
    expectedRevision: status.revision,
    settings: { access: "local", preset: "local" },
  });
  if (!validated.ok) throw new Error("Local workspace failed validation");
  const { revision, operationId } = (await validated.json()) as {
    revision: number;
    operationId: string;
  };
  if ((await post("apply", { expectedRevision: revision, operationId })).status !== 202)
    throw new Error("Setup did not start");
  await starts(1);
  const result = (await (
    await fetch(setup + "/operations/" + operationId, { headers })
  ).json()) as { phase: string };
  if (result.phase !== "applied") throw new Error("Setup did not hand off to the dashboard");
  if ((await Bun.file(join(dir, "stdout")).text()).includes(capability))
    throw new Error("Leaked a setup link in the service log");
  await Bun.sleep(500);
  if (
    await fetch(setup).then(
      () => true,
      () => false,
    )
  )
    throw new Error("Bootstrap listener stayed open");
  if ((await fetch("http://127.0.0.1:18787/dashboard")).status !== 200)
    throw new Error("Dashboard did not start");
  const paws = await openLocalPaws({ port: 18787 });
  const details = (await (await paws.request("/api/auth/session")).json()) as {
    onboarding: { resumeAt: string };
  };
  if (details.onboarding?.resumeAt !== "agents") throw new Error("Local setup lost progress");
  const route = "/api/settings/plugin-packages";
  const catalog = (await (await paws.request(route)).json()) as {
    moved: { package: string; source: string | null }[];
    available: {
      package: string;
      id: string;
      kind: string;
      source: string | null;
      providers?: { id: string; source: string | null }[];
    }[];
  };
  const offered = [...catalog.available, ...catalog.moved];
  for (const entry of MOVED_PLUGINS) {
    const plugin = offered.find((p) => p.package === entry.package);
    if (!plugin?.source) throw new Error("Missing setup package: " + entry.package);
  }
  const agent = catalog.available.find((p) => p.kind === "agent-provider" && p.source === "clone");
  if (agent) {
    const provider = agent.providers?.find((p) => p.source === "clone");
    if (!provider) throw new Error("No bundled inference provider");
    const install = await paws.request(route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ package: agent.package, source: agent.source, provider: provider.id }),
    });
    if (!install.ok) throw new Error("Offline installation failed: " + (await install.text()));
  }
  const pressed = await paws.request("/api/settings/restart", { method: "POST" });
  if (pressed.status !== 202) throw new Error(`Restart was refused: ${await pressed.text()}`);
  await starts(2);
  if ((await fetch("http://127.0.0.1:18787/dashboard")).status !== 200)
    throw new Error("Dashboard did not come back after a restart");
  if (agent) {
    const ready = await openLocalPaws({ port: 18787 });
    const active = (await (await ready.request("/api/agents")).json()) as {
      agents: { id: string }[];
    };
    if (!active.agents.some((a) => a.id === agent.id))
      throw new Error("Bundled agent missing after restart");
  }
  server.kill("SIGTERM");
  if ((await server.exited) !== 0) throw new Error("Paws did not stop after a restart");
} finally {
  server?.kill();
  if (server) await server.exited;
  rmSync(dir, { recursive: true, force: true });
}
