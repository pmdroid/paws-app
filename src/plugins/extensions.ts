import type {
  PluginActions,
  PluginDefinition,
  JsonValue,
  IssueWebhookRequest,
  IssueWebhookResult,
  CodeHostEvent,
  HostCheck,
  ChangeComment,
  HostThread,
} from "./api";

export type ExtensionContext = Readonly<{
  settings(): Promise<JsonValue>;
  secret(slot: string): Promise<string | null>;
  signal: AbortSignal;
  now(): number;
}>;
export type SecretRequest = Readonly<{
  repository: string;
  itemId: string;
  runId: string;
  refs: readonly { name: string; ref: string }[];
}>;
export type SecretResolution = Readonly<{
  values: Readonly<Record<string, string>>;
  missing: readonly { name: string; reason: "not_found" | "not_allowed" | "unavailable" }[];
}>;
/* Invariant: A plugin's own setup check, shown on Prerequisites and run by Check on its page. A
 * passing row may be a warning; a failing one says in detail what is wrong.
 */
export type ExtensionCheck = Readonly<{
  label: string;
  ok: boolean;
  detail?: string;
  warn?: boolean;
}>;
export interface SecretsProvider extends Partial<PluginActions> {
  readonly definition: PluginDefinition & { kind: "secrets-provider" };
  // Invariant: How the addresses it reads begin, such as "vault://". No other running plugin reads the same ones. Paws asks it when another plugin's saved secret begins like this.
  readonly references?: readonly string[];
  resolve(context: ExtensionContext, request: SecretRequest): Promise<SecretResolution>;
  check?(context: ExtensionContext): Promise<readonly ExtensionCheck[]>;
}
export type AgentToolDefinition = Readonly<{
  name: string;
  description: string;
  inputSchema: Readonly<Record<string, JsonValue>>;
  access: "read" | "write";
}>;
/* Why: An agent calls for one piece of work. A helper model calls for a plugin and has no work. */
export type AgentToolCaller =
  | Readonly<{ role: "implementer" | "reviewer"; itemId: string; repository: string }>
  | Readonly<{ role: "helper"; runId: string; plugin: string }>;
export type AgentToolCall = AgentToolCaller &
  Readonly<{ tool: string; args: Readonly<Record<string, JsonValue>> }>;
export interface AgentToolPlugin extends Partial<PluginActions> {
  readonly definition: PluginDefinition & { kind: "agent-tool" };
  tools(
    context: ExtensionContext,
    scope: Readonly<{ role: "implementer" | "reviewer"; repository: string } | { role: "helper" }>,
  ): Promise<readonly AgentToolDefinition[]>;
  call(
    context: ExtensionContext,
    call: AgentToolCall,
  ): Promise<{ text: string; isError?: boolean }>;
  readonly events?: readonly ReviewCompletedEvent["name"][];
  readonly ruleSuggestions?: RuleSuggestions;
  catalog?(context: ExtensionContext): Promise<readonly AgentToolDefinition[]>;
}
export type WorkSignal = Readonly<{
  source: string;
  fingerprint: string;
  occurredAtMs: number;
  title: string;
  brief: string;
  repository?: string;
  severity?: "low" | "medium" | "high";
  links: readonly { label: string; url: string }[];
}>;
export type EventWebhookResult =
  | Extract<IssueWebhookResult, { verified: false }>
  | { verified: true; deliveryId: string | null; signals: readonly WorkSignal[] };
export interface EventSource extends Partial<PluginActions> {
  readonly definition: PluginDefinition & { kind: "event-source" };
  // Security: Its part under `events` in a repository's paws.yaml. A repository only narrows there what the workspace allows.
  readonly repositoryEvent?: string;
  webhook?(context: ExtensionContext, request: IssueWebhookRequest): Promise<EventWebhookResult>;
  poll?(
    context: ExtensionContext,
    cursor: string | null,
  ): Promise<{ cursor: string | null; signals: readonly WorkSignal[] }>;
  details?(context: ExtensionContext, fingerprint: string): Promise<string | null>;
  check?(context: ExtensionContext): Promise<readonly ExtensionCheck[]>;
  codeHostEvent?(
    context: ExtensionContext,
    event: CodeHostEvent,
    facts: {
      defaultBranch: string;
      defaultBranchHead: string | null;
      checks?: readonly HostCheck[];
    },
  ): Promise<readonly WorkSignal[]>;
}

export type ReviewCompletedEvent = Readonly<{
  name: "review.completed";
  id: string;
  repository: string;
  itemId: string;
  head: string;
  occurredAtMs: number;
  truncated?: boolean;
  findings: readonly {
    key: string;
    review: string;
    severity: "P0" | "P1" | "P2" | "P3";
    location: string;
    explanation: string;
    why: "pre-existing" | "below failOn";
  }[];
}>;

export type ReviewExample = ReviewCompletedEvent["findings"][number] & {
  items: { itemId: string; deliveryId: string; head: string; at: number }[];
};
export type ReviewExamples = { rows: ReviewExample[]; full: boolean };
export type RuleSource = {
  id: string;
  kind: "review_thread" | "pull_comment" | "closeout_finding" | "doc";
  url: string;
  title: string;
  text: string;
  pull?: number;
  itemIds?: string[];
};
export type RuleCandidate = {
  id: string;
  summary: string;
  decidable: boolean;
  reason?: string;
  sources: { source: string; kind: RuleSource["kind"]; url: string; quote: string }[];
  breaks: ({ commit: string } | { pull: number })[];
};
export type RuleReply = {
  candidates: (Omit<RuleCandidate, "sources" | "breaks"> & {
    sources: { source: string; line?: number; quote?: string }[];
    breaks?: RuleCandidate["breaks"];
  })[];
};
export interface RuleSuggestions {
  onEvent(previous: ReviewExamples, event: ReviewCompletedEvent): ReviewExamples;
  pulls(input: {
    number: number;
    title: string;
    url: string;
    comments: readonly ChangeComment[];
    threads: readonly HostThread[];
  }): Omit<RuleSource, "id">[];
  document(path: string, url: string, text: string): Omit<RuleSource, "id"> | null;
  sources(
    pulls: Omit<RuleSource, "id">[],
    examples: ReviewExample[],
    documents: Omit<RuleSource, "id">[],
  ): RuleSource[];
  prompt(
    repository: string,
    sources: readonly RuleSource[],
    take: number,
  ): { prompt: string; included: readonly RuleSource[]; omitted: number };
  candidates(reply: RuleReply, sources: readonly RuleSource[]): RuleCandidate[];
  brief(main: string, rules: RuleCandidate[]): string;
}
