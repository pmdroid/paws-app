import { statusApi, type Screen } from "./screen";

const member = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id,
  name,
  email: `${name.split(" ")[0]!.toLowerCase()}@example.com`,
  role: "member",
  active: 1,
  revokedAt: null,
  revokedBy: null,
  revokedByName: null,
  lastSignInAt: Date.parse("2026-10-09T18:13:00.000Z"),
  runners: 0,
  openItems: 0,
  ...more,
});

const api = {
  ...statusApi(),
  "/api/workspaces/members": {
    members: [
      member("admin", "Aisha Khan", { role: "admin", runners: 2, openItems: 4 }),
      member("bo", "Bo Lindqvist", { runners: 1, openItems: 3 }),
      member("mei", "Mei Tanaka", {
        openItems: 1,
        lastSignInAt: Date.parse("2026-10-02T07:41:00.000Z"),
      }),
      member("tomas", "Tomas Rivera", { active: 0, lastSignInAt: null }),
      member("ines", "Ines Moreau", {
        revokedAt: Date.parse("2026-09-18T15:20:00.000Z"),
        revokedBy: "admin",
        revokedByName: "Aisha Khan",
        lastSignInAt: Date.parse("2026-09-17T10:05:00.000Z"),
      }),
    ],
  },
};

const ready = "[data-member]";

export default [
  { name: "workspace-members", path: "/workspace/members", api, ready },
  {
    name: "workspace-members-menu",
    path: "/workspace/members",
    api,
    ready,
    widths: [1440, 500],
    async act(page) {
      await page.getByRole("button", { name: /for Bo Lindqvist/ }).click();
    },
  },
  {
    name: "workspace-members-revoke",
    path: "/workspace/members",
    api,
    ready,
    widths: [1440],
    async act(page) {
      await page
        .locator('[data-member="bo"]')
        .getByRole("button", { name: "Revoke access" })
        .click();
      await page.getByRole("dialog").waitFor();
    },
  },
] satisfies Screen[];
