import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SENT_SKILL_LIMITS } from "./skills";

export type SentSkill = Readonly<{ name: string; files: Readonly<Record<string, string>> }>;

const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
const MAX_BUNDLE_FILES = 1000;
const bundleSchema = z
  .array(
    z.strictObject({
      path: z
        .string()
        .min(1)
        .max(4096)
        .refine(
          (value) =>
            !value.includes("\\") &&
            !value.startsWith("/") &&
            value.split("/").length > 1 &&
            value
              .split("/")
              .every(
                (part) =>
                  part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git",
              ) &&
            [...value].every((char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127),
        ),
      executable: z.boolean(),
      data: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
    }),
  )
  .min(1)
  .max(MAX_BUNDLE_FILES);

/* Invariant: Null when the skills don't fit, so the turn starts without them instead of failing on the runner. */
export function bundleImplementationSkills(
  skills: readonly SentSkill[],
  room = MAX_BUNDLE_BYTES,
): Uint8Array | null {
  const files = skills.flatMap(({ name, files: texts }) =>
    Object.entries(texts).map(([path, text]) => ({
      path: `${name}/${path}`,
      executable: false,
      data: Buffer.from(text, "utf8").toString("base64"),
    })),
  );
  const instructions = skills.reduce(
    (sum, { files: texts }) => sum + Buffer.byteLength(texts["SKILL.md"] ?? ""),
    0,
  );
  if (
    files.length > MAX_BUNDLE_FILES ||
    skills.length > SENT_SKILL_LIMITS.skills ||
    instructions > SENT_SKILL_LIMITS.instructionBytes
  )
    return null;
  const bytes = Buffer.from(JSON.stringify(bundleSchema.parse(files)));
  return bytes.length > Math.min(room, MAX_BUNDLE_BYTES) ? null : bytes;
}

export function materializeImplementationSkills(bytes: Uint8Array, parent: string): string {
  if (bytes.length > MAX_BUNDLE_BYTES) throw new Error("Transferred skills exceed 20 MiB");
  const files = bundleSchema.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
  if (new Set(files.map((file) => file.path)).size !== files.length)
    throw new Error("Duplicate transferred skill path");
  const root = mkdtempSync(join(parent, ".paws-skills-"));
  try {
    for (const file of files) {
      const contents = Buffer.from(file.data, "base64");
      if (contents.toString("base64") !== file.data) throw new Error("Invalid skill encoding");
      const path = join(root, file.path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, contents, { flag: "wx", mode: file.executable ? 0o700 : 0o600 });
    }
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
