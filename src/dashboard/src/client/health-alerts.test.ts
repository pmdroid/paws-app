import { afterEach, describe, expect, test } from "bun:test";
import { emptyOverview } from "../live/overview";
import { parseHealthAlerts, renderHealthAlerts, type HealthAlert } from "./health-alerts";
import { createPageLoader } from "./page-loader";
import { render, type RenderModel } from "./render";
import { createResourceReader } from "./resource-reader";
import { setSettingsAdmin } from "./settings-pages";

const NOW = "2026-11-27T12:00:00.000Z";
const at = (minutes: number) => Date.parse(NOW) - minutes * 60_000;

const ALERTS: HealthAlert[] = [
  {
    id: "runner_http_4xx:/v1/commands",
    severity: "critical",
    title: "Runner route /v1/commands answered 42 client errors",
    detail: "/v1/commands answered 42 4xx responses in the last 10 minutes.",
    since: at(9),
    count: 42,
  },
  {
    id: "test_timeouts",
    severity: "warning",
    title: "Closeout tests timed out 3 times",
    detail: "Tests <timed> out.",
    since: at(90),
    count: 3,
  },
  {
    id: "idle",
    severity: "info",
    title: "Runners idle",
    detail: "2 free slots.",
    since: at(30),
    count: 2,
  },
];

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSettingsAdmin(false);
});

describe("health alert rows", () => {
  test("shows each alert with its severity, title, detail, since and count", () => {
    const html = renderHealthAlerts(parseHealthAlerts(ALERTS), NOW);
    expect(html).toContain('aria-label="Active alerts"');
    expect([...html.matchAll(/data-severity="(\w+)"/g)].map((match) => match[1])).toEqual([
      "critical",
      "warning",
      "info",
    ]);
    expect(html).toMatch(/ds-glyph-human.*?<\/svg>Critical/);
    expect(html).toContain("Runner route /v1/commands answered 42 client errors");
    expect(html).toContain("Tests &lt;timed&gt; out.");
    expect(html).toContain("Since 9m ago · count 42");
    expect(html).toContain("Since 1h 30m ago · count 3");
  });

  test("keeps alerts without a count visible and omits the count display", () => {
    const alert = { ...ALERTS[0]! };
    delete alert.count;
    const parsed = parseHealthAlerts([alert]);
    expect(parsed).toEqual([alert]);
    const html = renderHealthAlerts(parsed, NOW);
    expect(html).toContain(alert.title);
    expect(html).toContain("Since 9m ago");
    expect(html).not.toContain("count 42");
    expect(parseHealthAlerts([{ ...alert, count: "0" }])).toEqual([]);
  });

  test("renders nothing without alerts", () => {
    expect(renderHealthAlerts([], NOW)).toBe("");
    expect(renderHealthAlerts(undefined, NOW)).toBe("");
  });

  test("drops malformed entries", () => {
    expect(parseHealthAlerts([{ ...ALERTS[0], severity: "loud" }, null, ALERTS[2]])).toEqual([
      ALERTS[2]!,
    ]);
    expect(parseHealthAlerts({ alerts: ALERTS })).toEqual([]);
  });
});

test("loading Overview as an admin never requests health alerts", async () => {
  setSettingsAdmin(true);
  const fetched: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetched.push(String(input));
    return Response.json(ALERTS);
  }) as unknown as typeof fetch;
  const pages = createPageLoader({
    reader: () => "reader",
    signedIn: async () => true,
    resources: createResourceReader(async () => Response.json(emptyOverview(new Date(NOW)))),
  });
  expect(await pages.load({ view: "overview" })).toBe("applied");
  expect(fetched).toEqual([]);
});

test("Overview keeps setup, push outages and intake notices without health alerts", () => {
  const model = {
    route: { view: "overview" as const },
    phase: "ready" as const,
    error: null,
    engineUrl: null,
    alerts: ALERTS,
    setup: {
      role: "admin",
      linear: true,
      github: true,
      issueVms: false,
      issueVmAllowance: true,
      agent: false,
      delegated: false,
    },
    overview: {
      ...emptyOverview(new Date(NOW)),
      pushOutages: [
        {
          repository: "acme/paws",
          since: NOW,
          nextProbeAt: NOW,
          lastError: "Push denied",
          installationUrl: "https://github.com/settings/installations/22",
        },
      ],
      intake: [
        {
          issue: "PAS-1",
          title: "Waiting for intake",
          receivedAt: NOW,
          attempts: 0,
          nextAttemptAt: null,
          lastError: null,
        },
      ],
    },
  } satisfies RenderModel & { alerts: HealthAlert[] };
  const { content } = render(model);
  expect(content).not.toContain("data-alert=");
  expect(content).toContain("data-setup-checklist");
  expect(content).toContain("Push outage on acme/paws");
  expect(content).toContain("Intake: 1 waiting");
});
