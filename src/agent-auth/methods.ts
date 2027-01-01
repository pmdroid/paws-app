import type { AgentWithSignIns } from "../plugins";

export function browserSignIns(providers: readonly AgentWithSignIns[]) {
  return new Map(
    providers.flatMap(({ definition, signIns }) => {
      const method = signIns.find((m) => m.kind === "browser");
      return method ? [[definition.name, method] as const] : [];
    }),
  );
}
