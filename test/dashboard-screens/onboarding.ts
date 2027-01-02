import { statusApi, localSession, standaloneSession, type Screen } from "./screen";
import { codeHost } from "./code-host";

const modes = ["local", "github", "linear"] as const;
function screen(mode: (typeof modes)[number], member: boolean, fresh: boolean): Screen {
  const local = mode === "local";
  const connected = mode === "linear";
  const role = member ? "member" : "admin";
  const session = local ? localSession : { ...standaloneSession, codeHost };
  const name = "onboarding-" + mode + "-" + role + "-" + (fresh ? "fresh" : "ready");
  const workspacePays = mode === "linear" && !fresh;
  const api = {
    ...statusApi(),
    "/api/auth/session": {
      ...session,
      role,
      userId: role,
      projects: connected && !member,
      workspacePays,
    },
    "/api/setup": {
      role,
      local,
      workspacePays,
      ...(local && !member ? { dataFolder: "~/.paws" } : {}),
      codeHost: !local,
      agent: !fresh,
      issueVms: !fresh,
      issueVmAllowance: true,
      vmProviders: ["host"],
      delegated: !fresh,
    },
    "/api/settings/plugins": {
      entries: [
        { id: "agent-provider:sample", label: "Sample agent", state: "running" },
        ...(!local
          ? [
              {
                id: connected ? "issue-provider:linear" : "issue-provider:github-issues",
                label: connected ? "Linear" : "GitHub Issues",
                state: "running",
              },
            ]
          : []),
      ],
    },
    "/api/settings/plugins/projects": {
      tracker: "issue-provider:linear",
      trackerLabel: "Linear",
      projects: [{ repositories: ["acme/web"] }],
    },
    "/api/repositories": {
      repositories: local ? [] : ["acme/web"],
      folders: !local || fresh ? [] : [{ id: "_local/one", name: "paws-demo", branch: "main" }],
    },
    "/api/repositories/_local/one/checks": { mainCommit: "abcdef1234", checks: [] },
    "/api/issue-starts": {
      trackers: local
        ? []
        : [
            {
              source: mode,
              label: connected ? "Linear" : "GitHub",
              example: connected ? "ENG-27" : "acme/web#17",
              hint: "Enter an issue or comment link.",
            },
          ],
    },
  };
  return {
    name,
    path: "/onboarding",
    api,
    ready:
      local && member ? ".ob-owner-only" : local && fresh ? "#setup-path" : ".ob-flow .ob-current",
    widths: [1440, 390],
  };
}
export default modes.flatMap((mode) =>
  [false, true].flatMap((member) => [false, true].map((fresh) => screen(mode, member, fresh))),
);
