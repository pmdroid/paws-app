import { afterEach, expect, test } from "bun:test";
import { AGENT_READ_PERMISSIONS } from "../packages/plugin-github/src/github/types";
import { CODE_HOST_READ_BODY_LIMIT, RUNNER_TOKEN_HEADER } from "../src/runner-protocol";
import {
  createReadApp,
  gitHubRead,
  JOB_LOG,
  openCodeHostRead,
  READ_GRANT,
  READ_TOKEN,
  standInGitHub,
} from "./code-host-read";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const API = "https://api.github.com";
const PULL = "/repos/acme/widgets/pulls/7";

async function open(answer: Parameters<typeof standInGitHub>[0], app = createReadApp()) {
  const host = standInGitHub(answer);
  cleanup.push(host.restore);
  const current = { app };
  const paws = await openCodeHostRead(gitHubRead(() => current.app));
  cleanup.push(paws.close);
  return { ...paws, host, current, ask: asking(paws) };
}

function asking(paws: Awaited<ReturnType<typeof openCodeHostRead>>) {
  return (
    method: string,
    path: string,
    options: {
      run?: string;
      generation?: string;
      token?: string;
      headers?: Record<string, string>;
      body?: string | Uint8Array<ArrayBuffer>;
    } = {},
  ) =>
    fetch(`${paws.origin}/v1/runs/${options.run ?? "run"}/code-host-read`, {
      method: "POST",
      headers: {
        ...options.headers,
        authorization: `Bearer ${options.token ?? READ_GRANT}`,
        "x-paws-read-generation": options.generation ?? "1",
        "x-paws-read-method": method,
        "x-paws-read-path": path,
        [RUNNER_TOKEN_HEADER]: paws.token,
      },
      ...(options.body === undefined ? {} : { body: options.body }),
      tls: { ca: paws.serverCa },
    });
}

const graphql = (query: string, rest = {}) => ({ body: JSON.stringify({ query, ...rest }) });

test("a pull request, a GraphQL query and a job log come back as GitHub sent them, without the token", async () => {
  const f = await open(({ url, method }) => {
    if (url === JOB_LOG) return new Response("log line\n", { headers: { etag: '"log"' } });
    if (url.endsWith("/logs")) return Response.redirect(JOB_LOG, 302);
    if (url.endsWith("/graphql")) return Response.json({ data: { viewer: { login: "paws" } } });
    return new Response(method === "HEAD" ? null : '{"number":7}', {
      headers: {
        "content-type": "application/json; charset=utf-8",
        etag: '"seven"',
        "x-ratelimit-remaining": "4999",
        "set-cookie": "session=1",
        "x-oauth-scopes": "repo",
      },
    });
  });
  const headers = {
    accept: "application/vnd.github.v3.diff",
    "x-github-api-version": "2022-11-28",
    "if-none-match": '"six"',
    cookie: "agent=1",
    "x-http-method-override": "DELETE",
  };
  const pull = await f.ask("GET", `${PULL}?per_page=1`, { headers });
  expect(await pull.text()).toBe('{"number":7}');
  expect(Object.fromEntries(pull.headers)).toMatchObject({
    "content-type": "application/json; charset=utf-8",
    etag: '"seven"',
    "x-ratelimit-remaining": "4999",
    "cache-control": "no-store",
  });
  expect(pull.headers.has("set-cookie") || pull.headers.has("x-oauth-scopes")).toBe(false);
  expect(f.host.asked[0]).toEqual({
    method: "GET",
    url: `${API}${PULL}?per_page=1`,
    headers: {
      accept: "application/vnd.github.v3.diff",
      "x-github-api-version": "2022-11-28",
      "if-none-match": '"six"',
      "user-agent": "paws",
      authorization: `Bearer ${READ_TOKEN}`,
    },
    body: "",
  });
  expect((await f.ask("HEAD", PULL)).status).toBe(200);

  const query = await f.ask("POST", "/graphql", graphql("{ viewer { login } }"));
  expect(await query.json()).toEqual({ data: { viewer: { login: "paws" } } });

  const log = await f.ask("GET", "/repos/acme/widgets/actions/jobs/9/logs", { headers });
  expect([log.status, await log.text(), log.headers.get("etag")]).toEqual([
    200,
    "log line\n",
    '"log"',
  ]);
  expect(f.host.asked.at(-1)).toEqual({
    method: "GET",
    url: JOB_LOG,
    headers: { "user-agent": "paws" },
    body: "",
  });

  expect(f.host.minted).toEqual([
    {
      url: `${API}/app/installations/2/access_tokens`,
      permissions: AGENT_READ_PERMISSIONS,
      repositories: ["widgets"],
    },
  ]);
  expect(new Set(f.observed.map(({ route }) => route))).toEqual(
    new Set(["/v1/runs/:id/code-host-read"]),
  );
  const answers = [pull, query, log].map((answer) => JSON.stringify([...answer.headers]));
  expect([...answers, ...f.journal].join("\n")).not.toContain(READ_TOKEN);
});

