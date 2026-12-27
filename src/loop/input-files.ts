import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { excludeInputs, requestText, type AgentInputFile } from "../acp";
import { getVisualReviewMarkSteps, type Db } from "../db";
import { readEvidenceBytes, type EvidenceStorage } from "../evidence";

const REVIEW_MARK_DIRECTORY = ".paws-visual-review";

export function reviewMarkPath(markId: string): string {
  return `./${REVIEW_MARK_DIRECTORY}/${markId}.png`;
}

const REVIEW_MARK = /\.\/\.paws-visual-review\/([0-9A-HJKMNP-TV-Z]{26})\.png/g;

export function createReviewMarkLoader(options: {
  store: Db;
  storage: EvidenceStorage;
  itemId: string;
  turnId: string;
}) {
  return async (request: {
    workspace: string;
    prompt: string;
    signal: AbortSignal;
  }): Promise<{ prompt: string; inputFiles: AgentInputFile[] }> => {
    const ids = new Set([...request.prompt.matchAll(REVIEW_MARK)].map((match) => match[1]!));
    if (ids.size === 0) return { prompt: request.prompt, inputFiles: [] };
    const workspace = await realpath(request.workspace);
    await excludeInputs(workspace, REVIEW_MARK_DIRECTORY);
    await guardDirectory(join(workspace, REVIEW_MARK_DIRECTORY));
    const turn = digest(options.turnId);
    await guardDirectory(join(workspace, REVIEW_MARK_DIRECTORY, turn));
    const inputs: AgentInputFile[] = [];
    const local = new Map<string, string>();
    for (const id of ids) {
      request.signal.throwIfAborted();
      const mark = await options.store.run((q) => getVisualReviewMarkSteps(q, id));
      if (mark?.itemId !== options.itemId) continue;
      const bytes = await readEvidenceBytes(options.store, options.storage, id);
      if (digest(bytes) !== mark.sha256) continue;
      const path = join(workspace, REVIEW_MARK_DIRECTORY, turn, `${id}.png`);
      await writeAtomic(path, bytes);
      inputs.push({ path, mimeType: "image/png", bytes: new Uint8Array(bytes) });
      local.set(id, `./${REVIEW_MARK_DIRECTORY}/${turn}/${id}.png`);
    }
    const prompt = request.prompt.replace(REVIEW_MARK, (path, id: string) => local.get(id) ?? path);
    return { prompt, inputFiles: inputs };
  };
}

export function inputSources(prompt: string): Map<string, string[]> {
  const sources = new Map<string, string[]>();
  for (const match of requestText(prompt).matchAll(
    /https:\/\/uploads\.linear\.app\/[^\s<>"'\\)\]]+/g,
  )) {
    const original = match[0];
    const url = new URL(original);
    if (
      url.origin !== "https://uploads.linear.app" ||
      url.username ||
      url.password ||
      url.pathname === "/"
    )
      continue;
    url.search = "";
    url.hash = "";
    const asset = url.href;
    sources.set(asset, [...(sources.get(asset) ?? []), original]);
  }
  return sources;
}

async function guardDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Linear input storage must be a controlled directory");
  await chmod(path, 0o700);
}

async function writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const temporary = `${path}.${randomUUID()}`;
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    try {
      await link(temporary, path);
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST")
        throw error;
      journalCaught(error, "input-files.writeAtomic.link", null, "path may already exist");
      const existing = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await existing.stat();
        if (
          !info.isFile() ||
          (info.mode & 0o077) !== 0 ||
          info.size !== bytes.byteLength ||
          digest(await existing.readFile()) !== digest(bytes)
        ) {
          throw new Error("Linear input destination already exists", { cause: error });
        }
      } finally {
        await existing.close();
      }
    }
    const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch((caughtError1) => {
      journalCaught(
        caughtError1,
        "input-files.writeAtomic.unlink",
        null,
        "optional file may be absent",
      );
    });
  }
}

function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
