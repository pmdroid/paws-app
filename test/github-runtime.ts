import type { CodeHostRuntime } from "../src/plugins/api";
import { useHost } from "../packages/plugin-github/src/runtime";

/* Why: Tests call the source package directly. Load Paws services only in tests that use them. */
function services(): CodeHostRuntime {
  return require("../src/code-host/runtime").codeHostRuntime;
}
useHost({
  log: (...args) => services().log(...args),
  caught: (...args) => services().caught(...args),
  count: (...args) => services().count(...args),
  duration: (...args) => services().duration(...args),
  gauge: (...args) => services().gauge(...args),
  caller: (name, run) => services().caller(name, run),
  callerName: () => services().callerName(),
  readinessRead: (head, read) => services().readinessRead(head, read),
  gitTempDirectory: (...args) => services().gitTempDirectory(...args),
  defaultGitExec: (...args) => services().defaultGitExec(...args),
  publicationExec: (...args) => services().publicationExec(...args),
  inTurn: (...args) => services().inTurn(...args),
});
