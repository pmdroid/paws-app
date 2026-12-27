import { expect, test } from "bun:test";
import {
  checkTailnetSetup,
  createFakeTailscale,
  createTailnetKeys,
  createTailscaleApi,
  PAWS_RUNNER_TAG,
  readPolicy,
  tailscaleClientId,
  tailscaleCredentialKind,
  TAILNET_KEY_EXPIRY_SECONDS,
  TailnetKeyError,
} from "../src/tailnet";

const VM_ID = "01jfknfl5wz3fa2gnoawtqnov7";
const VM = `paws-iv-${VM_ID}`;

function keysFor(tailscale = createFakeTailscale(), saved: string | null = tailscale.clientSecret) {
  return createTailnetKeys({ read: () => saved, fetch: tailscale.fetch });
}

test("a client secret names its client and is told apart from an auth key", () => {
  expect(tailscaleClientId("tskey-client-kAbC123CNTRL-s3cr3t")).toBe("kAbC123CNTRL");
  expect(tailscaleCredentialKind("tskey-client-kAbC123CNTRL-s3cr3t")).toBe("oauth-client");
  expect(tailscaleCredentialKind("tskey-auth-kAbCdEf1CNTRL-0123")).toBe("auth-key");
  expect(tailscaleCredentialKind("not a key")).toBe("unknown");
  expect(tailscaleCredentialKind(null)).toBeNull();
});

test("with an OAuth client each VM gets its own single-use, pre-approved, tagged key that expires soon", async () => {
  const tailscale = createFakeTailscale();
  const keys = keysFor(tailscale);
  expect(keys.mode()).toBe("oauth-client");
  expect(keys.configured()).toBe(true);
  const first = await keys.authKey(VM);
  const second = await keys.authKey("paws-iv-01jfknfl5wz3fa2gnoawtqnov8");
  expect(first).not.toBe(second);
  expect(first).not.toContain(tailscale.clientSecret);
  expect(
    tailscale.keys.map(({ tags, expirySeconds, preauthorized, ephemeral, reusable }) => ({
      tags,
      expirySeconds,
      preauthorized,
      ephemeral,
      reusable,
    })),
  ).toEqual([
    {
      tags: [PAWS_RUNNER_TAG],
      expirySeconds: TAILNET_KEY_EXPIRY_SECONDS,
      preauthorized: true,
      ephemeral: false,
      reusable: false,
    },
    {
      tags: [PAWS_RUNNER_TAG],
      expirySeconds: TAILNET_KEY_EXPIRY_SECONDS,
      preauthorized: true,
      ephemeral: false,
      reusable: false,
    },
  ]);
  expect(tailscale.keys[0]!.description).toBe(`Paws ${VM}`);
  expect(tailscale.calls.filter((call) => call.path === "oauth/token")).toHaveLength(1);
});

test("only a preview VM gets the extra tag on its single-use key", async () => {
  const tailscale = createFakeTailscale();
  const keys = keysFor(tailscale);
  await keys.authKey(VM, undefined, "tag:paws-vm");
  await keys.authKey(VM);
  expect(tailscale.keys.map(({ tags }) => tags)).toEqual([
    [PAWS_RUNNER_TAG, "tag:paws-vm"],
    [PAWS_RUNNER_TAG],
  ]);
});

test("a pasted auth key is used as it is and nothing calls Tailscale", async () => {
  const tailscale = createFakeTailscale();
  const keys = keysFor(tailscale, "tskey-auth-kAbCdEf1CNTRL-0123");
  expect(keys.mode()).toBe("auth-key");
  expect(await keys.authKey(VM)).toBe("tskey-auth-kAbCdEf1CNTRL-0123");
  expect(keys.api()).toBeNull();
  expect(await keys.forgetDevice(VM_ID)).toBe(0);
  expect(tailscale.calls).toEqual([]);
});

test("no saved key means no tailnet", async () => {
  const keys = keysFor(createFakeTailscale(), null);
  expect(keys.configured()).toBe(false);
  expect(keys.mode()).toBeNull();
  expect(await keys.authKey(VM)).toBeNull();
});

test("a refused or deleted OAuth client fails the mint with a rejected join and no secret in the message", async () => {
  const tailscale = createFakeTailscale();
  const wrong = keysFor(tailscale, "tskey-client-kOther1CNTRL-wrongsecret");
  const refused = await wrong.authKey(VM).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(TailnetKeyError);
  expect((refused as TailnetKeyError).join).toBe("rejected");
  expect((refused as Error).message).not.toContain("wrongsecret");

  tailscale.refuse.set("POST tailnet/-/keys", 403);
  const scoped = await keysFor(tailscale)
    .authKey(VM)
    .catch((error: unknown) => error);
  expect((scoped as TailnetKeyError).join).toBe("rejected");
  expect((scoped as Error).message).toContain("lacks the scope or tag");

  tailscale.offline = true;
  const offline = await keysFor(tailscale)
    .authKey(VM)
    .catch((error: unknown) => error);
  expect((offline as TailnetKeyError).join).toBe("failed");
});

