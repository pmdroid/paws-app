import type { WorkspaceMode } from "../workspace";

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/* Security: GitHub sends the browser back to this origin with a code, so it needs HTTPS. Only a local Paws, which opens on its own computer, may use a loopback address without it. */
export function gitHubSetupOrigin(value: string, mode: WorkspaceMode = "connected"): string {
  const { origin, protocol, hostname } = new URL(value);
  const loopback = protocol === "http:" && LOOPBACK_HOSTS.includes(hostname);
  if (protocol !== "https:" && !(mode === "local" && loopback))
    throw new Error("GitHub setup requires HTTPS.");
  return origin;
}
