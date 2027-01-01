import { PluginPackageError } from "./manifest";

export async function within<T>(work: Promise<T>, ms: number, problem: string): Promise<T> {
  let timer: Timer | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PluginPackageError(problem)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