test("deleting a VM removes only its tagged device from the tailnet", async () => {
  const tailscale = createFakeTailscale();
  tailscale.devices.push(
    { id: "d1", hostname: VM, name: `${VM}.tail.ts.net`, tags: [PAWS_RUNNER_TAG] },
    { id: "d2", hostname: `${VM}-1`, name: `${VM}-1.tail.ts.net`, tags: [PAWS_RUNNER_TAG] },
    { id: "d3", hostname: VM, name: "laptop.tail.ts.net", tags: [] },
    { id: "d4", hostname: "paws-iv-01jfknfl5wz3fa2gnoawtqnov8", name: "", tags: [PAWS_RUNNER_TAG] },
  );
  const keys = keysFor(tailscale);
  expect(await keys.forgetDevice(VM_ID.toUpperCase())).toBe(2);
  expect(tailscale.deletedDevices).toEqual(["d1", "d2"]);
  expect(tailscale.devices.map((device) => device.id)).toEqual(["d3", "d4"]);
  expect(await keys.forgetDevice("not-a-vm-id")).toBe(0);
});

test("the access token is reused until it nearly expires, then signs in again", async () => {
  const tailscale = createFakeTailscale();
  let now = 0;
  const api = createTailscaleApi({
    clientSecret: tailscale.clientSecret,
    fetch: tailscale.fetch,
    now: () => now,
  });
  await api.listDevices();
  await api.listDevices();
  now = 3_600_000;
  await api.listDevices();
  expect(tailscale.calls.filter((call) => call.path === "oauth/token")).toHaveLength(2);
});

test("the setup check passes on a tailnet that is set up and deletes its test key", async () => {
  const tailscale = createFakeTailscale();
  const result = await checkTailnetSetup(keysFor(tailscale).api()!);
  expect(result.state).toBe("working");
  expect(result.facts.map((fact) => [fact.name, fact.level])).toEqual([
    ["sign_in", "ok"],
    ["scopes", "ok"],
    ["key", "ok"],
    ["devices", "ok"],
    ["tag", "ok"],
    ["rules", "ok"],
    ["preview", "ok"],
    ["magic_dns", "ok"],
    ["https", "ok"],
  ]);
  expect(tailscale.keys).toHaveLength(1);
  expect(tailscale.keys[0]!.deleted).toBe(true);
  expect(JSON.stringify(result)).not.toContain(tailscale.keys[0]!.key);
});

test("the setup check names each thing to fix and stays usable when only reads are missing", async () => {
  const tailscale = createFakeTailscale();
  tailscale.scopes = ["auth_keys", "devices:core"];
  tailscale.refuse.set("tailnet/-/acl", 403);
  tailscale.magicDNS = false;
  const result = await checkTailnetSetup(keysFor(tailscale).api()!);
  expect(result.state).toBe("limited");
  const levels = Object.fromEntries(result.facts.map((fact) => [fact.name, fact.level]));
  expect(levels).toMatchObject({ key: "ok", rules: "warn", magic_dns: "warn" });
  expect(result.facts.find((fact) => fact.name === "rules")!.text).toContain("policy_file:read");
});

test("the setup check is rejected when the client can't make tagged keys", async () => {
  const tailscale = createFakeTailscale();
  tailscale.scopes = ["devices:core"];
  tailscale.refuse.set("POST tailnet/-/keys", 400);
  const result = await checkTailnetSetup(keysFor(tailscale).api()!);
  expect(result.state).toBe("rejected");
  expect(result.facts.find((fact) => fact.name === "scopes")).toMatchObject({ level: "error" });
  expect(result.facts.find((fact) => fact.name === "key")).toMatchObject({ level: "error" });
});

test("the setup check says when the client is refused or Tailscale can't be reached", async () => {
  const tailscale = createFakeTailscale();
  const refused = await checkTailnetSetup(
    keysFor(tailscale, "tskey-client-kOther1CNTRL-wrongsecret").api()!,
  );
  expect(refused.state).toBe("rejected");
  tailscale.offline = true;
  const offline = await checkTailnetSetup(keysFor(tailscale).api()!);
  expect(offline.state).toBe("unreachable");
  expect(offline.facts).toHaveLength(1);
});

test("the policy reading finds tag owners and rules in acls and grants", () => {
  expect(readPolicy(null)).toEqual({ owned: false, reachesOut: false, reachable: false });
  expect(
    readPolicy({
      tagOwners: { [PAWS_RUNNER_TAG]: [] },
      acls: [
        { action: "accept", src: [PAWS_RUNNER_TAG], dst: ["100.64.0.1:8787,8788"] },
        { action: "accept", src: ["group:dev"], dst: [`${PAWS_RUNNER_TAG}:*`] },
      ],
    }),
  ).toEqual({ owned: true, reachesOut: true, reachable: true });
  expect(readPolicy({ acls: [{ action: "accept", src: ["*"], dst: ["*:*"] }] })).toEqual({
    owned: false,
    reachesOut: true,
    reachable: true,
  });
  expect(readPolicy({ grants: [{ src: ["group:dev"], dst: ["tag:other"] }] })).toEqual({
    owned: false,
    reachesOut: false,
    reachable: false,
  });
});
