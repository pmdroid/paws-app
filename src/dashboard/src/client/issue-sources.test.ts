import { expect, test } from "bun:test";
import { renderIssueSources, type IssueSource } from "./issue-sources";

const SCHEMA = {
  type: "object",
  required: ["owner"],
  properties: {
    owner: { type: "string", title: "Owner", description: "The account that owns the issues." },
    token: { type: "string", writeOnly: true, title: "Access token" },
    closed: { type: "boolean", title: "Include closed issues" },
    limit: { type: "integer" },
    mode: { type: "string", enum: ["labels", "assignee"], title: "Start work by" },
    repositories: { type: "array", items: { type: "string" }, title: "Repositories" },
  },
};

const source = (overrides: Partial<IssueSource> = {}): IssueSource => ({
  source: "github-issues",
  label: "GitHub Issues",
  state: "disconnected",
  account: null,
  connectedAt: null,
  problem: null,
  webhookPath: "/webhooks/issues/github-issues",
  webhookUrl: null,
  settings: { schema: SCHEMA, values: {}, secretsSet: [], problem: null },
  ...overrides,
});

test("a connected source shows its account, webhook address and a Disconnect button", () => {
  const html = renderIssueSources([
    source({
      state: "connected",
      account: { id: "42", name: "octo-org" },
      connectedAt: 1,
      webhookUrl: "https://paws.example.test/webhooks/issues/github-issues",
    }),
  ]);
  expect(html).toContain('<h2 class="ds-settings-section">GitHub Issues</h2>');
  expect(html).toContain('data-source-state="connected"');
  expect(html).toContain("Connected · octo-org</span>");
  expect(html).toContain(
    "data-source-webhook>https://paws.example.test/webhooks/issues/github-issues</code>",
  );
  expect(html).toContain('data-source-disconnect="github-issues"');
  expect(html).toContain(">Disconnect</button>");
  expect(html).not.toContain("data-source-connect=");
  expect(
    renderIssueSources([source({ state: "connected", account: { id: "42", name: null } })]),
  ).toContain("Connected · 42</span>");
});

test("a connected source that takes no work says why and keeps Disconnect", () => {
  const html = renderIssueSources([
    source({
      state: "connected",
      account: { id: "42", name: "octo-org" },
      problem: "The <app> was removed.",
    }),
  ]);
  expect(html).toContain("Not taking new work · octo-org</span>");
  expect(html).toContain("data-source-connection-problem>The &lt;app&gt; was removed.</p>");
  expect(html).toContain('data-source-disconnect="github-issues"');
});

test("a disconnected source shows Connect and a settings form for the supported fields", () => {
  const html = renderIssueSources([
    source({
      settings: {
        schema: SCHEMA,
        values: { owner: "octo-org", closed: true, limit: 5, mode: "assignee" },
        secretsSet: ["token"],
        problem: null,
      },
    }),
  ]);
  expect(html).toContain("Not connected</span>");
  expect(html).toContain('class="btn primary" type="button" data-source-connect');
  expect(html).not.toContain('data-source-connect="github-issues" disabled');
  expect(html).toContain("Owner (required)</label>");
  expect(html).toContain('value="octo-org"');
  expect(html).toContain("The account that owns the issues.");
  expect(html).toContain('type="password"');
  expect(html).toContain('placeholder="Saved"');
  expect(html).toContain('name="closed" checked');
  expect(html).toContain('type="number"');
  expect(html).toContain('value="5"');
  expect(html).toContain('<option value="assignee" selected>assignee</option>');
  expect(html).not.toContain("Repositories");
  expect(html).toContain(">Save settings</button>");
});

test("a settings problem is shown and Connect is disabled", () => {
  const html = renderIssueSources([
    source({
      settings: { schema: SCHEMA, values: {}, secretsSet: [], problem: "owner is required" },
    }),
  ]);
  expect(html).toContain("Fix these settings before connecting: owner is required");
  expect(html).toContain(
    'data-source-connect="github-issues" disabled aria-describedby="issue-source-github-issues-problem"',
  );
});

test("a schema with no supported properties renders no form", () => {
  const html = renderIssueSources([
    source({
      settings: {
        schema: { type: "object", properties: { list: { type: "array" } } },
        values: {},
        secretsSet: [],
        problem: null,
      },
    }),
    source({ source: "other", label: "Other", settings: { ...source().settings, schema: true } }),
  ]);
  expect(html).not.toContain("<form");
  expect(html).toContain('data-source-connect="other"');
});

test("a notice shows in the row of the source it is about", () => {
  const html = renderIssueSources([source(), source({ source: "other", label: "Other" })], {
    notice: { source: "other", text: "That sign-in expired. Connect again.", failed: true },
  });
  expect(html.split("data-source-notice")).toHaveLength(2);
  expect(html.indexOf("data-source-notice")).toBeGreaterThan(html.indexOf('"other"'));
});

test("no source plugins render nothing at all", () => {
  expect(renderIssueSources([])).toBe("");
  expect(renderIssueSources(null)).toBe("");
});

test("an access error is shown under a Sources heading", () => {
  const html = renderIssueSources(null, { error: "Workspace admin required." });
  expect(html).toContain(">Sources</h2>");
  expect(html).toMatch(/role="alert">.*Workspace admin required\./);
});

test("values are escaped", () => {
  const html = renderIssueSources([
    source({
      source: 'x"y',
      label: "<b>Evil</b>",
      state: "connected",
      account: { id: "1", name: "<img src=x>" },
      settings: {
        schema: SCHEMA,
        values: { owner: '"><script>' },
        secretsSet: [],
        problem: null,
      },
    }),
  ]);
  expect(html).toContain("&lt;b&gt;Evil&lt;/b&gt;");
  expect(html).toContain("Connected · &lt;img src=x&gt;");
  expect(html).toContain('data-source-disconnect="x&quot;y"');
  expect(html).toContain('value="&quot;&gt;&lt;script&gt;"');
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<b>Evil</b>");
});
