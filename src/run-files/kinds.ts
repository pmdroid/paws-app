/** Both kinds upload in chunks of this size; each stored chunk adds a 12-byte nonce and a 16-byte tag. */
export const RUN_FILE_CHUNK_BYTES = 524_288;
export const RUN_FILE_OBJECT_MAX_BYTES = RUN_FILE_CHUNK_BYTES + 28;

export const S3_OBJECT_PREFIXES = {
  transcripts: "paws/transcripts",
  agentSessions: "paws/agent-sessions",
  evidence: "paws/evidence",
  closeoutEvidence: "paws/closeout-evidence",
  skills: "paws/skills",
  runnerFiles: "paws/runner-files",
  shared: "paws/shared",
  runBundles: "paws/run-bundles",
} as const;

export const RUN_FILE_KINDS = {
  transcript: {
    title: "Runner transcript",
    noun: "transcript",
    keyFile: "runner-transcript.key",
    keyContext: "paws-runner-transcript-key\0",
    /** Chunks keep the `.jsonl` name they had before encryption; converting one keeps its name. */
    suffix: ".jsonl",
  },
  agent_session: {
    title: "Agent session",
    noun: "agent session",
    keyFile: "agent-session.key",
    keyContext: "paws-agent-session-key\0",
    suffix: ".bin",
  },
  run_bundle: {
    title: "Run bundle",
    noun: "run bundle",
    keyFile: "run-bundle.key",
    keyContext: "paws-run-bundle-key\0",
    suffix: ".bundle",
  },
} as const;

export type RunFileKind = keyof typeof RUN_FILE_KINDS;
