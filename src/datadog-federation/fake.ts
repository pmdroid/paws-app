import type { CallerIdentityProof } from "../aws-connection";
import { datadogUrl, type DatadogEndpoint, type DatadogFetch } from "./api";
import { DATADOG_SITES, datadogApiOrigin, type DatadogSite } from "./config";

export type FakeDatadogAccount = {
  id: string;
  email: string;
  serviceAccount: boolean;
  disabled?: boolean;
  monitorsRead?: boolean;
};

export type FakeDatadogMapping = {
  orgUuid: string;
  arnPattern: string;
  account: FakeDatadogAccount;
};

export type FakeDatadogCall = {
  site: DatadogSite | null;
  method: string;
  path: string;
  token: string | null;
  status: number;
};

const decode = (text: string) => Buffer.from(text, "base64").toString("utf8");

function matches(pattern: string, arn: string): boolean {
  return pattern.endsWith("*") ? arn.startsWith(pattern.slice(0, -1)) : arn === pattern;
}

export function fakeDatadog(options: {
  site: DatadogSite;
  identify: (proof: CallerIdentityProof) => { arn: string };
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const calls: FakeDatadogCall[] = [];
  const mappings: FakeDatadogMapping[] = [];
  const monitors: Record<string, unknown>[] = [];
  const tokens = new Map<
    string,
    { orgUuid: string; account: FakeDatadogAccount; expiresAt: number; site: DatadogSite }
  >();
  const state = {
    tokenSeconds: 900,
    revoked: new Set<string>(),
    answerOrg: null as string | null,
  };

  const reply = (body: unknown, status = 200) => Response.json(body, { status });

  function holder(site: DatadogSite, headers: Headers) {
    const token = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1] ?? null;
    const held = token === null ? undefined : tokens.get(token);
    const usable =
      held !== undefined &&
      held.site === site &&
      held.expiresAt > now() &&
      !state.revoked.has(token!) &&
      held.account.disabled !== true;
    return { token, held: usable ? held : null };
  }

  function exchange(site: DatadogSite, headers: Headers): Response {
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
    const mapping = mappings.find(
      (entry) => entry.orgUuid === orgUuid && matches(entry.arnPattern, arn),
    );
    if (mapping === undefined || site !== options.site)
      return reply({ errors: ["Forbidden"] }, 403);
    const accessToken = `DD-FED-TOKEN-${tokens.size + 1}`;
    const expiresAt = now() + state.tokenSeconds * 1000;
    tokens.set(accessToken, { orgUuid, account: mapping.account, expiresAt, site });
    const expires = String(Math.floor(expiresAt / 1000));
    return reply({
      data: { type: "delegated_token", attributes: { access_token: accessToken, expires } },
    });
  }

  const fetch: DatadogFetch = async (url, init) => {
    const parsed = new URL(url);
    const site = DATADOG_SITES.find((entry) => datadogApiOrigin(entry) === parsed.origin) ?? null;
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const record = (response: Response, token: string | null = null) => {
      calls.push({ site, method, path: parsed.pathname, token, status: response.status });
      return response;
    };
    if (site === null) return record(reply({ errors: ["Not Found"] }, 404));
    const endpoint = (["token", "user", "monitors"] as DatadogEndpoint[]).find(
      (entry) => site !== null && datadogUrl(site, entry) === `${parsed.origin}${parsed.pathname}`,
    );
    if (method === "POST" && endpoint === "token") return record(exchange(site, headers));
    const { token, held } = holder(site, headers);
    if (held === null) return record(reply({ errors: ["Unauthorized"] }, 401), token);
    if (method === "GET" && endpoint === "user") {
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
    if (method === "GET" && endpoint === "monitors") {
      if (held.account.monitorsRead === false)
        return record(reply({ errors: ["Forbidden"] }, 403), token);
      return record(reply({ monitors, metadata: { total_count: monitors.length } }), token);
    }
    return record(reply({ errors: ["Not Found"] }, 404), token);
  };

  return { fetch, calls, mappings, monitors, tokens, state };
}
