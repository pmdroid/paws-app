import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const SRC = new URL("../src/", import.meta.url).pathname;
const TEST_HELPERS = new URL("./", import.meta.url).pathname;

const MODULES = [
  "assets",
  "webhook-body",
  "journal",
  "onboarding",
  "worktree-checkout",
  "config",
  "credentials",
  "slack",
  "core",
  "db",
  "linear",
  "intake",
  "execution-controls",
  "scheduler",
  "finding-groups",
  "improvements",
  "acp",
  "closeout",
  "closeout-spec",
  "github",
  "merge",
  "runner-repository-access",
  "runner-repository-commands",
  "questions",
  "decisions",
  "server",
  "settings",
  "dashboard",
  "host",
  "host-operation",
  "loop",
  "doctor",
  "install",
  "installer",
  "deployment",
  "auth",
  "runner-protocol",
  "runner-execution",
  "runner-repositories",
  "process",
  "runner-worker",
  "runner-cli",
  "runner-failure",
  "runner-answers",
  "workspace",
  "runner-identity",
  "runner-control",
  "runner-daemon",
  "runner-work",
  "runner-backend",
  "runner-placement",
  "runner-results",
  "runner-health",
  "runner-models",
  "runner-helpers",
  "runner-runtime",
  "runner-health-runtime",
  "runner-retro-runtime",
  "runner-journal",
  "runner-coordinator",
  "runner-transcripts",
  "runner-transcript-config",
  "agent-sessions",
  "run-files",
  "runner-artifacts",
  "runner-inputs",
  "evidence",
  "skills",
  "runtimes",
  "runner-mise",
  "agent-auth",
  "agent-catalog",
  "agent-updates",
  "provisioning",
  "member-vm",
  "issue-vm",
  "infra-costs",
  "cost-export",
  "vm-hosts",
  "vm-provider-checks",
  "repository-config",
  "review-score",
  "finding-issues",
  "live-preview",
  "dashboard-links",
  "retros",
  "project-context",
  "notebook",
  "storage-usage",
  "storage-cleanup",
  "runner-host-metrics",
  "metrics",
  "alerts",
  "costs",
  "telemetry",
  "mcp-servers",
  "connections",
  "slack-model",
  "shared-storage",
  "tool-grants",
  "tool-registry",
  "sentry",
] as const;

type ModuleName = (typeof MODULES)[number];