test("a write and a request that isn't a readable query get a reason and never reach GitHub", async () => {
  const f = await open(() => Response.json({}));
  const only = "Paws lets the agent read GitHub, not change it.";
  const unread = "Paws can't read this GraphQL request.";
  const mutation = 'mutation Close { closeIssue(input: { issueId: "1" }) { clientMutationId } }';
  const both = `query Look { viewer { login } } ${mutation}`;
  const address = "Paws takes a GraphQL request only in its body, not in its address.";
  const refusals: [string, string, Parameters<typeof f.ask>[2], string][] = [
    ["POST", "/repos/acme/widgets/issues", { body: '{"title":"private words"}' }, only],
    ["DELETE", "/installation/token", {}, only],
    ["PATCH", PULL, {}, only],
    ["POST", "/graphql", graphql(mutation), only],
    ["POST", "/graphql", graphql(both, { operationName: "Close" }), only],
    ["POST", "/graphql", graphql(both), only],
    ["POST", "/graphql", graphql("subscription { x }"), only],
    ["POST", "/graphql", graphql(both, { operationName: "Other" }), unread],
    ["POST", "/graphql", graphql("fragment F on User { login }"), unread],
    ["POST", "/graphql", graphql("mutation {"), unread],
    ["POST", "/graphql", graphql("{a".repeat(80_000)), unread],
    ["POST", "/graphql", { body: `[${graphql("{ a }").body}]` }, unread],
    ["POST", "/graphql", {}, unread],
    ["POST", `/graphql?query=${encodeURIComponent(mutation)}`, graphql("{ a }"), address],
  ];
  for (const [method, path, options, reason] of refusals) {
    const answer = await f.ask(method, path, options);
    expect(answer.status).toBe(403);
    expect(((await answer.json()) as { message: string }).message).toStartWith(reason);
  }
  expect(f.host.asked).toEqual([]);
  expect(f.host.minted).toEqual([]);
  const lines = f.journal.filter((line) => line.includes("code-host-read refused run=run "));
  expect(lines).toHaveLength(refusals.length);
  expect(lines[0]).toContain(`reason=${only}`);
  expect(f.journal.join("\n")).not.toMatch(/private words|closeIssue/);

  const look = await f.ask("POST", "/graphql", graphql(both, { operationName: "Look" }));
  expect(look.status).toBe(200);
  expect(JSON.parse(f.host.asked[0]!.body)).toEqual({ query: both, operationName: "Look" });
});

test("GitHub gets only the GraphQL fields that Paws checked", async () => {
  const f = await open(() => Response.json({}));
  const body = '{"query":"mutation { x }","query":"{ viewer { login } }","extensions":{"a":1}}';
  expect((await f.ask("POST", "/graphql", { body })).status).toBe(200);
  expect(f.host.asked[0]!.body).toBe('{"query":"{ viewer { login } }"}');
});

test("only the running turn's own grant can read", async () => {
  const f = await open(() => Response.json({}));
  const status = async (options: Parameters<typeof f.ask>[2]) =>
    (await f.ask("GET", PULL, options)).status;
  expect(await status({ token: "o".repeat(43) })).toBe(403);
  expect(await status({ token: "short" })).toBe(403);
  expect(await status({ generation: "2" })).toBe(409);
  expect(await status({ generation: "0" })).toBe(403);
  expect(await status({ run: "review" })).toBe(403);
  expect(await status({ run: "conversation" })).toBe(403);
  const path = `${f.origin}/v1/runs/run/code-host-read`;
  const headers = {
    authorization: `Bearer ${READ_GRANT}`,
    "x-paws-read-generation": "1",
    "x-paws-read-method": "GET",
    "x-paws-read-path": PULL,
  };
  const other = await f.http(new Request(path, { method: "POST", headers }), "other-runner");
  expect(other!.status).toBe(403);
  f.state.ended = true;
  const ended = await f.ask("GET", PULL);
  expect([ended.status, await ended.json()]).toEqual([409, { message: "This turn has ended." }]);
  expect(f.host.asked).toEqual([]);
});

