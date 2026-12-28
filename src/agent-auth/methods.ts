import type { AgentProvider } from "../plugins";

export function browserSignIns(providers: readonly AgentProvider[]) {
  return new Map(
    providers.flatMap(({ definition, signIns }) => {
      const method = signIns.find((m) => m.kind === "browser");
      return method ? [[definition.name, method] as const] : [];
    }),
  );
}
