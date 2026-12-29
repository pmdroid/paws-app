import { send, readBody, ContractBodyError } from "../http-contract";
import { workflowContracts as routes } from "./http-contracts";
import type { WorkContextInput } from "../core";
import { journalCaught } from "../journal";
import { loadSettings, writeBriefTemplates, type BriefTemplates } from "../config";
import {
  isIssueKey,
  BRIEF_PLACEHOLDERS,
  briefSectionSizes,
  briefTemplateProblem,
  briefValues,
  defaultBriefTemplate,
  renderWorkContext,
} from "../core";
import type { QueueSettingsOptions } from "./handler";
import { localRequest, sameToken } from "./handler";

export const BRIEF_SETTINGS_PATH = "/api/settings/brief";
export const BRIEF_PREVIEW_PATH = "/api/settings/brief/preview";

export type BriefSettingsOptions = QueueSettingsOptions & {
  readRunValues: (identifier: string) => Promise<WorkContextInput | null>;
};

export async function handleBriefSettingsRequest(
  request: Request,
  options: BriefSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  const preview = url.pathname === BRIEF_PREVIEW_PATH;
  if (url.pathname !== BRIEF_SETTINGS_PATH && !preview) return null;
  const op = preview ? routes.preview : request.method === "PUT" ? routes.saveBrief : routes.brief;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, {
      error: "Brief settings are only available on the local Paws origin",
    });
  if (request.method === "GET" && !preview) return getBrief(options);
  if (request.method === "PUT" && !preview) return putBrief(request, options);
  if (request.method === "POST" && preview) return previewBrief(request, options);
  return send(op, 405, { error: "Method not allowed" });
}

function getBrief(options: BriefSettingsOptions): Response {
  try {
    return send(routes.brief, 200, listing(options));
  } catch (error) {
    journalCaught(error, "brief.handleBriefSettingsRequest.load", null);
    return send(routes.brief, 503, { error: "Brief settings could not be read" });
  }
}

async function putBrief(request: Request, options: BriefSettingsOptions): Promise<Response> {
  const op = routes.saveBrief;
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let body;
  try {
    body = await readBody(routes.saveBrief, request, 128 * 1024);
  } catch (error) {
    if (error instanceof ContractBodyError && error.issues.length)
      return send(op, 400, {
        error: error.issues[0]!.path.length
          ? "The brief template must be text, or null to reset it."
          : "Expected a JSON object",
      });
    journalCaught(error, "brief.handleBriefSettingsRequest.readJson", null);
    return send(op, 400, { error: "Expected a JSON body of at most 128 KiB" });
  }
  const template = body.template;
  if (typeof template === "string") {
    const problem = briefTemplateProblem(template);
    if (problem) return send(op, 400, { error: problem });
  }
  let previous: BriefTemplates;
  try {
    previous = stored(options.home);
  } catch (error) {
    journalCaught(error, "brief.handleBriefSettingsRequest.stored", null);
    return send(op, 503, { error: "Brief settings could not be read" });
  }
  if (previous.template === template) return send(op, 200, listing(options));
  try {
    await writeBriefTemplates(options.home, { template });
  } catch (error) {
    journalCaught(error, "brief.handleBriefSettingsRequest.write", null);
    const problem = error instanceof Error ? error.message : "";
    if (problem.startsWith("Unknown placeholder") || problem.startsWith("The brief template"))
      return send(op, 400, { error: problem });
    return send(op, 503, { error: "Brief settings could not be saved" });
  }
  await options.audit?.(
    "settings.brief",
    template === null ? "Reset the workspace brief template" : "Saved the workspace brief template",
  );
  return send(op, 200, listing(options));
}

async function previewBrief(request: Request, options: BriefSettingsOptions): Promise<Response> {
  const op = routes.preview;
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let body;
  try {
    body = await readBody(routes.preview, request, 128 * 1024);
  } catch (error) {
    if (error instanceof ContractBodyError && error.issues.length)
      return send(op, 400, {
        error: error.issues[0]!.path.length
          ? "The brief template must be text."
          : "Expected a JSON object",
      });
    journalCaught(error, "brief.preview.readJson", null);
    return send(op, 400, { error: "Expected a JSON body of at most 128 KiB" });
  }
  const problem = briefTemplateProblem(body.template);
  if (problem) return send(op, 400, { error: problem });
  if (typeof body.identifier !== "string" || !isIssueKey(body.identifier))
    return send(op, 400, { error: "Enter a work item such as PAS-864." });
  let run: WorkContextInput | null;
  try {
    run = await options.readRunValues(body.identifier);
  } catch (error) {
    if (request.signal.aborted) return send(op, 400, { error: "The preview was cancelled." });
    journalCaught(error, "brief.preview.readRunValues", null);
    return send(op, 502, { error: "The work item could not be read." });
  }
  if (!run) return send(op, 404, { error: `No work item is named ${body.identifier}.` });
  let text: string;
  try {
    text = renderWorkContext(body.template, run);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The brief template is invalid.";
    return send(op, 400, { error: message });
  }
  return send(op, 200, {
    identifier: body.identifier,
    text,
    total: text.length,
    sections: briefSectionSizes(body.template, briefValues(run)),
  });
}

function stored(path: string): BriefTemplates {
  return { template: loadSettings(path).briefTemplate ?? null };
}

function listing(options: BriefSettingsOptions) {
  return {
    template: stored(options.home).template,
    defaultTemplate: defaultBriefTemplate(),
    placeholders: BRIEF_PLACEHOLDERS,
  };
}
