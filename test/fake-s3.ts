export const FAKE_S3_SECRET = "fake-s3-secret-access-key-do-not-print";

export function startFakeS3(bucket = "paws-shared-test") {
  const objects = new Map<string, Uint8Array>();
  const requests: string[] = [];
  /** How many more GETs of each key answer 503, as a flaky bucket would. */
  const failingReads = new Map<string, number>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);
      const prefix = `/${bucket}/`;
      if (!url.pathname.startsWith(prefix)) return new Response("no bucket", { status: 404 });
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      if (request.method === "PUT") {
        objects.set(key, new Uint8Array(await request.arrayBuffer()));
        return new Response("", { status: 200, headers: { etag: '"fake"' } });
      }
      if (request.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      const failures = failingReads.get(key) ?? 0;
      if (request.method === "GET" && failures > 0) {
        failingReads.set(key, failures - 1);
        return new Response("busy", { status: 503 });
      }
      const bytes = objects.get(key);
      if (bytes === undefined)
        return new Response(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>',
          { status: 404, headers: { "content-type": "application/xml" } },
        );
      return new Response(bytes);
    },
  });
  const env = {
    PAWS_S3_BUCKET: bucket,
    PAWS_S3_ENDPOINT: `http://127.0.0.1:${server.port}`,
    PAWS_S3_REGION: "us-east-1",
    PAWS_S3_ACCESS_KEY_ID: "fake-access-key-id",
    PAWS_S3_SECRET_ACCESS_KEY: FAKE_S3_SECRET,
  };
  return { objects, requests, failingReads, env, stop: () => server.stop(true) };
}
