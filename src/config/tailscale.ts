import { join } from "node:path";
import { readSecretFile } from "../credentials";
import { pawsPaths } from "./paths";

/* Why: Only the move to the Tailscale plugin's credential reads this file. Paws used to keep a
 * pasted key here, so an install that never started the new code still has it.
 */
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
