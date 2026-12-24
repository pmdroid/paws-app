import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "bun:test";
import { fakeStatusProvider, handleStatusRequest } from "./handler";
import type { StatusServerOptions } from "./handler";
import type { IssueListResponse } from "../contract";

const dirs: string[] = [];

function serve(options: StatusServerOptions, path: string, init?: RequestInit) {
  return handleStatusRequest(new Request(`http://127.0.0.1${path}`, init), options);
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("status HTTP stub", () => {
  test("the Conversations API is gone, so the status handler leaves it unrouted", async () => {
    const response = await handleStatusRequest(
      new Request("http://127.0.0.1:8787/api/linear/conversations"),
      { provider: fakeStatusProvider() },
    );
    expect(response).toBeNull();
  });

  test("the retired status snapshot routes answer 404", async () => {
    const provider = fakeStatusProvider();
    for (const path of [
      "/api/status",
      "/api/status?slices=items",
      "/api/status/items/PAS-1",
      "/api/issues/PAS-1/attempts/1/checks/x/log",
    ]) {
      const response = await handleStatusRequest(new Request(`http://127.0.0.1${path}`), {
        provider,
      });
      expect(response?.status ?? 404).toBe(404);
    }
  });

  test("a check log is the last 64 KB of each stream unless the full log is asked for", async () => {
    const requests: unknown[] = [];
    // Why: Two-byte characters, so the cut has to land on a character boundary.
    const stdout = `${"first line\n"}${"é".repeat(40_000)}`;
    const provider = {
      ...fakeStatusProvider(),
      checkLog(request: unknown) {
        requests.push(request);
        return { stdout, stderr: "short" };
      },
    };
    const get = async (path: string) => {
      const response = (await handleStatusRequest(new Request(`http://127.0.0.1${path}`), {
        provider,
      }))!;
      return {
        status: response.status,
        body: (await response.json()) as {
          stdout: string;
          stderr: string;
          truncated: boolean;
          fullPath: string | null;
          generatedAt?: string;
        },
      };
    };

    const tail = await get("/api/issues/PAS-1/attempts/2/checks/unit%20tests/log");
    expect(tail.status).toBe(200);
    expect(tail.body.truncated).toBe(true);
    expect(Buffer.byteLength(tail.body.stdout)).toBe(64 * 1024);
    expect(stdout.endsWith(tail.body.stdout)).toBe(true);
    expect(tail.body.stdout).not.toContain("first line");
    expect(tail.body.stderr).toBe("short");
    expect(tail.body.fullPath).toBe("/api/issues/PAS-1/attempts/2/checks/unit%20tests/log?full=1");

    const full = await get(tail.body.fullPath!);
    const { generatedAt: _generatedAt, ...fullBody } = full.body;
    expect(fullBody).toEqual({ stdout, stderr: "short", truncated: false, fullPath: null });

    await get("/api/issues/PAS-1/attempts/1/checks/lint/log");
    expect(requests).toEqual([
      { itemId: "PAS-1", attempt: 2, checkId: "unit tests" },
      { itemId: "PAS-1", attempt: 2, checkId: "unit tests" },
      { itemId: "PAS-1", attempt: 1, checkId: "lint" },
    ]);
    for (const path of [
      "/api/issues/PAS-1/attempts/0/checks/lint/log",
      "/api/issues/PAS-1/attempts/x/checks/lint/log",
      "/api/issues/PAS-1/attempts/1/checks/lint",
      "/api/issues/PAS-1/attempts/1/checks/lint/log/more",
    ])
      expect((await get(path)).status).toBe(404);
    expect(requests).toHaveLength(3);
  });

  test("a check the provider does not know answers 404", async () => {
    const response = await handleStatusRequest(
      new Request("http://127.0.0.1/api/issues/PAS-1/attempts/1/checks/lint/log"),
      { provider: fakeStatusProvider() },
    );
    expect(response?.status).toBe(404);
  });

  test("leaves engine routes it does not own", async () => {
    const response = await handleStatusRequest(
      new Request("http://127.0.0.1/webhooks/linear", { method: "POST" }),
      {
        provider: fakeStatusProvider(),
      },
    );
    expect(response).toBeNull();
  });

  test("rejects writes and invalid resource bodies", async () => {
    const method = await handleStatusRequest(
      new Request("http://127.0.0.1/api/issues", { method: "POST" }),
      {
        provider: fakeStatusProvider(),
      },
    );
    expect(method?.status).toBe(405);

    const broken = await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), {
      provider: { issues: () => ({}) as IssueListResponse },
    });
    expect(broken?.status).toBe(500);
  });

  test("always serves live status despite retired demo overrides", async () => {
    for (const env of [{}, { PAWS_STATUS_DEMO: "1" }]) {
      for (const path of ["/api/issues", "/api/issues?engine=demo"]) {
        const response = await serve({ staticDir: null, env }, path);
        expect(response?.status).toBe(200);
        const body = (await response!.json()) as { source: string; issues: unknown[] };
        expect(body.source).toBe("live");
        expect(body.issues).toEqual([]);
        expect(JSON.stringify(body)).not.toContain("Audit log export");
      }
    }
  });

  test("serves /dashboard and ignores path traversal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paws-status-"));
    dirs.push(dir);
    await writeFile(
      join(dir, "index.html"),
      "<!doctype html><title>Paws status</title><p>status-dashboard</p>",
    );
    const options = { staticDir: dir };

    const root = await serve(options, "/?engine=demo");
    expect(root?.status).toBe(307);
    expect(root?.headers.get("location")).toBe("/dashboard/?engine=demo");
    const landing = await serve(options, "/dashboard/?engine=demo");
    expect(landing?.status).toBe(200);
    expect(await landing!.text()).toContain("status-dashboard");
    const head = await serve(options, "/", { method: "HEAD" });
    expect(head?.status).toBe(307);
    expect(await head!.text()).toBe("");
    const write = await serve(options, "/", { method: "POST" });
    expect(write?.status).toBe(405);

    const page = await serve(options, "/dashboard");
    expect(page?.status).toBe(200);
    const html = await page!.text();
    expect(html).toContain("status-dashboard");
    expect(html).toContain('<base href="/dashboard/"');

    const slash = await serve(options, "/dashboard/");
    expect(slash?.status).toBe(200);
    expect(await slash!.text()).toContain('<base href="/dashboard/"');

    const session = await serve(
      options,
      "/dashboard/sessions/1ba8a587-1464-4f23-abec-d6f5a4ac12f0?engine=demo",
    );
    expect(session?.status).toBe(200);
    expect(session?.headers.get("location")).toBeNull();
    expect(await session!.text()).toContain("status-dashboard");

    await writeFile(
      join(dir, "transcript.html"),
      '<!doctype html><html><head><base href="/" /></head><p>transcript-page</p></html>',
    );
    const transcript = await serve(options, "/dashboard/runs/run_01-abc/transcript");
    expect(transcript?.status).toBe(200);
    const transcriptHtml = await transcript!.text();
    expect(transcriptHtml).toContain("transcript-page");
    expect(transcriptHtml).toContain('<base href="/dashboard/" />');
    expect(
      await (await serve(options, "/dashboard/runs/run_01-abc/transcript/"))!.text(),
    ).toContain("transcript-page");
    expect(await (await serve(options, "/dashboard/runs/run_01-abc"))!.text()).toContain(
      "status-dashboard",
    );

    const escaped = await serve(options, "/dashboard/assets/..%2f..%2fpackage.json");
    expect(escaped?.status).toBe(404);

    expect(await serve(options, "/webhooks/github", { method: "POST" })).toBeNull();
  });

  test("old status paths are not dashboard routes", async () => {
    for (const path of [
      "/status",
      "/status/",
      "/status/issues/PAS-1",
      "/status/assets/app.js",
      "/unknown",
    ]) {
      for (const method of ["GET", "HEAD", "POST"]) {
        const response = await serve({}, path, { method });
        expect(response?.status ?? 404).toBe(404);
        expect(response?.headers.get("location") ?? null).toBeNull();
      }
    }

    const evidence = await serve({}, "/evidence/01JEV1DENCE0000000000000AB?t=3");
    expect(evidence?.status).toBe(307);
    expect(evidence?.headers.get("location")).toBe(
      "/dashboard/evidence/01JEV1DENCE0000000000000AB?t=3",
    );
  });
});

