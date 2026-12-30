import { journalCaught } from "../journal";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isInside } from "./permissions";

/* Invariant: What a runner takes in one turn, or the turn fails. */
export const SENT_SKILL_LIMITS = { skills: 100, instructionBytes: 1024 * 1024 };

// Why: Skills that plugins bring arrive as files, and the agent reads the repository's own ones from its checkout.
export function loadImplementationSkills(input: { root?: string; worktree: string }): {
  prompt: string;
  roots: string[];
} {
  if (!input.root) return { prompt: "", roots: [] };
  const root = realpathSync(input.root);
  const worktree = realpathSync(input.worktree);
  if (isInside(worktree, root) || isInside(root, worktree))
    throw new Error("Local skills must be outside the repository worktree");
  const roots: string[] = [];
  const sections: string[] = [];
  let bytes = 0;
  for (const name of readdirSync(root).sort()) {
    const directory = join(root, name);
    if (!lstatSync(directory).isDirectory()) continue;
    const skillPath = join(directory, "SKILL.md");
    let skillInfo;
    try {
      skillInfo = lstatSync(skillPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        journalCaught(
          error,
          "skills.loadImplementationSkills.lstat",
          null,
          "optional file may be absent",
        );
        continue;
      }
      throw error;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) || !skillInfo.isFile())
      throw new Error("Local skills require named directories with regular SKILL.md files");
    bytes += skillInfo.size;
    if (bytes > SENT_SKILL_LIMITS.instructionBytes || roots.length >= SENT_SKILL_LIMITS.skills)
      throw new Error("Local skills exceed the limit of 100 skills or 1 MiB of instructions");
    roots.push(directory);
    sections.push(`Local skill ${name}\nSource: ${skillPath}\n${readFileSync(skillPath, "utf8")}`);
  }
  if (!roots.length) throw new Error(`No local skills found in ${root}`);
  return {
    roots,
    prompt: [
      "Paws local implementation skills",
      "Use these local skill instructions when applicable. Each named local skill replaces the repository skill with the same directory name, including .agents/skills and .claude/skills. Other repository skills remain available.",
      "Resolve each skill's resources relative to its Source directory. Read resources with file tools or cat using absolute paths. Run scripts with a direct command and arguments, for example bash /absolute/skill/scripts/check.sh. Keep local skills and their resources outside repository files and commits.",
      ...sections,
    ].join("\n\n"),
  };
}
