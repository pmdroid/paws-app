type App = {
  appId: string;
  clientId: string;
  privateKeyPem: string;
  installationId?: string | null;
};

/* Invariant: What the setup pages ask the code host. The code host's own code answers it. */
export type GitHubSetupCalls = {
  /* Invariant: What the app has to be registered with. */
  permissions: Readonly<Record<string, string>>;
  events: readonly string[];
  registration(
    app: Pick<App, "appId" | "privateKeyPem">,
    signal: AbortSignal,
  ): Promise<{ appId: string; clientId: string | null }>;
  saveWebhookSecret(app: App, secret: string, signal: AbortSignal): Promise<boolean>;
  discover(
    app: App,
    repositories: readonly string[],
    signal: AbortSignal,
  ): Promise<{
    installationId: string | null;
    installationUrl: string;
    installed: boolean;
    permissions: boolean;
  }>;
  choices(
    app: App,
    userToken: string,
    selected: string | null,
    signal: AbortSignal,
  ): Promise<{
    installations: { id: string; account: string; missingPermissions: string[] }[];
    installationId: string | null;
    repositories: { repository: string; private: boolean }[];
    missingPermissions: string[];
  }>;
  check(
    resolve: (repository: string) => Promise<App>,
  ): (repository: string, access: "read" | "write", signal: AbortSignal) => Promise<boolean>;
};