test("dashboard assets negotiate precompressed variants and preserve cache and MIME headers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paws-dashboard-assets-"));
  dirs.push(dir);
  const assets = join(dir, "assets");
  await mkdir(assets);
  const path = "/dashboard/assets/app-hash.js";
  const script = "console.log('Paws');\n".repeat(100);
  await Promise.all([
    writeFile(join(assets, "app-hash.js"), script),
    writeFile(join(assets, "app-hash.js.gz"), Bun.gzipSync(script)),
    writeFile(join(assets, "app-hash.js.br"), brotliCompressSync(script)),
    writeFile(join(assets, "old.js"), script),
  ]);

  for (const [accept, encoding] of [
    [null, null],
    ["", null],
    ["br, gzip", "br"],
    ["br;q=0.4, gzip;q=0.8", "gzip"],
    ["br;q=0, *;q=0.5", "gzip"],
    ["BR;q=1, GZIP;q=0", "br"],
    ["br;q=0.5, identity;q=1", null],
    ["br;q=0, gzip;q=0", null],
  ] as const) {
    const headers: Record<string, string> = accept === null ? {} : { "Accept-Encoding": accept };
    const response = (await serve({ staticDir: dir }, path, { headers }))!;
    expect(response.status).toBe(200);
    expect(response.headers.get("Vary")).toBe("Accept-Encoding");
    expect(response.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("Content-Encoding")).toBe(encoding);
    const bytes = await response.bytes();
    const decoded =
      encoding === "br"
        ? brotliDecompressSync(bytes)
        : encoding === "gzip"
          ? gunzipSync(bytes)
          : bytes;
    expect(new TextDecoder().decode(decoded)).toBe(script);
    const head = await serve({ staticDir: dir }, path, { method: "HEAD", headers });
    expect(head?.status).toBe(200);
    expect(head?.body).toBeNull();
    expect(head?.headers.get("Content-Encoding")).toBe(encoding);
    expect(head?.headers.get("Content-Length")).toBe(String(bytes.length));
  }

  const headers = { "Accept-Encoding": "br, gzip" };
  const old = await serve({ staticDir: dir }, "/dashboard/assets/old.js", { headers });
  expect(old?.headers.get("Content-Encoding")).toBeNull();
  expect(await old?.text()).toBe(script);
  expect((await serve({ staticDir: dir }, path + ".br", { headers }))?.status).toBe(404);
  expect(
    (
      await serve({ staticDir: dir }, path, {
        headers: { "Accept-Encoding": "*;q=0" },
      })
    )?.status,
  ).toBe(406);
});

