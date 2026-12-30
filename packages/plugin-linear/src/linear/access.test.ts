import { expect, test } from "bun:test";
import { createLinearAccessReads } from "./access";

test("project pages verify the installation and filter teams without using their IDs as project IDs", async () => {
  const viewer = { id: "app", app: true, organization: { id: "org" } };
  let query: Record<string, unknown> | undefined;
  const projects = {
    nodes: [
      { id: "p-1", name: "Platform", teams: { nodes: [{ id: "team" }] } },
      { id: "p-2", name: "Private", teams: { nodes: [{ id: "outside" }] } },
    ],
    pageInfo: { hasNextPage: true, endCursor: "more" },
  };
  const access = createLinearAccessReads(
    {
      async query(document, variables) {
        if (document.includes("PawsInstallation")) return { viewer };
        if (document.includes("PawsRepositoryTeams"))
          return {
            viewer,
            teams: {
              nodes: [
                { id: "team", name: "Team", key: "TM" },
                { id: "other", name: "Other", key: "OT" },
              ],
              pageInfo: { hasNextPage: false },
            },
          };
        query = variables;
        return { viewer, projects };
      },
    },
    "client",
  );
  const scope = { cursor: "first", appUserId: "app", organizationId: "org", team: "TM" };
  expect(await access.projects!(scope)).toEqual({
    items: [{ id: "p-1", name: "Platform" }],
    next: "more",
  });
  expect(query).toEqual({ ids: ["team"], after: "first" });
  await expect(access.projects!({ ...scope, organizationId: "wrong" })).rejects.toThrow(
    "installation changed",
  );
  await expect(access.projects!({ ...scope, cursor: "more" })).rejects.toThrow("did not advance");
});
