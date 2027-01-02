import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import type { z } from "zod";
import type { CodeHost } from "../../plugins";
import {
  defaultGitExec,
  gitTempDirectory,
  readyValue,
  remoteRefSha,
  runGitHubGit,
} from "../../git";
import {
  inspectProjectPolicy,
  createPolicyCommit,
  type PolicyResult,
} from "../../local-repositories";
import type { repositorySetupContracts } from "./http-contracts";

type Request = z.output<typeof repositorySetupContracts.policy.request>;
type Access = Pick<CodeHost, "gitAccess" | "repositories"> & {
  files: Pick<CodeHost["files"], "resolve">;
  changes: Pick<CodeHost["changes"], "open">;
};

// Security: Make a temporary bare copy. Never check out, run hooks or execute a project's checks here.
export async function hostedPolicy(
  input: Request,
  host: Access,
  vmProviders: readonly string[],
  generation: number,
  permitted: () => Promise<boolean>,
  signal: AbortSignal,
): Promise<PolicyResult> {
  const { repository, proposal, approval } = input;
  const call = { signal };
  const visible = async () =>
    readyValue(await host.repositories(call)).find(
      (entry) => entry.id.toLowerCase() === repository,
    );
  const branch = (await visible())?.defaultBranch;
  const denied = {
    error: "Project access or the default branch changed. Inspect the project again.",
  };
  if (!branch || !(await permitted())) return denied;
  const head = readyValue(await host.files.resolve(repository, branch, call)).commit;
  if (!/^[a-f0-9]{40}$/.test(head) || (proposal && proposal.head !== head)) return denied;
  const read = readyValue(await host.gitAccess(repository, "read", call));
  const cwd = await gitTempDirectory("paws-policy-");
  try {
    const exec = defaultGitExec();
    const base = {
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    await exec(["init", "--quiet", "--bare", "--template="], { cwd, env: base, signal });
    await runGitHubGit({
      operation: "fetch",
      cwd,
      dest: ".",
      objects: [head],
      remoteUrl: read.url,
      token: read.signIn?.token ?? null,
      username: read.signIn?.username,
      signal,
    });
    const inspected = await inspectProjectPolicy(
      cwd,
      head,
      branch,
      repository,
      vmProviders,
      proposal,
    );
    if (!inspected.preview) return { error: inspected.error };
    const preview = inspected.preview;
    if (!(await permitted())) return denied;
    if (!preview.approval && !approval) return { preview };
    const write = await host.gitAccess(repository, "write", call);
    const key =
      write.state === "ready" && preview.approval
        ? createHash("sha256")
            .update(JSON.stringify([repository, generation, preview.approval]))
            .digest("hex")
        : undefined;
    if (!approval) return { preview: { ...preview, approval: key } };
    if (write.state !== "ready" || !preview.patch || !key || key !== approval)
      return { error: "Write access or the patch changed. Review the latest patch." };
    const { newBranch, headSha } = await createPolicyCommit(cwd, head, preview.patch, key, signal);
    await exec(["update-ref", "--no-deref", "HEAD", headSha], { cwd, env: base, signal });
    const writable = async () =>
      (await permitted()) &&
      (await visible())?.defaultBranch === branch &&
      readyValue(await host.files.resolve(repository, branch, call)).commit === head;
    const ref = "refs/heads/" + newBranch;
    const { url, signIn } = write.value;
    const credentials = { cwd, token: signIn?.token ?? null, username: signIn?.username };
    const existing = await remoteRefSha({ ...credentials, url, ref });
    if (existing && existing !== headSha)
      return { error: "The setup branch has changed. Review it before continuing." };
    if (!(await writable())) return denied;
    if (!existing)
      await runGitHubGit({
        ...credentials,
        operation: "push",
        remoteUrl: url,
        refspec: headSha + ":" + ref,
        lease: "",
        signal,
      });
    if (!(await writable())) return denied;
    const result = await host.changes.open(
      {
        repository,
        branch: newBranch,
        expectedHead: headSha,
        base: branch,
        title: "Add missing Paws project policy",
        body: "Only the missing project files are included. Review the policy, merge it when ready and recheck the project in Paws.",
      },
      call,
    );
    if (result.outcome !== "opened" && result.outcome !== "found")
      return { error: "Could not open the proposal. Inspect the existing setup branch and retry." };
    if (!result.change.url.startsWith("https://"))
      return { error: "Check your code host for the proposed change." };
    return { preview: { ...preview, setupBranch: newBranch, proposalUrl: result.change.url } };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
