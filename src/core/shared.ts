/* Why: An installed package carries its own copy of the Paws code it uses. Both copies find one value here, so what one sets the other sees. */
export function sharedWithPlugins<T>(name: string, create: () => T): T {
  const values = globalThis as unknown as Record<symbol, T | undefined>;
  return (values[Symbol.for(`paws.${name}`)] ??= create());
}
