import { journalCaught } from "../journal";
import type { MetricsRecorder } from "../metrics";
import { routes as agentsRoutes } from "./request-routes/agents";
import { routes as alertsRoutes } from "./request-routes/alerts";
import { routes as approvalsRoutes } from "./request-routes/approvals";
import { routes as authRoutes } from "./request-routes/auth";
import { routes as closeoutArtifactRoutes } from "./request-routes/closeout-artifact";
import { routes as costsRoutes } from "./request-routes/costs";
import { routes as evidenceRoutes } from "./request-routes/evidence";
import { routes as executionControlsRoutes } from "./request-routes/execution-controls";
import { routes as findingGroupsRoutes } from "./request-routes/finding-groups";
import { routes as findingsRoutes } from "./request-routes/findings";
import { routes as fixRecordsRoutes } from "./request-routes/fix-records";
import { routes as issuesRoutes } from "./request-routes/issues";
import { routes as linearRoutes } from "./request-routes/linear";
import { routes as linkAsksRoutes } from "./request-routes/link-asks";
import { routes as localRepositoriesRoutes } from "./request-routes/local-repositories";
import { routes as mergeQueueRoutes } from "./request-routes/merge-queue";
import { routes as mcpRoutes } from "./request-routes/mcp";
import { routes as metricsRoutes } from "./request-routes/metrics";
import { routes as needsInputRoutes } from "./request-routes/needs-input";
import { routes as notebooksRoutes } from "./request-routes/notebooks";
import { routes as otherRoutes } from "./request-routes/other";
import { routes as overviewRoutes } from "./request-routes/overview";
import { routes as pagesRoutes } from "./request-routes/pages";
import { routes as pluginPagesRoutes } from "./request-routes/plugin-pages";
import { routes as questionsRoutes } from "./request-routes/questions";
import { routes as repositoriesRoutes } from "./request-routes/repositories";
import { routes as reviewFindingsRoutes } from "./request-routes/review-findings";
import { routes as followUpsRoutes } from "./request-routes/follow-ups";
import { routes as runnerEnrollmentsRoutes } from "./request-routes/runner-enrollments";
import { routes as runnersRoutes } from "./request-routes/runners";
import { routes as runsRoutes } from "./request-routes/runs";
import { routes as sessionRoutes } from "./request-routes/session";
import { routes as settingsRoutes } from "./request-routes/settings";
import { routes as setupRoutes } from "./request-routes/setup";
import { routes as statusRoutes } from "./request-routes/status";
import { routes as stuckWorkRoutes } from "./request-routes/stuck-work";
import { routes as visualReviewChangesRoutes } from "./request-routes/visual-review-changes";
import { routes as vmHostsRoutes } from "./request-routes/vm-hosts";
import { routes as workRoutes } from "./request-routes/work";
import { routes as workspacesRoutes } from "./request-routes/workspaces";

const ROUTES = [
  ...agentsRoutes,
  ...alertsRoutes,
  ...approvalsRoutes,
  ...authRoutes,
  ...closeoutArtifactRoutes,
  ...costsRoutes,
  ...evidenceRoutes,
  ...executionControlsRoutes,
  ...findingGroupsRoutes,
  ...findingsRoutes,
  ...fixRecordsRoutes,
  ...issuesRoutes,
  ...linearRoutes,
  ...linkAsksRoutes,
  ...localRepositoriesRoutes,
  ...mergeQueueRoutes,
  ...mcpRoutes,
  ...metricsRoutes,
  ...needsInputRoutes,
  ...notebooksRoutes,
  ...otherRoutes,
  ...overviewRoutes,
  ...pagesRoutes,
  ...pluginPagesRoutes,
  ...questionsRoutes,
  ...repositoriesRoutes,
  ...reviewFindingsRoutes,
  ...followUpsRoutes,
  ...runnerEnrollmentsRoutes,
  ...runnersRoutes,
  ...runsRoutes,
  ...sessionRoutes,
  ...settingsRoutes,
  ...setupRoutes,
  ...statusRoutes,
  ...stuckWorkRoutes,
  ...visualReviewChangesRoutes,
  ...vmHostsRoutes,
  ...workRoutes,
  ...workspacesRoutes,
].map((pattern) => ({ pattern, parts: pattern.split("/") }));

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
