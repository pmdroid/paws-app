import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readSecretFile, writeSecretFile } from "../credentials";
import { RunnerAccessTokenSchema } from "../runner-protocol";

export const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

const StateSchema = z.strictObject({
  format: z.literal(1),
  runnerId: identifier,
  workspaceId: identifier,
  controlPlaneUrl: z.string(),
});
export type RunnerState = Omit<z.infer<typeof StateSchema>, "format"> & Readonly<{ token: string }>;

const statePath = (root: string) => join(root, "identity", "state.json");
const tokenPath = (root: string) => join(root, "token");

/* Why: A runner that joined with a certificate has another state here. It counts as not joined, so the join command works on it. */
export function readState(root: string): RunnerState | null {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const raw = readSecretFile(statePath(root));
  const stored = raw === null ? null : StateSchema.safeParse(JSON.parse(raw));
  const token = RunnerAccessTokenSchema.safeParse(readSecretFile(tokenPath(root)));
  if (!stored?.success || !token.success) return null;
  const { format: _, ...state } = stored.data;
  return { ...state, token: token.data };
}

export function writeState(root: string, { token, ...state }: RunnerState): void {
  writeSecretFile(tokenPath(root), token);
  // Invariant: The state comes last, so a runner that stops in between counts as not joined.
  writeSecretFile(statePath(root), JSON.stringify(StateSchema.parse({ format: 1, ...state })));
}

export function forgetState(root: string): void {
  rmSync(join(root, "identity"), { recursive: true, force: true });
  rmSync(tokenPath(root), { force: true });
}
