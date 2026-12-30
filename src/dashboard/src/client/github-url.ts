import { registrationForHost } from "../../../dashboard-links";
export function githubUrl(value: string): string {
  const url = new URL(value);
  if (
    url.origin !== "https://github.com" ||
    url.username ||
    url.password ||
    url.pathname !== "/login/oauth/authorize"
  )
    throw new Error("GitHub returned an invalid connection link. Refresh status to try again.");
  return url.href;
}

type App = { permissions: Record<string, string>; events: string[]; webhookUrl: string | null };

export function appRegistration(origin: string, app: App, local: boolean, organization = "") {
  return registrationForHost("https://github.com", origin, app, local, organization);
}
export const issueVmManual =
  "https://github.com/pmdroid/paws-app/blob/main/deploy/issue-vm/README.md";
