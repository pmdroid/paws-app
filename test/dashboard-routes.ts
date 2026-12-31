import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { PAGE_ROUTES } from "./dashboard-routes/pages";
import { OTHER_ROUTES } from "./dashboard-routes/other";
import { SETUP_ROUTES } from "./dashboard-routes/setup";
import { OVERVIEW_ROUTES } from "./dashboard-routes/overview";
import { ISSUES_ROUTES } from "./dashboard-routes/issues";
import { QUESTIONS_ROUTES } from "./dashboard-routes/questions";
import { SESSION_ROUTES } from "./dashboard-routes/session";
import { WORK_ROUTES } from "./dashboard-routes/work";
import { NEEDS_INPUT_ROUTES } from "./dashboard-routes/needs-input";
import { MERGE_QUEUE_ROUTES } from "./dashboard-routes/merge-queue";
import { APPROVAL_ROUTES } from "./dashboard-routes/approvals";
import { EVIDENCE_ROUTES } from "./dashboard-routes/evidence";
import { NOTEBOOKS_ROUTES } from "./dashboard-routes/notebooks";
import { STATUS_ROUTES } from "./dashboard-routes/status";
import { STUCK_WORK_ROUTES } from "./dashboard-routes/stuck-work";
import { CLOSEOUT_ARTIFACT_ROUTES } from "./dashboard-routes/closeout-artifact";
import { RUNS_ROUTES } from "./dashboard-routes/runs";
import { LINEAR_ROUTES } from "./dashboard-routes/linear";
import { LINK_ASKS_ROUTES } from "./dashboard-routes/link-asks";
import { EXECUTION_CONTROLS_ROUTES } from "./dashboard-routes/execution-controls";
import { FIX_RECORDS_ROUTES } from "./dashboard-routes/fix-records";
import { FINDINGS_ROUTES } from "./dashboard-routes/findings";
import { FINDING_GROUPS_ROUTES } from "./dashboard-routes/finding-groups";
import { PLUGIN_PAGES_ROUTES } from "./dashboard-routes/plugin-pages";
import { REVIEW_FINDINGS_ROUTES } from "./dashboard-routes/review-findings";
import { FOLLOW_UPS_ROUTES } from "./dashboard-routes/follow-ups";
import { VISUAL_REVIEW_CHANGES_ROUTES } from "./dashboard-routes/visual-review-changes";
import { SETTINGS_ROUTES } from "./dashboard-routes/settings";
import { METRICS_ROUTES } from "./dashboard-routes/metrics";
import { COSTS_ROUTES } from "./dashboard-routes/costs";
import { REPOSITORIES_ROUTES } from "./dashboard-routes/repositories";
import { AGENTS_ROUTES } from "./dashboard-routes/agents";
import { ALERTS_ROUTES } from "./dashboard-routes/alerts";
import { RUNNERS_ROUTES } from "./dashboard-routes/runners";
import { VM_HOSTS_ROUTES } from "./dashboard-routes/vm-hosts";
import { RUNNER_ENROLLMENTS_ROUTES } from "./dashboard-routes/runner-enrollments";
import { AUTH_ROUTES } from "./dashboard-routes/auth";
import { WORKSPACES_ROUTES } from "./dashboard-routes/workspaces";
import { MCP_CONNECTIONS_ROUTES, MCP_ENDPOINT_ROUTES } from "./dashboard-routes/mcp-connections";
import type { RouteEntry } from "./dashboard-routes/entry";

export type { RouteEntry } from "./dashboard-routes/entry";