/** Who may import whose public index. Enforced so parallel issues stay in their directory. */
const ALLOWED: Record<ModuleName | "root", readonly (ModuleName | "root")[]> = {
  root: MODULES,
  "webhook-body": [],
  journal: ["core"],
  onboarding: [
    "webhook-body",
    "journal",
    "config",
    "credentials",
    "db",
    "linear",
    "workspace",
    "dashboard",
    "dashboard-links",
  ],
  "worktree-checkout": ["journal"],
  config: ["journal", "core", "credentials", "worktree-checkout"],
  credentials: ["journal", "db"],
  connections: ["core", "credentials", "db"],
  "slack-model": ["credentials", "db", "project-context", "runner-protocol"],
  "tool-grants": ["connections", "core", "db"],
  "tool-registry": ["connections", "journal", "runner-protocol", "tool-grants"],
  sentry: [
    "connections",
    "dashboard-links",
    "db",
    "journal",
    "tool-grants",
    "tool-registry",
    "webhook-body",
    "workspace",
  ],
  slack: [
    "repository-config",
    "journal",
    "config",
    "credentials",
    "db",
    "webhook-body",
    "workspace",
    "dashboard-links",
    "project-context",
    "github",
    "improvements",
    "questions",
    "notebook",
    "mcp-servers",
  ],
  core: [],
  "host-operation": [],
  assets: [],
  db: ["assets", "journal", "core", "runner-protocol", "dashboard-links", "host-operation"],
  linear: ["journal", "core", "credentials", "db", "webhook-body", "metrics"],
  intake: ["journal", "core", "db", "linear", "dashboard-links", "runner-placement"],
  "execution-controls": ["journal", "core", "db", "workspace"],
  scheduler: ["journal", "core", "db", "intake", "runner-placement"],
  "finding-groups": ["db", "linear"],
  improvements: ["db", "journal", "workspace"],
  acp: [
    "assets",
    "journal",
    "core",
    "config",
    "process",
    "worktree-checkout",
    "closeout-spec",
    "runner-protocol",
  ],
  closeout: ["journal", "core", "closeout-spec", "metrics", "dashboard-links"],
  "closeout-spec": ["journal", "core", "repository-config", "worktree-checkout", "runner-protocol"],
  github: ["journal", "core", "process", "webhook-body", "host-operation", "metrics"],
  merge: ["journal", "core", "db", "github", "questions", "closeout-spec"],
  questions: ["core", "db", "workspace"],
  decisions: ["db", "scheduler"],
  dashboard: ["assets", "db", "core", "dashboard-links", "issue-vm"],
  evidence: ["journal", "db", "run-files", "core"],
  "finding-issues": [
    "journal",
    "db",
    "linear",
    "dashboard",
    "workspace",
    "closeout",
    "dashboard-links",
  ],
  server: [
    "sentry",
    "credentials",
    "issue-vm",
    "infra-costs",
    "cost-export",
    "doctor",
    "journal",
    "runner-placement",
    "runner-protocol",
    "evidence",
    "slack",
    "config",
    "linear",
    "github",
    "dashboard",
    "auth",
    "settings",
    "skills",
    "db",
    "workspace",
    "deployment",
    "dashboard-links",
    "notebook",
    "vm-hosts",
    "metrics",
    "alerts",
    "costs",
  ],
  settings: [
    "connections",
    "slack-model",
    "alerts",
    "slack",
    "agent-catalog",
    "runner-placement",
    "repository-config",
    "acp",
    "metrics",
    "closeout-spec",
    "journal",
    "config",
    "credentials",
    "core",
    "db",
    "skills",
    "workspace",
    "worktree-checkout",
    "runner-transcript-config",
    "runner-protocol",
    "telemetry",
    "mcp-servers",
  ],
  "mcp-servers": [
    "config",
    "connections",
    "credentials",
    "db",
    "journal",
    "runner-protocol",
    "tool-grants",
    "tool-registry",
  ],
  skills: ["journal", "core", "db", "runner-protocol", "run-files"],
  runtimes: ["journal"],
  "live-preview": ["journal", "runner-protocol"],
  "dashboard-links": [],
  "storage-usage": ["config", "db", "journal", "runner-protocol", "webhook-body"],
  "storage-cleanup": [
    "config",
    "db",
    "journal",
    "runner-protocol",
    "storage-usage",
    "webhook-body",
  ],
  "runner-host-metrics": ["db", "metrics", "runner-protocol", "webhook-body"],
  metrics: ["db"],
  telemetry: ["config", "credentials", "db", "journal", "metrics"],
  "project-context": [],
  notebook: ["db", "improvements", "project-context"],
  retros: [
    "journal",
    "db",
    "runner-models",
    "runner-placement",
    "runner-protocol",
    "runner-work",
    "workspace",
    "improvements",
    "closeout-spec",
    "run-files",
  ],
  "agent-catalog": ["journal", "db"],
  "agent-updates": ["agent-catalog", "core", "db", "settings"],
  host: ["journal", "core", "db", "host-operation"],
  loop: [
    "issue-vm",
    "runner-placement",
    "repository-config",
    "runner-models",
    "journal",
    "project-context",
    "workspace",
    "decisions",
    "worktree-checkout",
    "core",
    "db",
    "linear",
    "intake",
    "scheduler",
    "acp",
    "closeout",
    "closeout-spec",
    "github",
    "merge",
    "questions",
    "config",
    "runtimes",
    "dashboard-links",
    "evidence",
    "slack",
    "improvements",
    "notebook",
    "credentials",
    "runner-protocol",
    "metrics",
    "mcp-servers",
    "run-files",
  ],
  doctor: [
    "onboarding",
    "journal",
    "credentials",
    "config",
    "db",
    "acp",
    "linear",
    "github",
    "install",
    "auth",
    "closeout-spec",
    "repository-config",
    "slack",
  ],
  install: ["journal", "acp", "config"],
  installer: ["config", "onboarding"],
  deployment: ["config"],
  // setup is the wizard. It is allowed to import install (and comments) through index.ts.
  auth: ["journal", "config", "github", "credentials", "core", "db"],
  workspace: ["journal", "credentials", "db", "linear", "decisions", "dashboard-links", "core"],
  "runner-identity": ["journal", "credentials", "runner-protocol"],
  "runner-repository-access": [
    "journal",
    "github",
    "runner-work",
    "runner-repository-commands",
    "runner-protocol",
    "webhook-body",
  ],
  "runner-repository-commands": ["journal", "db", "runner-protocol", "workspace", "webhook-body"],
  "shared-storage": ["config", "credentials", "run-files", "runner-transcript-config"],
  "runner-transcript-config": [
    "config",
    "journal",
    "credentials",
    "runner-transcripts",
    "agent-sessions",
    "db",
    "run-files",
  ],
  "runner-transcripts": ["db", "runner-work", "run-files"],
  "agent-sessions": ["journal", "db", "runner-work", "run-files"],
  "run-files": ["journal", "credentials", "db", "runner-work"],
  "runner-inputs": ["journal", "runner-protocol", "runner-work", "run-files", "webhook-body"],
  "runner-artifacts": [
    "journal",
    "acp",
    "db",
    "runner-protocol",
    "runner-work",
    "run-files",
    "webhook-body",
  ],
  "runner-protocol": ["journal"],
  "runner-execution": ["journal", "runner-protocol", "process"],
  "runner-repositories": ["journal", "github", "runner-protocol", "core"],
  process: ["assets", "journal"],
  "runner-failure": ["core", "journal", "runner-daemon"],
  "agent-auth": ["core", "credentials", "db", "install", "runner-placement", "runner-protocol"],
  "runner-cli": [
    "agent-auth",
    "acp",
    "runner-protocol",
    "runner-failure",
    "journal",
    "runner-daemon",
    "runner-execution",
    "runner-worker",
    "runner-runtime",
    "runner-health-runtime",
    "runner-retro-runtime",
    "storage-cleanup",
    "storage-usage",
  ],
  "runner-worker": [
    "runner-failure",
    "github",
    "runner-repositories",
    "runtimes",
    "journal",
    "live-preview",
    "closeout-spec",
    "worktree-checkout",
    "acp",
    "runner-execution",
    "runner-answers",
    "install",
    "runner-protocol",
    "runner-mise",
    "agent-sessions",
  ],
  "runner-mise": ["journal"],
  "runner-answers": ["journal", "runner-execution"],
  "runner-control": [
    "journal",
    "db",
    "workspace",
    "runner-identity",
    "runner-protocol",
    "runner-placement",
    "agent-catalog",
    "vm-hosts",
    "webhook-body",
  ],
  "runner-daemon": [
    "runner-journal",
    "journal",
    "db",
    "credentials",
    "runner-identity",
    "runner-protocol",
    "runner-transcripts",
    "agent-sessions",
  ],
  "runner-work": [
    "run-files",
    "skills",
    "evidence",
    "journal",
    "core",
    "credentials",
    "db",
    "workspace",
    "runner-protocol",
    "questions",
    "runner-repository-commands",
    "webhook-body",
  ],
  "runner-placement": [
    "journal",
    "core",
    "db",
    "linear",
    "runner-protocol",
    "workspace",
    "webhook-body",
  ],
  "runner-backend": [
    "repository-config",
    "scheduler",
    "finding-groups",
    "github",
    "improvements",
    "journal",
    "core",
    "config",
    "runner-placement",
    "runner-inputs",
    "runner-transcripts",
    "runner-helpers",
    "db",
    "acp",
    "runner-work",
    "runner-results",
    "runner-health",
    "runner-artifacts",
    "runner-protocol",
    "workspace",
  ],
  "runner-results": ["journal", "db", "metrics", "runner-work", "runner-protocol", "webhook-body"],
  "runner-journal": ["db", "runner-protocol", "host-operation", "core"],
  "runner-helpers": [
    "journal",
    "db",
    "metrics",
    "runner-protocol",
    "runner-work",
    "workspace",
    "webhook-body",
  ],
  "runner-runtime": [
    "journal",
    "acp",
    "runner-transcripts",
    "runner-artifacts",
    "runner-daemon",
    "runner-execution",
    "runner-answers",
    "runner-repositories",
    "runner-protocol",
    "runner-journal",
    "github",
    "agent-sessions",
  ],
  "runner-health": ["journal", "db", "workspace", "runner-work", "runner-protocol", "webhook-body"],
  "runner-health-runtime": [
    "acp",
    "github",
    "runner-journal",
    "journal",
    "runner-answers",
    "db",
    "runner-daemon",
    "runner-execution",
    "runner-protocol",
    "core",
  ],
  "runner-retro-runtime": [
    "runner-answers",
    "runner-journal",
    "journal",
    "db",
    "runner-daemon",
    "runner-execution",
    "runner-protocol",
    "runner-worker",
    "core",
  ],
  "runner-coordinator": [
    "config",
    "journal",
    "db",
    "runner-repository-commands",
    "runner-models",
    "runner-inputs",
    "runner-helpers",
    "github",
    "runner-repository-access",
    "runner-artifacts",
    "runner-transcripts",
    "agent-sessions",
    "run-files",
    "credentials",
    "runner-control",
    "runner-identity",
    "runner-work",
    "runner-results",
    "runner-health",
    "runner-protocol",
    "workspace",
  ],
  "runner-models": [
    "config",
    "credentials",
    "repository-config",
    "journal",
    "db",
    "runner-work",
    "runner-protocol",
    "runner-placement",
  ],
  provisioning: ["journal", "config"],
  "member-vm": ["journal", "config", "db", "provisioning", "vm-provider-checks", "workspace"],
  "infra-costs": ["db", "issue-vm", "settings", "workspace"],
  "cost-export": ["core", "credentials", "db", "journal", "settings", "workspace"],
  "issue-vm": [
    "runner-placement",
    "runner-protocol",
    "config",
    "db",
    "intake",
    "journal",
    "provisioning",
    "repository-config",
    "settings",
    "vm-hosts",
    "workspace",
  ],
  "vm-hosts": ["db", "journal", "webhook-body", "workspace"],
  costs: ["db", "runner-protocol", "workspace"],
  "vm-provider-checks": ["config", "db", "journal", "provisioning"],
  "repository-config": ["closeout-spec", "config", "core"],
  "review-score": ["db"],
  alerts: ["core", "dashboard-links", "db", "metrics", "runner-protocol", "slack", "telemetry"],
};

