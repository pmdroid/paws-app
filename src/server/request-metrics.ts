import { journalCaught } from "../journal";
import type { MetricsRecorder } from "../metrics";

const ROUTES = `
/dashboard /dashboard/:page /dashboard/runs/:id/transcript /dashboard/assets/:file / /status
/status/:page /evidence/:id /api/overview /api/setup /api/issues /api/issues/:id
/api/issues/:id/attempts/:attempt/checks/:check/log /api/questions /api/questions/:id
/api/merge-queue /api/evidence /api/evidence/:id/metadata /api/evidence/:id /api/evidence/*
/api/notebooks /api/notebooks/:kind/:id /api/notebooks/:kind/:id/edits
/api/notebooks/:kind/:id/undo /api/aliases/:kind/:id /api/status /api/status/items/:id
/api/closeout-artifact /api/runs/transcript /api/linear/artifacts/* /api/linear/sessions
/api/link-asks /api/questions/answer /api/execution-controls /api/blocker-checks /api/fix-records
/api/findings /api/finding-groups /api/review-findings/issues /api/visual-review-changes
/api/settings/agents /api/settings/brief /api/settings/brief/preview
/api/settings/agent-updates /api/settings/alerts /api/settings/alerts/slack-channels /api/settings/alerts/test /api/settings/findings /api/settings/hooks /api/settings/issue-vm /api/settings/splits /api/settings/planning /api/settings/experimental
/api/settings/linear-session
/api/settings/model-prices /api/settings/runner-prices /api/settings/cost-export /api/settings/cost-export/check /api/settings/cost-export/run /api/settings/cost-export/runs /api/settings/vm-sizes /api/settings/merging /api/settings/skills /api/settings/time-limits
/api/settings/github-access /api/settings/storage /api/settings/closeout-summary
/api/settings/runner-packages /api/settings/issue-vm/members
/api/settings/issue-vm/grants /api/settings/issue-vm/spend /api/settings/issue-vm/grants/:id
/api/settings/runner-vm-keys /api/settings/linear-client/webhook-secret /api/settings/linear-client
/api/settings/vm-providers /api/settings/vm-providers/check /api/settings/doctor
/api/settings/storage/check /api/settings/telemetry /api/settings/telemetry/check
/api/settings/mcp-servers /api/settings/mcp-servers/:id /api/settings/mcp-servers/:id/refresh /api/settings/mcp-servers/:id/connection /api/settings/mcp-servers/:id/connection/refresh /api/settings/mcp-servers/:id/connection/test
/api/settings/connections /api/settings/connections/:id
/api/settings/slack-model /api/settings/slack-model/key /api/settings/slack-model/check
/api/settings/slack-model/activation
/api/metrics /api/metrics/stages /api/alerts /api/costs /api/settings/storage-usage /api/settings/storage-usage/refresh
/api/settings/storage-cleanup /api/settings/storage-cleanup/preview
/api/settings/storage-cleanup/run /api/settings/storage-cleanup/history
/api/settings/probes/collect /api/retros/settings
/api/retros/schedule /api/retros/runs /api/retros/preview /api/retros/history
/api/retros/reports/:id /api/retros/reports/:id/digest /api/retros/reports/:id/report
/api/retros/reports/:id/prompt /api/retros/reports/:id/settings
/api/retros/reports/:id/items/:item/evidence /api/improvements /api/improvements/:id
/api/improvements/:id/decision /api/improvements/attention /api/improvements/:id/follow-through
/api/improvements/:id/delegate /api/improvements/:id/verification /api/improvements/:id/criterion
/api/improvements/:id/recovery /api/improvements/:id/deliveries/:delivery/retry
/api/improvements/:id/deliveries/:delivery/cancel
/api/improvements/:id/deliveries/:delivery/destination /api/runners /api/runners/:id/vm-host
/api/vm-hosts
/api/runners/enrollments /api/runners/usage /api/runners/models
/api/runners/coding-agents/update-all /api/runners/:id/coding-agents/:agent/update
/api/runners/:id/status /api/runners/:id/health /api/runners/:id/concurrency
/api/runners/:id/repositories /api/runners/:id/policy /api/runners/:id/fix-slots
/api/runners/:id/priority
/api/runners/:id/sessions/move /api/runners/:id/sessions/:session/move /api/runners/vm
/api/runners/vm/delete /api/runners/vm/retry /api/runners/vm/pool /api/runners/vm/pools /api/runners/issue-vms
/api/runners/agent-accounts /api/runners/agent-accounts/order
/api/runners/agent-accounts/:id/extra-usage /api/runners/agent-accounts/:id/enabled
/api/runners/agent-accounts/:id /api/runners/agent-accounts/:id/sign-in
/api/runners/agent-accounts/:id/device /api/runners/agent-accounts/:id/credential
/api/runners/agent-accounts/:id/token /api/runners/agent-accounts/:id/api-key
/api/runners/agent-accounts/:id/google-sign-in /api/runners/agent-accounts/:id/google-terms
/api/runner-enrollments /api/auth/session /api/auth/logout /api/workspaces /api/workspaces/select
/api/workspaces/members /api/workspaces/repositories /api/workspaces/audit
/api/workspaces/decisions /api/workspaces/github-attribution /api/workspaces/github-integration
/api/workspaces/github-connect /api/workspaces/github-app
/api/workspaces/github-app/webhook-secret /api/workspaces/github-setup /setup
/auth/linear /auth/linear/callback /auth/linear/install/callback /auth/github-app/callback
/auth/github-attribution/callback /oauth/slack/callback /oauth/slack/link /api/workspaces/slack
/api/workspaces/slack/connect /api/workspaces/slack/adopt /api/workspaces/slack/link
/api/workspaces/slack/links /api/workspaces/slack/disclosure /api/workspaces/slack/channel /api/settings/slack-app /onboard/:id
/oauth/sentry/callback /api/workspaces/sentry /api/workspaces/sentry/install
/api/workspaces/sentry/service-account /api/workspaces/sentry/:id/projects
/onboard/:id/github /onboard/* /health /webhooks /webhooks/linear /webhooks/github
/webhooks/slack /webhooks/sentry /dashboard/*
`
  .trim()
  .split(/\s+/)
  .map((pattern) => ({ pattern, parts: pattern.split("/") }));