export const DASHBOARD_ROUTES: RouteEntry[] = [
  ...PAGE_ROUTES,
  ...OTHER_ROUTES,
  ...SETUP_ROUTES,
  ...OVERVIEW_ROUTES,
  ...ISSUES_ROUTES,
  ...QUESTIONS_ROUTES,
  ...SESSION_ROUTES,
  ...WORK_ROUTES,
  ...NEEDS_INPUT_ROUTES,
  ...MERGE_QUEUE_ROUTES,
  ...EVIDENCE_ROUTES,
  ...APPROVAL_ROUTES,
  ...NOTEBOOKS_ROUTES,
  ...STATUS_ROUTES,
  ...STUCK_WORK_ROUTES,
  ...CLOSEOUT_ARTIFACT_ROUTES,
  ...RUNS_ROUTES,
  ...LINEAR_ROUTES,
  ...LINK_ASKS_ROUTES,
  ...EXECUTION_CONTROLS_ROUTES,
  ...FIX_RECORDS_ROUTES,
  ...FINDINGS_ROUTES,
  ...FINDING_GROUPS_ROUTES,
  ...PLUGIN_PAGES_ROUTES,
  ...REVIEW_FINDINGS_ROUTES,
  ...FOLLOW_UPS_ROUTES,
  ...VISUAL_REVIEW_CHANGES_ROUTES,
  ...SETTINGS_ROUTES,
  ...METRICS_ROUTES,
  ...COSTS_ROUTES,
  ...REPOSITORIES_ROUTES,
  ...AGENTS_ROUTES,
  ...ALERTS_ROUTES,
  ...RUNNERS_ROUTES,
  ...VM_HOSTS_ROUTES,
  ...RUNNER_ENROLLMENTS_ROUTES,
  ...AUTH_ROUTES,
  ...WORKSPACES_ROUTES,
  ...MCP_CONNECTIONS_ROUTES,
  ...MCP_ENDPOINT_ROUTES,
];

const ROUTE_ROOTS = "api|webhooks|auth|onboard|setup|oauth|health|dashboard|status|evidence";
const QUOTED = new RegExp(`(["'\`])\\^?(/(?:${ROUTE_ROOTS})(?:[/?#<$][^"'\`\\n]*?)?)\\1`, "g");
const REGEX = new RegExp(`/\\^(\\\\/(?:${ROUTE_ROOTS})(?:[^/\\n\\\\]|\\\\.)*)/[gimsuy]*`, "g");

export interface SourceRoute {
  path: string;
  file: string;
}

function productionFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (
          !["testing", "test", "migrations"].includes(entry.name) &&
          path !== join(root, "src/db/schema") &&
          path !== join(root, "src/db/schema-pg")
        )
          walk(path);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$|^migrations?\b/.test(entry.name))
        files.push(path);
    }
  };
  walk(join(root, "src"));
  return files;
}

function code(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

export function normalizeRoute(literal: string): string {
  let path = literal
    .replace(/\\\//g, "/")
    .replace(/\(\?:[^)]*\)\?/g, "")
    .replace(/\/\?\$?$/, "")
    .replace(/\$$/, "");
  let out = "";
  for (let index = 0; index < path.length; index++) {
    const start = path.startsWith("${", index) ? index + 1 : path[index] === "(" ? index : -1;
    if (start < 0) {
      out += path[index];
      continue;
    }
    let depth = 0;
    let end = start;
    for (; end < path.length; end++) {
      if (path[end] === "{" || path[end] === "(") depth++;
      if (path[end] === "}" || path[end] === ")") depth--;
      if (depth === 0) break;
    }
    if (!out.endsWith("/")) break;
    out += ":param";
    index = end;
  }
  return out
    .replace(/\[[^\]]*\](\{\d+(,\d*)?\}|\+|\*)?/g, ":param")
    .replace(/<[^>]+>/g, ":param")
    .split(/[?#]/)[0]!;
}

export function sourceRoutes(root: string): SourceRoute[] {
  const found = new Map<string, SourceRoute>();
  for (const file of productionFiles(root)) {
    const text = code(readFileSync(file, "utf8"));
    for (const pattern of [QUOTED, REGEX]) {
      for (const match of text.matchAll(pattern)) {
        const path = normalizeRoute(match[pattern === QUOTED ? 2 : 1]!);
        const key = `${path} ${relative(root, file)}`;
        if (!found.has(key)) found.set(key, { path, file: relative(root, file) });
      }
    }
  }
  return [...found.values()];
}

export function routeMatches(pattern: string, path: string): boolean {
  if (pattern.endsWith("/*")) return path === pattern.slice(0, -1);
  if (path.endsWith("/*")) return pattern === path;
  const shape = new RegExp(
    `^${pattern
      .split("/")
      .map((part) => (part.startsWith(":") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("/")}$`,
  );
  return shape.test(path);
}

export function routeHeads(root: string): string[] {
  const source = readFileSync(join(root, "src/dashboard/src/client/route.ts"), "utf8");
  const body = source.slice(source.indexOf("export function matchRoute"));
  const heads = [
    ...body.slice(0, body.indexOf("\n}\n")).matchAll(/case (?:"([^"]+)"|undefined):/g),
  ];
  return heads.map((match) => match[1] ?? "");
}

export function htmlEntrypoints(root: string): string[] {
  return readdirSync(join(root, "src/dashboard/src/client"))
    .filter((name) => name.endsWith(".html"))
    .sort();
}
