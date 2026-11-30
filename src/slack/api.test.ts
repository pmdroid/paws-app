import { expect, test } from "bun:test";
import {
  SlackApiError,
  slackCaller,
  slackChannelAudience,
  slackChannelMembers,
  type SlackCall,
} from "./api";

test("Slack calls are form-encoded, so read methods like conversations.info get their arguments", async () => {
  const sent: { url: string; type: string | null; body: string }[] = [];
  const call = slackCaller(async (url, init) => {
    sent.push({
      url,
      type: new Headers(init?.headers).get("content-type"),
      body: String(init?.body),
    });
    return Response.json({ ok: true });
  }, "xoxb-test");
  await call("conversations.info", { channel: "C123", limit: 5 }, AbortSignal.timeout(1000));
  await call(
    "chat.postMessage",
    { channel: "C123", unfurl_links: false, blocks: [{ type: "divider" }], skipped: undefined },
    AbortSignal.timeout(1000),
  );
  expect(sent.map((request) => request.type)).toEqual([
    "application/x-www-form-urlencoded; charset=utf-8",
    "application/x-www-form-urlencoded; charset=utf-8",
  ]);
  expect(Object.fromEntries(new URLSearchParams(sent[0]!.body))).toEqual({
    channel: "C123",
    limit: "5",
  });
  expect(Object.fromEntries(new URLSearchParams(sent[1]!.body))).toEqual({
    channel: "C123",
    unfurl_links: "false",
    blocks: '[{"type":"divider"}]',
  });
});

test("channel members page through conversations.members and keep private and archived channels", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const call: SlackCall = async (method, body) => {
    calls.push([method, body]);
    if (method === "conversations.info")
      return { ok: true, channel: { id: "C1", name: "ops", is_private: true, is_archived: true } };
    return body.cursor === "next"
      ? { ok: true, members: ["U2"] }
      : { ok: true, members: ["U1"], response_metadata: { next_cursor: "next" } };
  };
  const members = await slackChannelMembers(call, "C1", AbortSignal.timeout(1000));
  expect(members).toEqual({ slackUserIds: new Set(["U1", "U2"]), name: "ops" });
  expect(calls.map(([method]) => method)).toEqual([
    "conversations.info",
    "conversations.members",
    "conversations.members",
  ]);
  const refused: SlackCall = async (method) => {
    throw new SlackApiError(method, "channel_not_found");
  };
  expect(await slackChannelMembers(refused, "C1", AbortSignal.timeout(1000))).toBeNull();
});

test("legacy private channels that Slack reports as is_group count as private, not unavailable", async () => {
  const flags = {
    is_archived: false,
    is_im: false,
    is_shared: false,
    is_ext_shared: false,
    is_org_shared: false,
    is_pending_ext_shared: false,
  };
  const audience = (channel: Record<string, unknown>) =>
    slackChannelAudience(
      async () => ({ ok: true, channel: { id: "G1", ...flags, ...channel } }),
      { teamId: "T1", channelId: "G1" },
      AbortSignal.timeout(1000),
    );
  const legacy = { is_channel: false, is_group: true, is_mpim: false, is_private: true };
  expect(await audience(legacy)).toEqual({ kind: "private", guests: "unknown" });
  expect(await audience({ ...legacy, is_shared: true, is_ext_shared: true })).toEqual({
    kind: "ext_shared",
    guests: "unknown",
  });
  expect(await audience({ ...legacy, is_mpim: true })).toEqual({ kind: "unavailable" });
  expect(await audience({ ...legacy, is_private: false })).toEqual({ kind: "unavailable" });
  expect(await audience({ ...legacy, is_archived: true })).toEqual({ kind: "unavailable" });
  expect(
    await audience({ is_channel: true, is_group: false, is_mpim: false, is_private: true }),
  ).toEqual({
    kind: "private",
    guests: "unknown",
  });
});

test("channel guests come from paged users.list, not one users.info per member", async () => {
  const members = Array.from({ length: 60 }, (_, index) => `U${index}`);
  const directory = (extra: Record<string, unknown>[] = []) => [
    ...members.map((id) => ({ id, is_restricted: false, is_ultra_restricted: false })),
    ...extra,
  ];
  const guests = async (users: Record<string, unknown>[], inChannel = members) => {
    const calls: string[] = [];
    const call: SlackCall = async (method, body) => {
      calls.push(method);
      if (method === "conversations.info")
        return { ok: true, channel: { id: "C1", is_channel: true, is_private: false } };
      const list = method === "users.list" ? users : inChannel;
      const from = Number(body.cursor ?? 0);
      const to = from + Number(body.limit);
      return {
        ok: true,
        members: list.slice(from, to),
        response_metadata: { next_cursor: to < list.length ? String(to) : "" },
      };
    };
    const audience = await slackChannelAudience(
      call,
      { teamId: "T1", channelId: "C1" },
      AbortSignal.timeout(1000),
      { guests: true },
    );
    return { guests: audience.kind === "unavailable" ? null : audience.guests, calls };
  };
  expect(await guests(directory())).toEqual({
    guests: "none",
    calls: ["conversations.info", "conversations.members", "users.list"],
  });
  const many = Array.from({ length: 300 }, (_, index) => ({ id: `W${index}`, is_bot: true }));
  expect((await guests(directory(many))).calls).toEqual([
    "conversations.info",
    "conversations.members",
    "users.list",
    "users.list",
  ]);
  expect((await guests(directory(), [...members, "UGUEST"])).guests).toBe("unknown");
  expect(
    (await guests(directory([{ id: "UGUEST", is_restricted: true }]), [...members, "UGUEST"]))
      .guests,
  ).toBe("present");
});
