import type { AgentCommandSession } from "../../../src/plugins/api";

export const opencodeSession: AgentCommandSession = {
  kind: "commands",
  validId: (id) => /^ses_[a-zA-Z0-9_-]{1,124}$/.test(id),
  exportArgs: ({ sessionId }) => ["session", "export", "--standalone", sessionId],
  // Invariant: Delete also removes unexported children. Import keeps existing sessions and exits 0 even on a collision, so never load without proof of a new import.
  importConfirmation: ({ sessionId }) => `Imported session: ${sessionId}`,
  importArgs: ({ cwd }, file) => [["session", "import", "--standalone", "--directory", cwd, file]],
};
