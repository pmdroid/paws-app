import { defaultGitExec, gitTempDirectory, publicationGitExec } from "../git";
import { journal, journalCaught } from "../journal";
import {
  githubCaller,
  githubCallerName,
  countReadinessRead,
  incrementCounter,
  recordDuration,
  setGauge,
} from "../metrics";
import type { CodeHostRuntime } from "../plugins";
import { createCodeHostTurns } from "./turns";

export const codeHostRuntime: CodeHostRuntime = Object.freeze({
  log: journal,
  caught: journalCaught,
  count: incrementCounter,
  duration: recordDuration,
  gauge: setGauge,
  caller: githubCaller,
  callerName: githubCallerName,
  readinessRead: countReadinessRead,
  gitTempDirectory,
  defaultGitExec,
  publicationExec: publicationGitExec,
  inTurn: createCodeHostTurns(),
});
