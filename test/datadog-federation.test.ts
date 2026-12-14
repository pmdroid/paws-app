import { expect, test } from "bun:test";
import {
  AwsConnectionError,
  fakeAwsApi,
  newExternalId,
  openAwsSessions,
  signCallerIdentity,
} from "../src/aws-connection";
import {
  DatadogApiError,
  DatadogFederationAccessError,
  NO_FEDERATION_FALLBACK,
  checkFederation,
  fakeDatadog,
  httpDatadogRestApi,
  openDatadogTokens,
  sessionArn,
  type DatadogTokenKey,
  type FakeDatadogAccount,
} from "../src/datadog-federation";

const ACCOUNT = "222233334444";
const ROLE = `arn:aws:iam::${ACCOUNT}:role/PawsDatadog`;
const OTHER_ROLE = `arn:aws:iam::${ACCOUNT}:role/SomethingElse`;
const REGION = "eu-west-1";
const ORG = "0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
const OTHER_ORG = "9a8b7c6d-5e4f-4321-8a0b-1c2d3e4f5a6b";
const SERVICE_ACCOUNT: FakeDatadogAccount = {
  id: "5d6e7f80-1a2b-4c3d-9e8f-0a1b2c3d4e5f",
  email: "paws-reader@service.example",
  serviceAccount: true,
};
const OTHER_SERVICE_ACCOUNT: FakeDatadogAccount = {
  id: "11111111-2222-4333-8444-555555555555",
  email: "billing-bot@service.example",
  serviceAccount: true,
};
const PERSON: FakeDatadogAccount = {
  id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  email: "maya@acme.example",
  serviceAccount: false,
};

const setup = () => ({
  site: "eu1",
  orgUuid: ORG,
  serviceAccount: SERVICE_ACCOUNT.id,
  roleArn: ROLE,
  accountId: ACCOUNT,
  region: REGION,
  externalId: newExternalId(),
});

function world() {
  const clock = { at: Date.UTC(2026, 11, 13, 1, 0) };
  const now = () => clock.at;
  const externalId = newExternalId();
  const aws = fakeAwsApi({ accountId: ACCOUNT, roleArn: ROLE, externalId, now });
  const datadog = fakeDatadog({ site: "eu1", identify: aws.identify, now });
  // While `hold` is set, the identity check's answer waits for the test to release it.
  const gate = { hold: null as Promise<void> | null, reached: () => {} };
  const api = httpDatadogRestApi({
    now,
    fetch: async (url, init) => {
      const response = await datadog.fetch(url, init);
      if (gate.hold !== null && url.endsWith("/api/v2/current_user")) {
        gate.reached();
        await gate.hold;
      }
      return response;
    },
  });
  const tokens = openDatadogTokens({ sessions: openAwsSessions({ api: aws.api, now }), api, now });
  const config = checkFederation({ ...setup(), externalId });
  const key = (connectionId = "C1", workspaceId = "W1"): DatadogTokenKey => ({
    workspaceId,
    connectionId,
    revision: 1,
  });
  const map = (account: FakeDatadogAccount, connectionId = "C1", orgUuid = ORG, role = ROLE) =>
    datadog.mappings.push({
      orgUuid,
      account,
      arnPattern: sessionArn({ ...config.role, roleArn: role }, connectionId),
    });
  // One REST read with whatever token the exchange produced; returns the token it used.
  const search = (k = key()) =>
    tokens.use(k, config, async (accessToken) => {
      reads.push(accessToken);
      await api.currentUser({ site: "eu1", accessToken });
      return accessToken;
    });
  const reads: string[] = [];
  const exchanges = () =>
    datadog.calls.filter((call) => call.path === "/api/v2/delegated-token").length;
  return { clock, aws, datadog, tokens, config, key, map, search, exchanges, reads, gate };
}

test("setup refuses Government sites with the token fallback, and checks org, identity, and role", () => {
  const base = { ...setup(), serviceAccount: SERVICE_ACCOUNT.email };
  expect(checkFederation(base).serviceAccount).toBe(SERVICE_ACCOUNT.email);
  expect(() => checkFederation({ ...base, site: "us1-fed" })).toThrow(NO_FEDERATION_FALLBACK);
  for (const bad of [
    { site: "eu9" },
    { orgUuid: "acme" },
    { serviceAccount: "someone" },
    { accountId: "999988887777" },
    { externalId: "chosen-by-customer" },
  ])
    expect(() => checkFederation({ ...base, ...bad })).toThrow();
});

test("the forwarded STS proof is bound to its signature, session token and organization header", async () => {
  const w = world();
  const credentials = await w.aws.api.assumeRole({
    region: REGION,
    roleArn: ROLE,
    externalId: w.config.role.externalId,
    sessionName: "paws-c1",
    durationSeconds: 900,
  });
  const headers = { "x-ddog-org-id": ORG };
  const proof = signCallerIdentity({ region: REGION, credentials, headers, now: w.clock.at });
  expect(proof.url).toBe(`https://sts.${REGION}.amazonaws.com`);
  expect(w.aws.identify(proof).arn).toBe(
    `arn:aws:sts::${ACCOUNT}:assumed-role/PawsDatadog/paws-c1`,
  );
  const swapped = { ...proof, headers: { ...proof.headers, "x-ddog-org-id": [OTHER_ORG] } };
  expect(() => w.aws.identify(swapped)).toThrow("SignatureDoesNotMatch");
});

