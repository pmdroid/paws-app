import { statusApi, standaloneSession, type Screen } from "./screen";
const api = {
  ...statusApi(),
  "/api/repositories/acme/web/checks": { mainCommit: "acf59b4", checks: [] },
  "/api/repositories/acme/api/checks": {
    mainCommit: "efbcb14",
    checks: [],
    error: "Invalid ci_fix_attempts",
  },
  "/api/auth/session": { ...standaloneSession, projects: true },
  "/api/settings/plugins/projects": {
    tracker: "issue-provider:linear",
    trackerLabel: "Linear",
    revision: 1,
    ceiling: 5,
    defaults: { sessionDone: "pull_request", sessionQuietMinutes: 10 },
    projects: [
      {
        id: "dash",
        name: "Dashboard refresh",
        teams: ["Web"],
        lead: "Aisha Khan",
        repositories: ["acme/web", "acme/api"],
        override: { timing: { sessionDone: "settled", sessionQuietMinutes: 10 }, runningLimit: 2 },
      },
      {
        id: "platform",
        name: "Platform reliability",
        teams: ["Engineering"],
        lead: "Omar Haddad",
        repositories: ["acme/api"],
        override: { timing: null, runningLimit: null },
      },
    ],
  },
};
export default [
  {
    name: "projects",
    path: "/projects",
    api,
    ready: ".project-controls .ws-layout",
    widths: [1440, 390],
  },
  {
    name: "project-inherited",
    path: "/projects/settings/platform",
    api,
    ready: ".project-controls .repo-flag.blocked",
    widths: [1440, 390],
  },
  {
    name: "project-reset",
    path: "/projects/settings/dash",
    api,
    ready: ".project-controls .repo-flag.ready",
    widths: [1440, 390],
    async act(page) {
      await page.getByRole("button", { name: "Clear overrides" }).click();
      await page.getByRole("button", { name: "Save changes" }).waitFor();
    },
  },
] satisfies Screen[];
