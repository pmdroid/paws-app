type KeyCheck = Readonly<{ vendor: string; check(key: string): Promise<boolean> }>;

export function defineKeyCheck(
  vendor: string,
  url: string,
  headers: (key: string) => Record<string, string>,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): KeyCheck {
  return {
    vendor,
    async check(key) {
      const response = await request(url, {
        headers: headers(key),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return false;
      if (response.ok) return true;
      throw new Error(`${vendor} key check failed with status ${response.status}`);
    },
  };
}
