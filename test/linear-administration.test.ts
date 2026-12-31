import { describe, expect, test } from "bun:test";
import {
  parseAgentEvent,
  parseLinearAdministration,
  parseLinearUndelegation,
} from "../packages/plugin-linear/src/linear";

const scope = {
  organizationId: "organization",
  oauthClientId: "oauth-client",
  appUserId: "paws-app",
};
const at = Date.parse("2026-10-11T12:00:00Z");
const payload = {
  ...scope,
  type: "PermissionChange",
  action: "teamAccessChanged",
  createdAt: new Date(at).toISOString(),
  webhookId: "subscription-id",
  webhookTimestamp: at,
  canAccessAllPublicTeams: false,
  addedTeamIds: ["added"],
  removedTeamIds: ["removed"],
};
const event = (value: unknown) => parseAgentEvent(JSON.stringify(value), "delivery", at)!;

function notification(action = "issueStatusChanged") {
  return {
    ...payload,
    type: "AppUserNotification",
    action,
    notification: {
      id: "notification-id",
      type: action,
      userId: "paws-app",
      actorId: "human",
      actor: { id: "human" },
      issueId: "issue",
      issue: { id: "issue", teamId: "team", team: { id: "team" } },
    },
  };
}

describe("Linear administration event normalization", () => {
  test("team access changes retain the affected teams and exact installation", () => {
    expect(parseLinearAdministration(event(payload))).toEqual({
      ...scope,
      kind: "teams",
      createdAtMs: at,
      canAccessAllPublicTeams: false,
      addedTeamIds: ["added"],
      removedTeamIds: ["removed"],
    });
  });

  test("app revocation is scoped by organization and OAuth client without inventing an app user", () => {
    const revoked = parseLinearAdministration(
      event({ ...payload, type: "OAuthApp", action: "revoked", appUserId: undefined }),
    )!;
    expect(revoked).toEqual({
      organizationId: scope.organizationId,
      oauthClientId: scope.oauthClientId,
      kind: "revoked",
      createdAtMs: at,
    });
  });

  test.each([
    "issueMention",
    "issueEmojiReaction",
    "issueCommentMention",
    "issueCommentReaction",
    "issueAssignedToYou",
    "issueUnassignedFromYou",
    "issueNewComment",
    "issueStatusChanged",
  ])("retains %s identity and actor for authoritative handling", (action) => {
    const parsed = parseLinearAdministration(event(notification(action)))!;
    expect(parsed).toEqual({
      ...scope,
      kind: "notification",
      createdAtMs: at,
      notificationId: "notification-id",
      action,
      issueId: "issue",
      teamId: "team",
      actorId: "human",
    });
  });

  test("unassignment remains a notification instead of credential revocation", () => {
    const parsed = parseLinearAdministration(event(notification("issueUnassignedFromYou")));
    expect(parsed?.kind).toBe("notification");
    expect(parsed).not.toHaveProperty("removedTeamIds");
  });

  test("contradictory issue, actor and receiver identities fail closed", () => {
    const source = notification();
    source.notification.issue.id = "different-issue";
    expect(parseLinearAdministration(event(source))).toBeNull();
    source.notification.issue.id = "issue";
    source.notification.actor.id = "different-actor";
    expect(parseLinearAdministration(event(source))).toBeNull();
    source.notification.actor.id = "human";
    source.notification.userId = "different-recipient";
    expect(parseLinearAdministration(event(source))).toBeNull();
  });

  test("incomplete permissions and untrusted sources cannot create administration events", () => {
    for (const override of [
      { oauthClientId: null },
      { organizationId: null },
      { appUserId: " " },
      { createdAt: "invalid" },
      { removedTeamIds: null },
      { addedTeamIds: [1] },
      { addedTeamIds: ["removed"] },
      { canAccessAllPublicTeams: null },
    ])
      expect(parseLinearAdministration(event({ ...payload, ...override }))).toBeNull();
    expect(parseLinearAdministration({ ...event(payload), source: "poll" })).toBeNull();
    expect(parseLinearAdministration({ ...event(payload), deliveryId: null })).toBeNull();
    expect(
      parseLinearAdministration(event({ ...payload, type: "OAuthApp", action: "updated" })),
    ).toBeNull();
  });
});

describe("Linear issue undelegation", () => {
  const issue = (data: Record<string, unknown>, updatedFrom: Record<string, unknown>) =>
    event({
      type: "Issue",
      action: "update",
      organizationId: "organization",
      createdAt: new Date(at).toISOString(),
      data: { id: "issue", ...data },
      updatedFrom,
    });

  test("a delegate moving away from Paws undelegates the issue", () => {
    const undelegated = {
      organizationId: "organization",
      appUserId: "paws-app",
      issueId: "issue",
      createdAtMs: at,
    };
    expect(
      parseLinearUndelegation(issue({ delegateId: null }, { delegateId: "paws-app" }), "paws-app"),
    ).toEqual(undelegated);
    expect(
      parseLinearUndelegation(
        issue({ delegateId: "human" }, { delegateId: "paws-app" }),
        "paws-app",
      ),
    ).toEqual(undelegated);
  });

  test("other issue changes are not undelegations", () => {
    expect(
      parseLinearUndelegation(issue({ delegateId: "paws-app" }, { delegateId: null }), "paws-app"),
    ).toBeNull();
    expect(
      parseLinearUndelegation(issue({ delegateId: null }, { delegateId: "human" }), "paws-app"),
    ).toBeNull();
    expect(
      parseLinearUndelegation(issue({ delegateId: "paws-app" }, { title: "Old" }), "paws-app"),
    ).toBeNull();
    expect(
      parseLinearUndelegation(issue({ delegateId: null }, { delegateId: "paws-app" }), null),
    ).toBeNull();
  });
});