describe("dashboard HTML security headers", () => {
  const added = {
    "content-security-policy": "frame-ancestors 'none'",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  };

  function expectAdded(response: Response | null) {
    for (const [name, value] of Object.entries(added))
      expect(response?.headers.get(name)).toBe(value);
  }

  function expectNone(response: Response | null) {
    for (const name of Object.keys(added)) expect(response?.headers.get(name)).toBeNull();
  }

  test("every dashboard page carries the frame and referrer headers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paws-status-headers-"));
    dirs.push(dir);
    await mkdir(join(dir, "assets"));
    await Promise.all([
      writeFile(join(dir, "index.html"), "<!doctype html><p>status-dashboard</p>"),
      writeFile(join(dir, "transcript.html"), "<!doctype html><p>transcript-page</p>"),
      writeFile(join(dir, "assets", "app.js"), "console.log(1)"),
    ]);
    const options = { staticDir: dir };
    for (const path of [
      "/dashboard",
      "/dashboard/items/01JABCDEFGHJKMNPQRSTVWXYZ0",
      "/dashboard/runs/run_01-abc/transcript",
    ]) {
      const response = await serve(options, path);
      expect(response?.status).toBe(200);
      expect(response?.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(response?.headers.get("cache-control")).toBe("no-store");
      expect(response?.headers.get("x-content-type-options")).toBe("nosniff");
      expectAdded(response);
    }

    const missing = await serve(options, "/dashboard/assets/missing.js");
    expect(missing?.status).toBe(404);
    expectNone(missing);
    const asset = await serve(options, "/dashboard/assets/app.js");
    expect(asset?.status).toBe(200);
    expectNone(asset);
  });

  test("the not-built page carries the headers and JSON responses do not", async () => {
    const page = await serve({ staticDir: null }, "/dashboard");
    expect(await page!.text()).toContain("The Paws dashboard is not built");
    expectAdded(page);

    const overview = await serve({ provider: fakeStatusProvider() }, "/api/overview");
    expect(overview?.status).toBe(200);
    expect(overview?.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(overview?.headers.get("cache-control")).toBe("no-store");
    expect(overview?.headers.get("x-content-type-options")).toBe("nosniff");
    expectNone(overview);
  });
});
