import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const now = Date.parse(SCREEN_NOW);
const MINUTE = 60_000;

const view = {
  projects: [
    { id: "platform", name: "Platform" },
    { id: "mobile", name: "Mobile app" },
  ],
  eventTypes: [
    "question.opened",
    "question.answered",
    "needs_input.reminder",
    "pull_request.opened",
    "pull_request.ready",
    "pull_request.merged",
    "item.failed",
    "item.cancelled",
  ],
  setup: null,
  subscriptions: [
    {
      id: "hoot",
      url: "https://hoot.example.com/callbacks/paws",
      projectId: null,
      events: ["question.opened", "needs_input.reminder", "pull_request.ready", "item.failed"],
      enabled: true,
      verified: true,
      deliveries: [
        {
          eventId: "1",
          type: "question.opened",
          status: "delivered",
          attemptedAt: now - 4 * MINUTE,
        },
        {
          eventId: "2",
          type: "pull_request.ready",
          status: "retrying",
          attemptedAt: now - 11 * MINUTE,
        },
        { eventId: "3", type: "item.failed", status: "failed", attemptedAt: now - 95 * MINUTE },
      ],
    },
    {
      id: "chat",
      url: "https://hooks.example.com/paws/mobile",
      projectId: "mobile",
      events: ["pull_request.merged"],
      enabled: false,
      verified: false,
      deliveries: [],
    },
  ],
};

const path = "/workspace/webhooks";
const settings = "/api/settings/webhooks";
const pending = {
  ...view,
  setup: {
    state: "issued",
    projectId: null,
    events: ["question.opened", "pull_request.ready"],
    callbackOrigin: "https://hoot.example.com",
    expiresAt: now + 10 * MINUTE,
  },
};

export default [
  { name: "workspace-webhooks", path, api: { ...statusApi(), [settings]: view } },
  {
    name: "workspace-webhooks-subscriptions",
    path,
    api: { ...statusApi(), [settings]: pending },
    async act(page) {
      await page.locator('[data-webhook-action="rotate"]').first().click();
    },
  },
  {
    name: "workspace-webhooks-empty",
    path,
    api: { ...statusApi(), [settings]: { ...view, subscriptions: [] } },
  },
  {
    name: "workspace-webhooks-narrow",
    path,
    api: { ...statusApi(), [settings]: pending },
    widths: [390],
  },
] satisfies Screen[];
