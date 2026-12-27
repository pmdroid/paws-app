import { join } from "node:path";
import { secretFileExists } from "../credentials";
import {
  keepLinearSignInSteps,
  linearInstallationKnownSteps,
  storedSignInSteps,
  type Db,
} from "../db";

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

/* Security: How people sign in when `PAWS_SIGN_IN` is not set. A Paws that already signs in with Linear keeps that, so the default never locks anyone out. The saved Linear sign-in is opened only when nothing else decides. */
export async function defaultSignIn(
  store: Db,
  secretsDir: string,
  linearSignInSaved: () => Promise<boolean>,
): Promise<"linear" | "github"> {
  const stored = await store.run(storedSignInSteps);
  if (stored === "github") return stored;
  const linear =
    stored === "linear" ||
    savedSignInFile(secretsDir) !== null ||
    (await store.run(linearInstallationKnownSteps)) ||
    (await linearSignInSaved());
  if (!linear) return "github";
  await store.transaction(keepLinearSignInSteps);
  return "linear";
}
