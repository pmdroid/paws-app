const HOST =
  /^(?=.{1,253}(?::|$))(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::([1-9][0-9]{0,4}))?$/;

/* Security: An exact name, so neither a wildcard nor an IP address or a name of this computer. */
export function isPluginHost(value: string): boolean {
  const port = HOST.exec(value)?.[1];
  return HOST.test(value) && (port === undefined || (Number(port) <= 65535 && port !== "443"));
}

/* Security: The only check of an address that a plugin has Paws open or link to. Returns it as a browser reads it, or null. */
export function pluginAddress(value: unknown, hosts: readonly string[] = []): string | null {
  if (typeof value !== "string" || value.length > 8192 || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && hosts.includes(url.host)
    ? url.href
    : null;
}
