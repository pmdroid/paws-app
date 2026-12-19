export type InstallationSource = "linear" | "github";

export type InstallationStatus = "active" | "missing" | "unverified" | "revoked" | "mismatched";

export type InstallationScope =
  | {
      kind: "linear_teams";
      allPublicTeams: boolean | null;
      teams: { id: string; allowed: boolean }[];
    }
  | { kind: "github_repositories"; repositories: string[] };

export type InstalledApp = {
  source: InstallationSource;
  status: InstallationStatus;
  detail: string | null;
  externalInstallationId: string | null;
  organization: { id: string; name: string | null } | null;
  account: { type: "linear_app" | "github_app_installation"; id: string | null };
  connectedBy: string | null;
  scope: InstallationScope;
  manage: string;
};

export type InstalledApps = (workspaceId: string) => Promise<readonly InstalledApp[]>;

export const INSTALLATION_ENDPOINTS: Readonly<Record<InstallationSource, string>> = {
  linear: "https://api.linear.app/graphql",
  github: "https://api.github.com",
};
