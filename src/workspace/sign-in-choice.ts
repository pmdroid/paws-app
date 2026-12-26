import { join } from "node:path";
import { secretFileExists } from "../credentials";
import {
  keepLinearSignInSteps,
  linearInstallationKnownSteps,
  storedSignInSteps,
  type Db,
} from "../db";

// Invariant: Only Linear sign-in writes these. `linear-client.json` isn't one of them, because Settings can save that for the Linear plugin.
const LINEAR_SIGN_IN_FILES = [
  "linear-oauth.json",
  "linear-browser-client.json",
  "linear-setup-pending",
];

/* Security: How people sign in when `PAWS_SIGN_IN` is not set. A Paws that already signs in with Linear keeps that, so the default never locks anyone out. The saved Linear sign-in is only opened when nothing else decides, so one that can't be read never stops a Paws with a workspace. */
export async function defaultSignIn(
  store: Db,
  secretsDir: string,
  linearSignInSaved: () => Promise<boolean>,
): Promise<"linear" | "github"> {
  const stored = await store.run(storedSignInSteps);
  if (stored === "github") return stored;
  const linear =
    stored === "linear" ||
    LINEAR_SIGN_IN_FILES.some((name) => secretFileExists(join(secretsDir, name))) ||
    (await store.run(linearInstallationKnownSteps)) ||
    (await linearSignInSaved());
  if (!linear) return "github";
  await store.transaction(keepLinearSignInSteps);
  return "linear";
}
