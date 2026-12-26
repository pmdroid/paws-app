export function isLinearSourceInstance(instance: string): boolean {
  return instance === "linear" || instance.startsWith("linear-");
}