test("a matching role, organization and service account reads REST with a short-lived token and no Datadog key", async () => {
  const w = world();
  w.map(SERVICE_ACCOUNT);
  expect(await w.search()).toBe("DD-FED-TOKEN-1");
  expect(await w.search()).toBe("DD-FED-TOKEN-1");
  expect(w.exchanges()).toBe(1);
  expect(w.datadog.calls.every((call) => call.status === 200)).toBe(true);
});

const CASES: [string, (w: ReturnType<typeof world>) => void, string][] = [
  ["no_mapping", () => undefined, "no mapping"],
  ["no_mapping", (w) => w.map(SERVICE_ACCOUNT, "C1", ORG, OTHER_ROLE), "another role's mapping"],
  ["no_mapping", (w) => w.map(SERVICE_ACCOUNT, "C1", OTHER_ORG), "another org's mapping"],
  ["wrong_identity", (w) => w.map(OTHER_SERVICE_ACCOUNT), "another service account"],
  ["personal_account", (w) => w.map(PERSON), "a person's account"],
  [
    "wrong_organization",
    (w) => {
      w.map(SERVICE_ACCOUNT);
      w.datadog.state.answerOrg = OTHER_ORG;
    },
    "a token for another org",
  ],
];
for (const [failure, arrange, label] of CASES)
  test(`${label} yields no token and no read`, async () => {
    const w = world();
    arrange(w);
    const error = await w.search().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DatadogFederationAccessError);
    expect((error as DatadogFederationAccessError).failure).toBe(failure as never);
    expect(w.reads.length).toBe(0);
  });

test("a role answering as another AWS account is refused before any Datadog call", async () => {
  const w = world();
  w.map(SERVICE_ACCOUNT);
  w.aws.state.answerAs = "999988887777";
  await expect(w.search()).rejects.toBeInstanceOf(AwsConnectionError);
  expect(w.datadog.calls).toEqual([]);
});

test("tokens stay apart by tenant and connection", async () => {
  const w = world();
  w.map(SERVICE_ACCOUNT, "C1");
  w.map(SERVICE_ACCOUNT, "C2");
  await w.search(w.key("C1", "W1"));
  await w.search(w.key("C2", "W2"));
  expect(w.exchanges()).toBe(2);
  expect(new Set(w.reads).size).toBe(2);
});

test("an expiring token is renewed, never sent expired", async () => {
  const w = world();
  w.map(SERVICE_ACCOUNT);
  await w.search();
  w.clock.at += 20 * 60_000;
  await w.search();
  expect(w.exchanges()).toBe(2);
  expect(w.datadog.calls.every((call) => call.status === 200)).toBe(true);
});

test("a token Datadog revokes early fails that read without a retry; the next read mints a new one", async () => {
  const w = world();
  w.map(SERVICE_ACCOUNT);
  await w.search();
  w.datadog.state.revoked.add("DD-FED-TOKEN-1");
  await expect(w.search()).rejects.toBeInstanceOf(DatadogApiError);
  expect(w.reads.length).toBe(2);
  expect(w.exchanges()).toBe(1);
  await w.search();
  expect(w.exchanges()).toBe(2);
});

test("forget (disconnect) drops the token, and a removed mapping stops further reads", async () => {
  const w = world();
  w.map(SERVICE_ACCOUNT);
  await w.search();
  w.tokens.forget("C1");
  w.datadog.mappings.length = 0;
  await expect(w.search()).rejects.toBeInstanceOf(DatadogFederationAccessError);
  expect(w.reads.length).toBe(1);
});

async function heldIdentityCheck(w: ReturnType<typeof world>, during: () => void) {
  let release = () => {};
  const reached = new Promise<void>((resolve) => (w.gate.reached = resolve));
  w.gate.hold = new Promise<void>((resolve) => (release = resolve));
  const read = w.search();
  await reached;
  during();
  w.gate.hold = null;
  release();
  await expect(read).rejects.toBeInstanceOf(DatadogFederationAccessError);
  expect(w.reads).toEqual([]);
}

test("a disconnect during the token check leaves no cached token and runs no read", async () => {
  const w = world();
  w.map(SERVICE_ACCOUNT);
  await heldIdentityCheck(w, () => w.tokens.forget("C1"));
  await w.search();
  expect(w.exchanges()).toBe(2);
});

test("a token that expires while Paws verifies it is never used", async () => {
  const w = world();
  w.map(SERVICE_ACCOUNT);
  await heldIdentityCheck(w, () => (w.clock.at += 16 * 60_000));
});
