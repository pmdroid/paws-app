export type VmProviderState = Readonly<{
  version: number;
  refs: Readonly<Record<string, string | number>>;
}>;

export function checkVmProviderState(state: VmProviderState | null | undefined) {
  if (state == null) return;
  const invalid = () =>
    new Error("Invalid VM provider state. Store only versioned resource references.");
  if (
    !Number.isSafeInteger(state.version) ||
    state.version < 1 ||
    !state.refs ||
    Object.getPrototypeOf(state.refs) !== Object.prototype ||
    Object.keys(state).some((k) => k !== "version" && k !== "refs") ||
    Object.keys(state.refs).length > 32
  )
    throw invalid();
  for (const [key, value] of Object.entries(state.refs)) {
    if (
      !/^[a-z][a-zA-Z0-9_]{0,63}$/.test(key) ||
      /token|secret|key|password|credential|authorization|constructor/i.test(key) ||
      (typeof value === "number"
        ? !Number.isSafeInteger(value)
        : typeof value !== "string" || !/^[-A-Za-z0-9_.:]{1,256}$/.test(value))
    )
      throw invalid();
  }
}
