import type { JsonValue, PluginActions, PluginDefinition } from "./api";

export interface ConnectedApp extends Partial<PluginActions> {
  readonly definition: PluginDefinition & { kind: "connected-app" };
  readonly setup?: Readonly<{
    route: string;
    configurationHelp: string;
    webhook?: Readonly<{ invite: string; issued: string }>;
    revocationHelp?: string;
  }>;
  handle(
    request: Readonly<{ method: "GET" | "POST"; path: string; body: unknown }>,
    host: Readonly<{
      member(): Promise<boolean>;
      start(input: unknown): Promise<Response>;
      status(itemId: string): Promise<Response>;
      put(value: JsonValue): Promise<void>;
      take(): Promise<JsonValue | null>;
    }>,
  ): Promise<Response>;
}
