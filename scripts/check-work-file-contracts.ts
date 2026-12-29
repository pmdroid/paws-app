import type { z } from "zod";
import type { FolderList } from "../src/dashboard/src/client/folder-picker";
import type { LocalChange } from "../src/dashboard/src/client/local-change";
import type { LocalFolder } from "../src/dashboard/src/client/local-folders";
import type { localRepositoryContracts, LocalRepositories } from "../src/local-repositories";
import type { workFileContracts, WorkFilesResponse } from "../src/work-files";

type Matches<Expected, Actual extends Expected> = Actual;
type F = typeof workFileContracts;
type R = typeof localRepositoryContracts;
export type FileResponses = [
  Matches<WorkFilesResponse, z.infer<F["list"]["responses"][200]>>,
  Matches<WorkFilesResponse, z.infer<F["add"]["responses"][201]>>,
  Matches<FolderList, z.infer<R["browse"]["responses"][200]>>,
  Matches<LocalFolder, z.infer<R["register"]["responses"][201]>>,
  Matches<{ ok: true }, z.infer<R["remove"]["responses"][200]>>,
  Matches<LocalChange | null, z.infer<R["change"]["responses"][200]>>,
  Matches<Awaited<ReturnType<LocalRepositories["accept"]>>, z.infer<R["accept"]["responses"][200]>>,
];