function rank(parts: readonly string[]): string {
  return parts.map((part) => (part === "*" ? "2" : part.startsWith(":") ? "1" : "0")).join("");
}

function matches(pattern: readonly string[], parts: readonly string[]): boolean {
  const wildcard = pattern.at(-1) === "*";
  const fixed = wildcard ? pattern.length - 1 : pattern.length;
  if (wildcard ? parts.length <= fixed : parts.length !== fixed) return false;
  return pattern
    .slice(0, fixed)
    .every((part, index) => (part.startsWith(":") ? parts[index] !== "" : part === parts[index]));
}

export function routeName(path: string): string {
  const parts = path.split("/");
  let best: { pattern: string; rank: string } | null = null;
  for (const route of ROUTES) {
    if (!matches(route.parts, parts)) continue;
    const routeRank = rank(route.parts);
    if (best === null || routeRank < best.rank) best = { pattern: route.pattern, rank: routeRank };
  }
  return best?.pattern ?? "other";
}

function measured(response: Response, record: (bytes: number) => void): Response {
  const length = response.headers.get("content-length");
  if (length !== null && Number.isFinite(Number(length))) {
    record(Number(length));
    return response;
  }
  if (response.body === null || [204, 205, 304].includes(response.status)) {
    record(0);
    return response;
  }
  const reader = response.body.getReader();
  let bytes = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read().catch((error: unknown) => {
        journalCaught(error, "serve.responseBytes", null);
        throw error;
      });
      if (chunk.done) {
        controller.close();
        record(bytes);
        return;
      }
      bytes += chunk.value.byteLength;
      controller.enqueue(chunk.value);
    },
    cancel(reason) {
      record(bytes);
      return reader.cancel(reason);
    },
  });
  return new Response(body, response);
}

export type RequestMetrics = Pick<MetricsRecorder, "recordDuration">;

export function observeRequest(
  metrics: RequestMetrics,
  request: Request,
  operation: Promise<Response>,
): Promise<Response> {
  const started = performance.now();
  const labels = (status: number) => ({
    route: routeName(new URL(request.url).pathname),
    method: request.method,
    status_class: `${Math.floor(status / 100)}xx`,
  });
  return operation.then(
    (response) => {
      const observed = labels(response.status);
      metrics.recordDuration("http.request", observed, performance.now() - started);
      return measured(response, (bytes) =>
        metrics.recordDuration("http.response_bytes", observed, bytes),
      );
    },
    (error: unknown) => {
      metrics.recordDuration("http.request", labels(500), performance.now() - started);
      throw error;
    },
  );
}
