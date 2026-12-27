import { join } from "node:path";
import { readSecretFile } from "../credentials";
import { pawsPaths } from "./paths";

export const TAILSCALE_AUTHKEY_FILE = "tailscale-authkey";

export function tailscaleAuthKeyPath(home: string): string {
  return join(pawsPaths(home).secretsDir, TAILSCALE_AUTHKEY_FILE);
}

export function readTailscaleAuthKey(home: string, migrate = true): string | null {
  const text = readSecretFile(tailscaleAuthKeyPath(home), migrate);
  if (text === null) return null;
  const key = text.trim();
  return key.length > 0 ? key : null;
}
