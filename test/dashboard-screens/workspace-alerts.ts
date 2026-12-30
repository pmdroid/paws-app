import { createGitHubCodeHost } from "../../packages/plugin-github/src/host";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const ago = (minutes: number) => Date.parse(SCREEN_NOW) - minutes * 60_000;
const path = "/workspace/alerts";
const ready = '#alert-settings :is([role="alert"], .settings-empty:not([role]))';

const alerts = [
  {
    id: "work_without_driver:item-2",
    severity: "warning",
    title: "ACME-205 has nothing scheduled to move it forward",
    detail:
      "Paws has no active job, runner, open question or recorded wait for this item. Check its activity.",
    since: ago(30),
  },
  {
    id: "repeated_failure:item-1",
    severity: "critical",
    title: "ACME-204 failed 5 times with the same error",
    detail: "Could not reach runner build-box: connection refused (192.0.2.14:22).",
    since: ago(42),
    count: 5,
  },
  {
    id: "code_host_budget_low:7:core",
    severity: "warning",
    ...createGitHubCodeHost().texts.callsLow({
      connection: "7",
      resource: "core",
      left: 212,
      limit: 5_000,
      until: "Oct 9, 22:40 UTC",
      callers: [
        { name: "checks", calls: 940 },
        { name: "merge", calls: 310 },
      ],
    }),
    since: ago(12),
    count: 212,
    plugin: "code-host:github",
  },
  {
    id: "test_timeouts",
    severity: "warning",
    title: "Closeout's test check timed out 3 times",
    detail: "3 Closeout test steps timed out in the last 6 hours.",
    since: ago(95),
    count: 3,
  },
  {
    id: "merge_stalled",
    severity: "critical",
    title: "4 items ready to merge, none merged for 3 h 10 min",
    detail:
      "Main's latest CI failed: unit tests, build. Most common hold: Waiting for main's CI (3 of 4).",
    since: ago(190),
    count: 4,
  },
];

export default [
  { name: "workspace-alerts", path, api: { ...statusApi(), "/api/alerts": alerts }, ready },
  {
    name: "workspace-alerts-none",
    path,
    api: { ...statusApi(), "/api/alerts": [] },
    ready,
    widths: [1440],
  },
] satisfies Screen[];
