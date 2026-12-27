import type { AcceptedLinearEvent } from "./events";
import type { LinearClient } from "./graphql";
import { isRecord, readString } from "./read";

export type LinearMemberIdentity = {
  userId: string;
  organizationId: string;
  active: boolean;
  guest: boolean;
  admin: boolean;
  teamIds: readonly string[];
};

export interface LinearMembershipReads {
  installation(
    signal?: AbortSignal,
  ): Promise<{ id: string; name: string; appUserId?: string | null }>;
  member(
    organizationId: string,
    userId: string,
    signal?: AbortSignal,
  ): Promise<LinearMemberIdentity>;
}

const MEMBER_QUERY = `query PawsBrowserMembership($id: String!, $after: String) {
  viewer { app organization { id } }
  user(id: $id) {
    id active guest admin organization { id }
    teams(first: 100, after: $after) { nodes { id } pageInfo { hasNextPage endCursor } }
  }
}`;

const MEMBER_CACHE_MS = 15 * 60_000;

export type LinearMembershipChange = {
  organizationId: string;
  linearUserId: string | null;
  deliveryId: string;
};

export function cacheLinearMemberships(
  reads: LinearMembershipReads,
  now: () => number = Date.now,
): LinearMembershipReads & {
  member(
    organizationId: string,
    userId: string,
    signal?: AbortSignal,
    options?: { fresh?: boolean },
  ): Promise<LinearMemberIdentity>;
  forget(): void;
  invalidate(event: AcceptedLinearEvent): LinearMembershipChange | undefined;
} {
  const members = new Map<string, { at: number; identity: LinearMemberIdentity }>();
  let generation = 0;
  function forget(): void {
    generation += 1;
    members.clear();
  }
  return {
    installation: (signal) => reads.installation(signal),
    async member(organizationId, userId, signal, options: { fresh?: boolean } = {}) {
      const key = JSON.stringify([organizationId, userId]);
      const cached = members.get(key);
      if (!options.fresh && cached !== undefined && now() - cached.at < MEMBER_CACHE_MS)
        return cached.identity;
      const at = now();
      const started = generation;
      const identity = await reads.member(organizationId, userId, signal);
      if (generation === started) members.set(key, { at, identity });
      return identity;
    },
    forget,
    invalidate(event) {
      if (event.source !== "webhook" || event.deliveryId === null) return;
      let payload: unknown;
      try {
        payload = JSON.parse(event.payload);
      } catch {
        return;
      }
      if (!isRecord(payload)) return;
      const type = payload["type"];
      const individual = type === "User" || type === "TeamMembership";
      if (
        !individual &&
        type !== "Team" &&
        !(type === "PermissionChange" && payload["action"] === "teamAccessChanged")
      )
        return;
      forget();
      const organizationId = readString(payload, "organizationId");
      const data = payload["data"];
      const linearUserId =
        individual && isRecord(data) ? readString(data, type === "User" ? "id" : "userId") : null;
      if (!organizationId?.trim() || (individual && !linearUserId?.trim())) return;
      return { organizationId, linearUserId, deliveryId: event.deliveryId };
    },
  };
}

export function createLinearMembershipReads(client: LinearClient): LinearMembershipReads {
  return {
    async installation(signal) {
      const data = await client.query(
        "query PawsBrowserInstallation { viewer { id app organization { id name } } }",
        undefined,
        { signal },
      );
      const viewer = field(data, "viewer");
      const organization = field(viewer, "organization");
      if (
        viewer?.["app"] !== true ||
        typeof organization?.["id"] !== "string" ||
        organization["id"].trim() === "" ||
        typeof organization["name"] !== "string" ||
        organization["name"].trim() === ""
      )
        throw new Error("A verified Linear app installation is required.");
      const appUserId = typeof viewer["id"] === "string" && viewer["id"] ? viewer["id"] : null;
      return { id: organization["id"], name: organization["name"], appUserId };
    },
    async member(organizationId, userId, signal) {
      const teamIds = new Set<string>();
      const cursors = new Set<string>();
      let after: string | null = null;
      let identity: Omit<LinearMemberIdentity, "teamIds"> | null = null;
      for (let page = 0; page < 100; page++) {
        const data = await client.query(MEMBER_QUERY, { id: userId, after }, { signal });
        signal?.throwIfAborted();
        const viewer = field(data, "viewer");
        const user = field(data, "user");
        if (
          viewer?.["app"] !== true ||
          field(viewer, "organization")?.["id"] !== organizationId ||
          user?.["id"] !== userId ||
          field(user, "organization")?.["id"] !== organizationId ||
          typeof user["active"] !== "boolean" ||
          typeof user["guest"] !== "boolean" ||
          typeof user["admin"] !== "boolean"
        )
          throw new Error("Linear membership could not be verified.");
        const next = {
          userId,
          organizationId,
          active: user["active"],
          guest: user["guest"],
          admin: user["admin"],
        };
        if (identity !== null && JSON.stringify(identity) !== JSON.stringify(next))
          throw new Error("Linear membership changed during verification.");
        identity = next;
        const teams = field(user, "teams");
        const info = field(teams, "pageInfo");
        if (!Array.isArray(teams?.["nodes"]) || typeof info?.["hasNextPage"] !== "boolean")
          throw new Error("Linear returned incomplete team membership.");
        for (const team of teams["nodes"]) {
          if (!isRecord(team) || typeof team["id"] !== "string" || team["id"].trim() === "")
            throw new Error("Linear returned invalid team membership.");
          teamIds.add(team["id"]);
        }
        if (!info["hasNextPage"]) return { ...identity, teamIds: [...teamIds].sort() };
        const cursor = info["endCursor"];
        if (typeof cursor !== "string" || cursor === "" || cursors.has(cursor))
          throw new Error("Linear membership pagination did not advance.");
        cursors.add(cursor);
        after = cursor;
      }
      throw new Error("Linear membership pagination exceeded its limit.");
    },
  };
}

function field(value: unknown, key: string): Record<string, unknown> | null {
  return isRecord(value) && isRecord(value[key]) ? value[key] : null;
}
