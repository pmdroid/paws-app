const providers = new Map([
  ["fake", "remote-exec, four key states, disappearance, capability mismatch"],
  ["exe-dev", "remote-exec, lost HTTP reply"],
  ["boat", "remote-exec, snapshots, inbound policy"],
  ["hetzner", "first-boot, stale enrollment, firewall, retry identity"],
]);
const host = [
  "issue-vm-enrollment",
  "issue-vm-lifecycle",
  "issue-vm-provider-progress",
  "issue-vm-start-wait",
  "issue-vm-hetzner-runtime",
  "vm-provider-hosted-checks",
];
const args = process.argv.slice(2);
const selected = args[0];
if (args.length > 1 || (selected && selected !== "--list" && !providers.has(selected))) {
  console.error("Usage: bun run verify:vm-contract [--list|fake|exe-dev|boat|hetzner]");
  process.exit(2);
}
for (const [name, cases] of providers) {
  if (selected === "--list") {
    console.log(
      `${name}: settings, capabilities, key facts, rejected key, quota, lifecycle, reconciliation, ${cases}`,
    );
    continue;
  }
  if (selected && name !== selected) continue;
  run(name, [`vm-provider-${name}`]);
}
if (!selected) run("host", host);

function run(name: string, suites: string[]) {
  console.log(`Checking VM contract / ${name}`);
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "test",
      "--timeout=40000",
      ...suites.map((s) => `./test/${s}.test.ts`),
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (result.exitCode !== 0) {
    console.error(`VM contract failed for ${name}. See the failed case above.`);
    process.exit(result.exitCode || 1);
  }
}
