import { createHash } from "node:crypto";
import {
  getWorkItemSteps,
  sourceIssueOfItemSteps,
  workStartSteps,
  type Db,
  type WorkItemFileRecord,
} from "../db";
import { memberMayAddWorkFiles } from "./access";
import { WORK_FILE_INPUT_LIMITS, workFileDownloadName } from "./limits";
import {
  addWorkItemFile,
  checkWorkFileInputs,
  listWorkItemFiles,
  type WorkFileStorage,
} from "./store";

export type IssueFileReader = (instance: string) => Promise<
  | {
      origin: string;
      download(input: {
        url: string;
        signal: AbortSignal;
      }): Promise<{ filename: string; bytes: Uint8Array }>;
    }
  | undefined
>;

const LINKS = /https:\/\/[^\s<>"'\\)\]]+/g;

export async function loadIssueInputs(
  store: Db,
  storage: WorkFileStorage,
  itemId: string,
  reader: IssueFileReader,
  signal: AbortSignal,
) {
  const { issue, start, description } = await store.run(function* (q) {
    return {
      issue: yield* sourceIssueOfItemSteps(q, itemId),
      start: yield* workStartSteps(q, itemId),
      description: (yield* getWorkItemSteps(q, itemId))?.brief?.issue.description,
    };
  });
  if (!issue || !start?.startedBy || !description?.includes("https://")) return;
  const member = { workspaceId: start.workspaceId, userId: start.startedBy };
  if (!(await memberMayAddWorkFiles(store, member, itemId))) return;
  const provider = await reader(issue.instance).catch(() => undefined);
  signal.throwIfAborted();
  if (!provider) return;
  const known = await listWorkItemFiles(store, itemId, "input");
  const files: WorkItemFileRecord[] = [];
  const sources = new Map<string, string>();
  const loaded = new Map<string, { id?: string; name: string }>();
  // Security: Never use URLs introduced by an agent, a handoff or a repository file.
  for (const [link] of description.matchAll(LINKS)) {
    if (!URL.canParse(link)) continue;
    const url = new URL(link);
    if (url.origin !== provider.origin || url.username || url.password || url.pathname === "/")
      continue;
    url.search = "";
    url.hash = "";
    const key = url.href;
    sources.set(link, key);
    if (loaded.has(key)) continue;
    const name = url.pathname.split("/").at(-1) || "attachment";
    loaded.set(key, { name });
    if (loaded.size > WORK_FILE_INPUT_LIMITS.files) continue;
    const prefix =
      createHash("sha256")
        .update(JSON.stringify([issue.instance, issue.externalId, key]))
        .digest("hex") + "-";
    let file = known.find((row) => row.source === "source" && row.filename.startsWith(prefix));
    if (!file) {
      try {
        signal.throwIfAborted();
        const { filename, bytes } = await provider.download({ url: key, signal });
        signal.throwIfAborted();
        const safe = filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-180);
        const checked = await checkWorkFileInputs(store, itemId, [{ name: prefix + safe, bytes }]);
        if (!checked.ok) continue;
        const saved = await addWorkItemFile(store, storage, {
          itemId,
          direction: "input",
          source: "source",
          filename: workFileDownloadName(prefix + safe, checked.files[0]!.mediaType),
          bytes,
        });
        if (!saved.ok || saved.file.source !== "source") continue;
        file = saved.file;
      } catch {
        signal.throwIfAborted();
        continue;
      }
    }
    files.push(file);
    loaded.set(key, { id: file.id, name });
  }
  return {
    files,
    rewrite(prompt: string, paths: Map<string, string>) {
      return prompt.replace(LINKS, (link) => {
        const entry = loaded.get(sources.get(link) ?? "");
        if (!entry) return link;
        return (entry.id && paths.get(entry.id)) ?? `Missing file: ${entry.name}`;
      });
    },
  };
}
