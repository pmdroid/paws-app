import {
  createMcpGrantSteps,
  insertMcpWorkOriginSteps,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import { seed } from "./pglite-fixtures";

/* Invariant: As if a connected app had asked for this work. */
export async function addedThroughMcp(db: Db, itemId = "ENG-1") {
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws-mcp", linearOrganizationId: "org-mcp", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-agent", linearUserId: "agent", name: "Al", email: "al@example.test" }),
  );
  await db.run(function* (q) {
    yield* upsertMcpClientSteps(q, {
      workspaceId: "ws-mcp",
      clientId: "https://agent.example/metadata.json",
      kind: "cimd",
      name: "Example agent",
      redirectUris: ["https://agent.example/callback"],
      createdAt: 0,
      metadataFetchedAt: 0,
    });
    yield* createMcpGrantSteps(q, {
      address: "/requests/mcp-access",
      id: "G1",
      workspaceId: "ws-mcp",
      userId: "user-agent",
      clientId: "https://agent.example/metadata.json",
      label: "Connection",
      scopes: ["paws:work:write"],
      repositories: null,
      expiresAt: Number.MAX_SAFE_INTEGER,
      now: 0,
    });
    yield* insertMcpWorkOriginSteps(q, {
      itemId,
      workspaceId: "ws-mcp",
      grantId: "G1",
      requestDigest: "digest",
      createdAt: 0,
    });
  });
}