test("the next page of a list can be read from the link header", async () => {
  const next = `${API}/repositories/1/issues?page=2`;
  const f = await open(({ url }) =>
    url === next
      ? Response.json([{ number: 2 }])
      : Response.json([{ number: 1 }], { headers: { link: `<${next}>; rel="next"` } }),
  );
  const first = await f.ask("GET", "/repos/acme/widgets/issues");
  const link = /<([^>]+)>; rel="next"/.exec(first.headers.get("link")!)![1]!;
  const { pathname, search } = new URL(link);
  expect(await (await f.ask("GET", `${pathname}${search}`)).json()).toEqual([{ number: 2 }]);
});

test("a renamed repository is followed on GitHub, and a second storage address isn't", async () => {
  const f = await open(({ url }) => {
    if (url.endsWith("/old")) return Response.redirect(`${API}/repositories/1`, 301);
    if (url.endsWith("/plain")) return Response.redirect("http://logs.example.invalid/x", 302);
    if (url.endsWith("/twice")) return Response.redirect(JOB_LOG, 302);
    if (url === JOB_LOG) return Response.redirect("https://other.example.invalid/x", 302);
    return Response.json({ id: 1 });
  });
  expect(await (await f.ask("GET", "/repos/acme/old")).json()).toEqual({ id: 1 });
  expect(f.host.asked.at(-1)!.headers.authorization).toBe(`Bearer ${READ_TOKEN}`);
  expect((await f.ask("GET", "/repos/acme/plain")).status).toBe(503);
  expect((await f.ask("GET", "/repos/acme/twice")).status).toBe(503);
  expect(f.host.asked.at(-1)!.url).toBe(JOB_LOG);
});

test("GitHub's errors pass through without the token, and an outage asks to try again", async () => {
  const f = await open(({ url, headers }) => {
    if (url.endsWith("/missing"))
      return Response.json({ message: "Not Found", sent: headers.authorization }, { status: 404 });
    if (url.endsWith("/expired")) return Response.json({}, { status: 401 });
    if (url.endsWith("/same")) return new Response(null, { status: 304 });
    throw new Error(`connection lost for ${READ_TOKEN}`);
  });
  const missing = await f.ask("GET", "/repos/acme/missing");
  const said = (await missing.json()) as { message: string };
  expect([missing.status, said.message]).toEqual([404, "Not Found"]);
  expect((await f.ask("GET", "/repos/acme/same")).status).toBe(304);
  const lost = await f.ask("GET", "/repos/acme/lost");
  expect(lost.status).toBe(503);
  expect(JSON.stringify([said, await lost.json(), f.journal])).not.toContain(READ_TOKEN);

  expect(f.host.minted).toHaveLength(1);
  expect((await f.ask("GET", "/repos/acme/expired")).status).toBe(503);
  await f.ask("GET", "/repos/acme/missing");
  expect(f.host.minted).toHaveLength(2);
});

test("one token serves many reads until the GitHub App is connected again", async () => {
  const f = await open(() => Response.json({}));
  await Promise.all([1, 2, 3].map(() => f.ask("GET", PULL)));
  expect(f.host.minted).toHaveLength(1);
  f.current.app = { ...f.current.app, installationId: "3" };
  await f.ask("GET", PULL);
  expect(f.host.minted).toHaveLength(2);
});

test("an answer over 20 MB breaks off, and a request over 256 KB is refused", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  const f = await open(() => {
    let sent = 0;
    return new Response(
      new ReadableStream({
        pull: (controller) => (sent++ < 21 ? controller.enqueue(chunk) : controller.close()),
      }),
    );
  });
  const big = await f.ask("GET", "/repos/acme/widgets/zipball");
  expect(big.status).toBe(200);
  await expect(big.arrayBuffer()).rejects.toThrow();
  const body = new Uint8Array(CODE_HOST_READ_BODY_LIMIT + 1);
  expect((await f.ask("POST", "/graphql", { body })).status).toBe(413);
  expect(f.host.asked).toHaveLength(1);
});

test("a code host without this part says so", async () => {
  const paws = await openCodeHostRead(undefined);
  cleanup.push(paws.close);
  const answer = await asking(paws)("GET", PULL);
  expect([answer.status, await answer.json()]).toEqual([
    404,
    { message: "`gh` isn't available for this code host" },
  ]);
});
