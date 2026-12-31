import { afterAll } from "bun:test";
import type { GitExec } from "../src/git";
import { unownedGitExec } from "./e2e-harness";

const KEYS = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;

/* Why: Paws gives git the address of a repository. Git reads the folder of the fixture for it, not the network.
 * A publication runs git with settings of its own, so it takes the exec that this returns.
 */
export function localGitRemotes(): (remoteUrl: string, folder: string) => GitExec {
  const before = KEYS.map((key) => process.env[key]);
  afterAll(() => {
    KEYS.forEach((key, index) => {
      const value = before[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });
  return (remoteUrl, folder) => {
    const rewrite = `url.${folder}.insteadOf`;
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = rewrite;
    process.env.GIT_CONFIG_VALUE_0 = remoteUrl;
    return (args, options) =>
      unownedGitExec(["-c", `${rewrite}=${remoteUrl}`, ...args], {
        ...options,
        env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" },
      });
  };
}
