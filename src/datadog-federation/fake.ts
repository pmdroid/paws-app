import type { CallerIdentityProof } from "../aws-connection";
import { datadogUrl, type DatadogFetch } from "./api";
import type { DatadogSite } from "./config";

export type FakeDatadogAccount = {
  id: string;
  email: string;
  serviceAccount: boolean;
};

export type FakeDatadogMapping = {
  orgUuid: string;
  arnPattern: string;
  account: FakeDatadogAccount;
};

export type FakeDatadogCall = {
  path: string;
  token: string | null;
  status: number;
};

const decode = (text: string) => Buffer.from(text, "base64").toString("utf8");

export function fakeDatadog(options: {
  site: DatadogSite;
  identify: (proof: CallerIdentityProof) => { arn: string };
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const calls: FakeDatadogCall[] = [];
  const mappings: FakeDatadogMapping[] = [];
  const tokens = new Map<
    string,
    { orgUuid: string; account: FakeDatadogAccount; expiresAt: number }
  >();
  const state = {
    revoked: new Set<string>(),
    answerOrg: null as string | null,
    monitors: [] as Record<string, unknown>[],
  };

  const reply = (body: unknown, status = 200) => Response.json(body, { status });

  function holder(headers: Headers) {
    const token = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1] ?? null;
    const held = token === null ? undefined : tokens.get(token);
    const usable = held !== undefined && held.expiresAt > now() && !state.revoked.has(token!);
    return { token, held: usable ? held : null };
  }

  function exchange(headers: Headers): Response {
    const [body, encoded, method, url] = (
      /^Delegated (.+)$/.exec(headers.get("authorization") ?? "")?.[1] ?? ""
    ).split("|");
    let arn: string;
    let orgUuid: string;
    try {
      const signed = JSON.parse(decode(encoded ?? "")) as Record<string, string[]>;
      orgUuid = signed["x-ddog-org-id"]?.[0] ?? "";
      arn = options.identify({
        url: decode(url ?? ""),
        method: method as "POST",
        body: decode(body ?? ""),
        headers: signed,
      }).arn;
    } catch {
      return reply({ errors: ["Unauthorized"] }, 401);
    }
    const mapping = mappings.find((entry) => entry.orgUuid === orgUuid && entry.arnPattern === arn);
    if (mapping === undefined) return reply({ errors: ["Forbidden"] }, 403);
    const accessToken = `DD-FED-TOKEN-${tokens.size + 1}`;
    const expiresAt = now() + 900_000;
    tokens.set(accessToken, { orgUuid, account: mapping.account, expiresAt });
    const expires = String(Math.floor(expiresAt / 1000));
    return reply({
      data: { type: "delegated_token", attributes: { access_token: accessToken, expires } },
    });
  }

  const fetch: DatadogFetch = async (url, init) => {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const record = (response: Response, token: string | null = null) => {
      calls.push({ path: new URL(url).pathname, token, status: response.status });
      return response;
    };
    if (method === "POST" && url === datadogUrl(options.site, "token"))
      return record(exchange(headers));
    const { token, held } = holder(headers);
    if (held === null) return record(reply({ errors: ["Unauthorized"] }, 401), token);
    if (method === "GET" && url === datadogUrl(options.site, "user")) {
      const { account } = held;
      return record(
        reply({
          data: {
            id: account.id,
            type: "users",
            attributes: {
              email: account.email,
              service_account: account.serviceAccount,
              disabled: false,
            },
            relationships: { org: { data: { id: state.answerOrg ?? held.orgUuid, type: "orgs" } } },
          },
        }),
        token,
      );
    }
    if (method === "GET" && url.startsWith(`${datadogUrl(options.site, "monitors")}?`))
      return record(reply({ monitors: state.monitors }), token);
    return record(reply({ errors: ["Not Found"] }, 404), token);
  };

  return { fetch, calls, mappings, tokens, state };
}
