const target = process.env.PAWS_TEST_EXTERNAL_URL;
if (target) {
  const nativeFetch = globalThis.fetch;
  const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
  globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      const request =
        input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      const url = new URL(request.url);
      if (loopback.has(url.hostname)) return nativeFetch(request);
      const moved = new URL(`/${url.hostname}${url.pathname}${url.search}`, target);
      return nativeFetch(moved, request);
    },
    { preconnect: () => undefined },
  ) as typeof fetch;
}