describe("module boundaries", () => {
  test("core imports no Node built-ins, because the dashboard bundle includes it", () => {
    const nodeImports = walk(join(SRC, "core"))
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => /from\s+"node:|require\(\s*"node:/.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file));
    expect(nodeImports).toEqual([]);
  });

  test("every module has an index and only imports allowed public APIs", () => {
    for (const name of MODULES) {
      expect(statSync(join(SRC, name, "index.ts")).isFile()).toBe(true);
    }
    const violations: string[] = [];
    for (const file of walk(SRC)) {
      if (!file.endsWith(".ts")) continue;
      const importer = moduleOf(file);
      const text = readFileSync(file, "utf8");
      for (const spec of imports(text)) {
        if (!spec.startsWith(".")) continue;
        const resolved = resolve(dirname(file), spec);
        if (file.endsWith(".test.ts") && resolved.startsWith(TEST_HELPERS)) continue;
        const target = moduleOf(resolved);
        if (target === importer) continue;
        const rel = relative(SRC, resolved);
        if (!isPublicApi(rel)) {
          violations.push(`${relative(SRC, file)} imports ${spec} (deep)`);
          continue;
        }
        const allowed = ALLOWED[importer];
        if (!allowed.includes(target as ModuleName)) {
          violations.push(`${relative(SRC, file)} imports ${target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
  test("src never unwraps a database promise synchronously", () => {
    const bridge = /\b(settled|immediate)\b/;
    const violations: string[] = [];
    for (const file of walk(SRC)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(
        /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g,
      )) {
        const spec = match[2]!;
        if (!spec.startsWith(".")) continue;
        const target = relative(SRC, resolve(dirname(file), spec));
        if ((target === "db" || target.startsWith("db/")) && bridge.test(match[1]!))
          violations.push(`${relative(SRC, file)} imports ${match[1]!.trim()} from ${spec}`);
      }
    }
    for (const name of ["db/index.ts", "db/db.ts"]) {
      const text = readFileSync(join(SRC, name), "utf8");
      if (/export\s+(?:async\s+)?function\*?\s+(settled|immediate)\b/.test(text))
        violations.push(`${name} declares the sync bridge`);
      for (const match of text.matchAll(/export\s*\{([^}]*)\}/g))
        if (bridge.test(match[1]!)) violations.push(`${name} exports the sync bridge`);
      if (/export \* from "\.\/tx"/.test(text)) violations.push(`${name} re-exports ./tx`);
    }
    expect(existsSync(join(SRC, "db", "tx.ts"))).toBe(false);
    expect(violations).toEqual([]);
  });
  test("return and question callers use the shared operations", () => {
    for (const file of walk(SRC)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.endsWith("-harness.ts"))
        continue;
      const source = readFileSync(file, "utf8");
      if (relative(SRC, file) !== "loop/operations.ts") {
        expect(
          source.match(/applyWorkItemEvent\([^;]*["']blocking_question["']/g),
          relative(SRC, file),
        ).toBeNull();
      }
    }
  });
});

function isPublicApi(rel: string): boolean {
  const parts = rel.split("/").filter((part) => part.length > 0);
  if (parts.length === 1) return isModule(parts[0]);
  if (parts.length === 2 && (parts[1] === "index" || parts[1] === "index.ts"))
    return isModule(parts[0]);
  return false;
}

function isModule(name: string | undefined): name is ModuleName {
  return MODULES.some((module) => module === name);
}

function moduleOf(path: string): ModuleName | "root" {
  const rel = relative(SRC, path);
  const [top, second] = rel.split("/");
  if (top === undefined || top.length === 0 || (second === undefined && top.endsWith(".ts")))
    return "root";
  if (!isModule(top)) return "root";
  return top;
}

function imports(source: string): string[] {
  const found: string[] = [];
  const pattern = /from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(pattern)) {
    const spec = match[1];
    if (spec !== undefined) found.push(spec);
  }
  return found;
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}
