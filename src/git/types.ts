export type GitExec = (
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined>; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export class GitCommandError extends Error {
  readonly args: string[];
  readonly stderr: string;
  constructor(args: string[], stderr: string, message = `git ${args.join(" ")} failed`) {
    super(message);
    this.name = "GitCommandError";
    this.args = args;
    this.stderr = stderr;
  }
}

export class BranchMovedError extends Error {
  constructor(
    readonly branch: string,
    readonly tip: string | null,
  ) {
    super(`${branch} moved to ${tip ? tip.slice(0, 7) : "nothing"} on GitHub`);
    this.name = "BranchMovedError";
  }
}
