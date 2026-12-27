import { join } from "node:path";
import { secretFileExists } from "../credentials";

// Invariant: Only Linear sign-in writes these. `linear-client.json` isn't one of them, because Settings can save that for the Linear plugin. A GitHub App isn't one either, because a local Paws has it for its repositories.
const LINEAR_SIGN_IN_FILES = [
  "linear-oauth.json",
  "linear-browser-client.json",
  "linear-setup-pending",
];

/* Why: SQL can't see these. Names the first file that only a Paws with sign-in saves, never what is in it. */
export function savedSignInFile(secretsDir: string): string | null {
  return LINEAR_SIGN_IN_FILES.find((name) => secretFileExists(join(secretsDir, name))) ?? null;
}
