import { spyOn } from "bun:test";
import * as git from "../../src/git";

// Why: Upstream reads use the publication client independently of the ACP Git fake.
export function readUpstreamFrom(remoteUrl: string, origin: string) {
  const local = git.defaultGitExec();
  spyOn(git, "defaultGitExec").mockImplementation(
    () => (args, options) =>
      local(
        args.map((arg) => (arg === remoteUrl ? origin : arg)),
        { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } },
      ),
  );
}
