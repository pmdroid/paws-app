import { PLUGIN_API_VERSION, type CodeHostParts } from "../plugins";
export type CodeHostEngine = CodeHostParts;

const PARTS: Readonly<Record<Exclude<keyof CodeHostParts, "webhookVersion">, true>> = {
  plugin: true,
  connect: true,
  setup: true,
  issues: true,
};

/* Security: Reject old engines before they run anything. Their connect call lacks the host's publication lock. */
export function codeHostEngineOf(plugin: object): CodeHostEngine | null {
  const { parts, definition } = plugin as {
    parts?: Record<string, unknown>;
    definition?: { apiVersion?: unknown; kind?: unknown };
  };
  if (definition?.apiVersion !== PLUGIN_API_VERSION || definition.kind !== "code-host") return null;
  // Security: A v1 package hands raw payloads to the inbox. Never acknowledge one as a typed delivery.
  if (parts?.webhookVersion !== 2) return null;
  return Object.keys(PARTS).every((name) => typeof parts?.[name] === "function")
    ? (parts as unknown as CodeHostParts)
    : null;
}
