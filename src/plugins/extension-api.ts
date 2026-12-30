import type { JsonValue } from "./api";

export type Side = "base" | "head";

declare const site: unique symbol;
// Security: Paws knows a site by object identity, so a check can't make one up or keep one from another run.
export type Site = Readonly<{ [site]: true }>;

export type FileRef = Readonly<{ id: string; sha256: string }>;

export type CheckFinding = Readonly<{
  severity: "P0" | "P1" | "P2" | "P3";
  location: string;
  explanation: string;
  /* Invariant: Text for the person and the agent who read the finding. Files go into the verdict's `evidence`. */
  evidence: string;
}>;

export type CheckInput = Readonly<{
  itemId: string;
  checkId: string;
  attemptId: string;
  round: number;
  repository: string;
  base: string;
  head: string;
  config: JsonValue;
}>;

export type Visit = Readonly<{
  /* Security: Only paths that the check's options in the Closeout file name. */
  paths: readonly string[];
  script: string;
  viewport: Readonly<{ width: number; height: number }>;
  colorScheme?: "light" | "dark";
}>;

export type Observation = Readonly<{
  path: string;
  status: number;
  result: JsonValue;
  screenshot: Blob;
}>;

export interface CheckParts {
  browser: {
    open(side: Side): Promise<Site>;
    visit(site: Site, request: Visit): Promise<readonly Observation[]>;
  };
  evidence: { store(displayName: string, source: Blob): Promise<FileRef> };
}

export type CheckNeed = keyof CheckParts;

export type Verdict =
  | { kind: "pass"; evidence: readonly FileRef[] }
  | { kind: "send_back"; findings: readonly CheckFinding[]; evidence: readonly FileRef[] }
  | { kind: "blocked"; reason: string };

export type CheckExtension<N extends readonly CheckNeed[] = readonly CheckNeed[]> = Readonly<{
  definition: Readonly<{
    kind: "extension";
    name: string;
    apiVersion: 1;
    implementationVersion: string;
    needs: N;
    configSchema: boolean | Readonly<Record<string, JsonValue>>;
  }>;
  check: Readonly<{
    /* Invariant: `paws` holds the declared needs and nothing else, besides the signal that says when the work is cancelled. */
    run(
      paws: Readonly<Pick<CheckParts, N[number]> & { signal: AbortSignal }>,
      input: CheckInput,
    ): Promise<Verdict>;
  }>;
}>;
