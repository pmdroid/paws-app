import { z } from "zod";
import { button, extension, page, PLUGIN_API_VERSION } from "../../../src/plugins/api";
import { isSigned, ticketOf } from "./message";
import { planner } from "./planner";
import { settings, type Settings } from "./settings";
import { needs, plan, receive, tickets } from "./tickets";

const form = z.strictObject(plan);
const ASKED = {
  queued: "Paws writes a new plan. The one you see counts until then.",
  running: "Paws already writes a plan for this ticket.",
} as const;
const NOT_ASKED = {
  off: "Background helpers are off. Turn them on in the settings, or write the plan yourself with Edit plan.",
  limit:
    "The limit for background helpers is reached. Try again later, or write the plan yourself with Edit plan.",
} as const;

export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "triage",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs,
      settings,
      hosts: ["app.usepylon.com"],
      worksWith: [
        {
          with: "background-helpers",
          label: "Background helpers",
          for: "They write the plans. The text of each ticket goes to the provider that you choose there.",
        },
        {
          with: "agent-tool:mcp",
          label: "Datadog",
          for: "Lets a plan look at logs and traces. Use a service access token that may only read (mcp_read). Change the address if your Datadog isn't on datadoghq.com.",
          optional: true,
          entry: {
            value: {
              ...{ id: "datadog", url: "https://mcp.datadoghq.com/v1/mcp", format: "bearer" },
              tools: [
                ...["search_datadog_logs", "search_datadog_spans"],
                ...["get_datadog_trace", "search_datadog_incidents"],
              ],
              ...{ roles: ["helper"], enabled: true },
            },
            must: { roles: ["helper"] },
          },
        },
        {
          with: "agent-tool:mcp",
          label: "Sentry",
          for: "Lets a plan look at errors. As the key, save the word Sentry-Bearer, a space and a Sentry token that may only read. The Sentry plugin itself only turns alerts into proposals, and Triage doesn't read through it.",
          optional: true,
          entry: {
            value: {
              ...{ id: "sentry", url: "https://mcp.sentry.dev/mcp", format: "plain" },
              ...{ tools: ["search_issues"], roles: ["helper"], enabled: true },
            },
            must: { roles: ["helper"] },
          },
        },
      ],
    },
    data: [tickets],
    helper: planner,
    request: async (paws, message) => {
      const key = await paws.secret("signing-key");
      if (!key || !isSigned(message, key)) return { verified: false };
      const ticket = ticketOf(message.body);
      const { tag } = (await paws.settings()) as Settings;
      if (ticket?.tags.includes(tag)) await receive(paws, ticket);
      return { verified: true };
    },
    page: page(needs, {
      title: "Triage",
      icon: "inbox",
      shows: tickets,
      columns: ["ticket", "number", "status", "repository", "arrived", "link"],
      filters: ["open", "status"],
      sort: { by: "arrived", order: "down" },
      adminOnly: true,
      buttons: {
        go: button(needs, tickets, {
          label: "Go",
          question:
            "The title, the plan, the points under Done when and the repository leave Triage, and a coding agent starts at once. Do they hold no customer details?",
          form,
          when: { status: "ready" },
          run: (paws, press) => {
            const { title, plan: brief, accept, repository } = press.form;
            return paws.start.work(
              press,
              { title, brief, accept, repository },
              { ...press.form, status: "started", open: false },
            );
          },
        }),
        edit: button(needs, tickets, {
          label: "Edit plan",
          form,
          when: { open: true },
          run: (_paws, press) =>
            press.change({ ...press.form, status: "ready", missing: undefined }),
        }),
        again: {
          label: "Plan again",
          when: { open: true },
          run: async (paws, { row }) => {
            const asked = await paws.helper.start({ key: row.key });
            return asked === "off" || asked === "limit"
              ? { kind: "refused", reason: NOT_ASKED[asked] }
              : { kind: "done", message: ASKED[asked] };
          },
        },
        dismiss: {
          label: "Dismiss",
          when: { open: true },
          run: (_paws, { change }) => change({ status: "dismissed", open: false }),
        },
      },
    }),
  });
