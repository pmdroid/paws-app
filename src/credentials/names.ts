export const GITHUB_APP_RECORD = "github-browser-app.json";

const OWNED_SECRET_NAMES = new Set([
  "agent-session.key",
  "boat-token",
  "exe-dev-token",
  GITHUB_APP_RECORD,
  "hetzner-token",
  "run-bundle.key",
  "runner-event.key",
  "runner-file.key",
  "runner-transcript-storage.json",
  "runner-transcript.key",
  "setup-token",
  "shared-key-check",
  "telemetry-otlp-header",
]);

const OWNED_SECRET_FAMILIES = [
  /^vm-plugin-[a-z][a-z0-9-]{0,63}-token$/,
  /^cost-export-[0-9a-f]{64}\.json$/,
  /^alert-(?:chat|email)-[0-9a-f]{64}\.json$/,
  /^agent-auth-(?:device|browser)-[A-Za-z0-9-]+$/,
  /^github-connect-[A-Za-z0-9-]+$/,
  /^github-user-grant-[0-9a-f]{64}\.grant$/,
];

export function isOwnedSecretName(name: string): boolean {
  return OWNED_SECRET_NAMES.has(name) || OWNED_SECRET_FAMILIES.some((family) => family.test(name));
}
