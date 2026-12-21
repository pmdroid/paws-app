import { excludeInputs } from "../acp";

/**
 * Keeps a command's input files out of Git before its agent starts. Every distinct first folder of
 * an input path that starts with `.paws-` gets one `/<folder>/` line in the worktree's exclude
 * file, so the agent's own `git add -A` never stages them and files an earlier command wrote stay
 * hidden too. An input elsewhere in the checkout adds no line. When the line can't be written the
 * command fails like any unsafe input workspace, and the agent does not start.
 */
export async function excludeRunnerInputs(
  worktree: string,
  paths: readonly string[],
): Promise<void> {
  const folders = new Set<string>();
  for (const path of paths) {
    const parts = path.replace(/^(\.\/)+/, "").split("/");
    if (parts.length > 1 && parts[0]!.startsWith(".paws-") && parts[0] !== ".paws-")
      folders.add(parts[0]!);
  }
  for (const folder of folders) {
    try {
      await excludeInputs(worktree, folder);
    } catch (error) {
      throw new Error("Unsafe runner input workspace", { cause: error });
    }
  }
}
