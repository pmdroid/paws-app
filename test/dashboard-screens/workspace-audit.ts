import { statusApi, type Screen } from "./screen";

const entry = (
  id: number,
  action: string,
  actorName: string | null,
  subject: string,
  createdAt: string,
) => ({ id, actorId: null, actorName, action, subject, createdAt: Date.parse(createdAt) });

const api = {
  ...statusApi(),
  "/api/workspaces/audit": {
    entries: [
      entry(9, "repositories.changed", "Aisha Khan", "workspace", "2026-10-09T18:13:00.000Z"),
      entry(8, "session.created", "Aisha Khan", "admin", "2026-10-09T18:13:00.000Z"),
      entry(7, "membership.synced", "Bo Lindqvist", "member", "2026-10-09T18:13:00.000Z"),
      entry(6, "member.role_changed", "Aisha Khan", "Mei Tanaka", "2026-10-08T09:02:00.000Z"),
      entry(5, "github.webhook_secret.rotated", null, "github-integration", "2026-10-07T16:48:00Z"),
      entry(4, "member.revoked", "Aisha Khan", "Ines Moreau", "2026-09-18T15:20:00.000Z"),
      entry(3, "github.connect.started", "Aisha Khan", "workspace", "2025-12-02T18:13:00.000Z"),
    ],
    nextBefore: 3,
  },
};

export default [
  { name: "workspace-audit", path: "/workspace/audit", api, ready: "[data-audit-table]" },
  {
    name: "workspace-audit-empty",
    path: "/workspace/audit",
    api: { ...api, "/api/workspaces/audit": { entries: [], nextBefore: null } },
    ready: "[data-audit-table]",
    widths: [1440],
  },
] satisfies Screen[];
