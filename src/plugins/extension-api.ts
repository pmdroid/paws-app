import type { JsonValue, PluginSettingsDeclaration } from "./api";
import type {
  EventMeta,
  ExtensionEventName,
  ExtensionEvents,
  ExtensionHost,
  Handled,
  SkillFiles,
  ToolAnswer,
  ToolCall,
  WorkParts,
} from "./extension-parts";
import type { ExtensionPage } from "./page";
import type { Collection } from "./store";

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

export type ExtensionNeed = CheckNeed | keyof WorkParts | "tools.write";

/* Invariant: Holds the declared needs and nothing else, besides the plugin's own settings and secrets. A check has its own parts. */
export type Paws<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> = Readonly<
  ExtensionHost & Pick<WorkParts, N[number] & keyof WorkParts>
>;

export type ExtensionTool<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> =
  Readonly<{
    description: string;
    /* Invariant: A JSON Schema for an object. */
    input: Readonly<Record<string, JsonValue>>;
    /* Security: Without this line the tool only reads. With it, an admin and the repository both have to allow it. */
    changes?: true;
    call(paws: Paws<N>, call: ToolCall): Promise<ToolAnswer>;
  }>;

type Definition<N extends readonly ExtensionNeed[]> = Readonly<{
  kind: "extension";
  name: string;
  apiVersion: 1;
  implementationVersion: string;
  needs: N;
  settings?: PluginSettingsDeclaration;
  /* Security: The only sites that a link on the plugin's page may open. */
  hosts?: readonly string[];
}>;

type CheckPart<N extends readonly ExtensionNeed[]> = Readonly<{
  /* Invariant: `paws` holds the declared needs that a check may use and nothing else, besides the signal that says when the work is cancelled. */
  run(
    paws: Readonly<Pick<CheckParts, N[number] & CheckNeed> & { signal: AbortSignal }>,
    input: CheckInput,
  ): Promise<Verdict>;
}>;

/* Invariant: One plugin with at least one part. Paws runs every part it holds, and refuses a part that it doesn't know. */
export type Extension<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> = Readonly<{
  /* Why: Only the options of a check are here. What an admin sets stands in `settings`. */
  definition: Definition<N> &
    Readonly<{ configSchema?: boolean | Readonly<Record<string, JsonValue>> }>;
  check?: CheckPart<N>;
  on?: {
    readonly [E in ExtensionEventName]?: (
      paws: Paws<N>,
      event: ExtensionEvents[E],
      meta: EventMeta,
    ) => Promise<Handled>;
  };
  agent?: Readonly<{
    tools?: Readonly<Record<string, ExtensionTool<N>>>;
    skills?: Readonly<Record<string, SkillFiles>>;
  }>;
  data?: readonly Collection[];
  page?: ExtensionPage<N>;
}>;

export type CheckExtension<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> =
  Extension<N> &
    Readonly<{
      definition: Readonly<{ configSchema: boolean | Readonly<Record<string, JsonValue>> }>;
      check: CheckPart<N>;
    }>;
