import { expect, test } from "bun:test";
import { send } from "../src/http-contract";
import { localRepositoryContracts as local } from "../src/local-repositories";
import type { z } from "zod";
import { workFileContracts, type WorkFilesResponse } from "../src/work-files";
type FileResponse<T extends WorkFilesResponse> = T;
export type FileResponses = [
  FileResponse<z.infer<(typeof workFileContracts.list.responses)[200]>>,
  FileResponse<z.infer<(typeof workFileContracts.add.responses)[201]>>,
];

const file = {
  id: "one",
  filename: "notes.txt",
  mediaType: "text/plain",
  sizeBytes: 8,
  source: "person",
  addedByName: "Ada",
  createdAt: 1,
  url: "/api/work/files/one",
};
const files = {
  itemId: "item",
  canAdd: true,
  reason: null,
  inputs: [file],
  outputs: [{ ...file, source: "agent", addedByName: null }],
  limits: { maxFileBytes: 100, maxFiles: 2, maxBytes: 150, types: "text" },
};

test("work file lists retain both directions and upload limits", async () => {
  expect(await send(workFileContracts.list, 200, files).json()).toEqual(files);
});
test("a completed upload returns the updated listing", async () => {
  expect(await send(workFileContracts.add, 201, files).json()).toEqual(files);
});
test("only the folder picker returns paths", async () => {
  const folder = {
    name: "Docs",
    path: "/home/ada/docs",
    open: true,
    git: true,
    refusal: null,
    added: true,
  };
  const listing = { ok: true, folder, parent: "/home/ada", folders: [folder], more: false };
  expect(await send(local.browse, 200, listing).json()).toEqual(listing);
});
test("registration excludes the folder path and retains refusal reasons", async () => {
  const folder = { id: "one", name: "Docs", branch: "main" };
  expect(await send(local.register, 201, { ...folder, path: "/home/ada/docs" }).json()).toEqual(
    folder,
  );
  const error = { error: "Folder is taken", reason: "taken" };
  expect(await send(local.register, 400, error).json()).toEqual(error);
});
test("removal confirms success", async () => {
  expect(await send(local.remove, 200, { ok: true }).json()).toEqual({ ok: true });
});
test("a change keeps the accepted branch, diff and follow-up", async () => {
  const body = {
    itemId: "item",
    baseSha: "a",
    headSha: "b",
    folder: { name: "Docs", branch: "main", removed: false },
    suggestedBranch: "update",
    accepted: { branch: "update", at: 4 },
    lockFile: ".git/index.lock",
    moreWork: { key: "PAWS-2", title: "Update" },
    commitCount: 1,
    commits: [{ sha: "b", subject: "Update" }],
    fileCount: 1,
    files: [{ path: "a", added: 1, removed: 0 }],
    diff: "+line",
  };
  expect(await send(local.change, 200, body).json()).toEqual(body);
  expect(await send(local.change, 200, null).json()).toBeNull();
});
test("acceptance keeps the optional lock file and each refusal shape", async () => {
  for (const body of [
    { outcome: "accepted", branch: "update", head: "b", lockFile: ".git/index.lock" },
    { outcome: "refused", reason: "bad_name" },
    { outcome: "refused", reason: "locked", lockFile: ".git/index.lock" },
    {
      outcome: "refused",
      reason: "folder",
      check: { usable: false, reason: "bare", message: "Bare repository" },
    },
  ])
    expect(await send(local.accept, 200, body).json()).toEqual(body);
});
