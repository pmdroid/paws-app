import type { RouteContract } from "../src/http-contract";

export async function httpContracts(): Promise<RouteContract[]> {
  const files = new Bun.Glob("src/**/http-contracts.ts");
  const contracts: RouteContract[] = [];
  for (const file of [...files.scanSync({ cwd: import.meta.dir + "/..", absolute: true })].sort()) {
    const { HTTP_CONTRACTS }: { HTTP_CONTRACTS: readonly RouteContract[] } = await import(file);
    contracts.push(...HTTP_CONTRACTS);
  }
  return contracts;
}
