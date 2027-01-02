export type CheckView = {
  id: string;
  kind: string;
  file: string;
  paths?: string[];
  except?: string[];
  minChangedLines?: number;
  after?: string[];
  optional?: true;
  skippedBy: string[];
  addedBy: string[];
  timeoutSeconds?: number;
  executable?: string;
  command?: string;
  fast?: boolean;
  runInCi?: true;
  scope?: string;
  failOn?: string;
  independence?: { differentSession: boolean; differentModel: boolean };
  attempts?: number;

  // Why: `hold` says why work waits for this check, such as a plugin that isn't installed.
  plugin?: { id: string; label: string; version?: string; hold?: string };
};

/* Why: `error` is what blocks this work before any check runs, and `note` says why a profile skipped nothing. */
export type ChecksPreview = {
  error?: string;
  note?: string;
  checks: { id: string; runs: boolean; reason?: string }[];
};

/* Why: `error` is for people. What the pages mark comes from here. `setting` is the key that the schema refused. */
export type RepositoryProblem = {
  file: ".agents/paws.yaml" | ".agents/closeout.yaml";
  kind: "missing" | "unreadable" | "invalid" | "install";
  setting?: string;
};

export type RepositoryChecksView = {
  repository: string;
  mainCommit: string;
  policyDigest: string | null;
  error?: string;
  problem?: RepositoryProblem;
  checks: CheckView[];
  folder?: { name: string; branch: string };
  policy?: {
    probes: number;
    groups: { title: string; facts: { label: string; value: string; source: string }[] }[];
    preparation: CheckView[];
    profiles: string[];
  };
  // Why: Rulecheck reads its own rules, so it isn't among the checks. Only `enforce` holds work.
  rulecheck?: "shadow" | "enforce";
  routes: { name: string; profile: string | null }[];
  preview?: ChecksPreview;
};
