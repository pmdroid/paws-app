import { expect, test } from "bun:test";
import { join } from "node:path";
import { restoreIssueSourceInstallSteps, revokeIssueSourceInstallSteps, type Db } from "../src/db";
import {
  linearSignInInstallSteps,
  linearSignInSecrets,
  saveLinearSignInSteps,
} from "../src/linear";
import {
  linearAnswers,
  linearInstallation,
  openInstallation,
  ORIGIN,
  TOKEN,
} from "./linear-installation";

test("Paws opens its stored workspace while Linear is down, for people signed in and for an admin link", async () => {
  const { home, cookies } = await linearInstallation({ expiresAtMs: Date.now() + 3_600_000 });
  linearAnswers(503);
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada", role: "admin" });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
  expect((await paws.get("/api/overview")).status).toBe(401);
});

test("when Linear refuses the saved sign-in, people signed in stay in and everyone else gets the reconnect page", async () => {
  const { home, cookies } = await linearInstallation();
  linearAnswers(400, { error: "invalid_grant" });
  const paws = await openInstallation(home);
  expect(await paws.session()).toMatchObject({ onboarding: true, reconnect: true });
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
  const [alert] = await paws.alerts(cookies.ada);
  expect(alert).toMatchObject({ id: "linear_outage:reconnect" });
  expect(alert?.detail).toContain(`${ORIGIN}/auth/linear`);
  const reconnecting = await paws.get("/auth/linear", cookies.ada);
  expect(reconnecting.status).toBe(303);
  expect(reconnecting.headers.get("location")).toContain("https://linear.app/oauth/authorize");
});

const removeApp = (db: Db) =>
  db.run(function* (q) {
    const install = yield* linearSignInInstallSteps(q);
    const now = Date.now();
    yield* revokeIssueSourceInstallSteps(q, install!.id, { revokedAt: now, now });
  });

test("after Linear removes the app, Paws still starts, only admins stay in, and they can reconnect", async () => {
  const { home, cookies } = await linearInstallation({ change: removeApp });
  linearAnswers(401);
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  expect(await paws.session(cookies.cy)).toMatchObject({ onboarding: true, reconnect: true });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
  expect(await paws.alerts(cookies.ada)).toMatchObject([{ id: "linear_outage:reconnect" }]);
  const reconnecting = await paws.get("/auth/linear", cookies.ada);
  expect(reconnecting.headers.get("location")).toContain("https://linear.app/oauth/authorize");
});

test("when Linear removes the app while Paws runs, members are out until it is connected again", async () => {
  const { home, cookies } = await linearInstallation({ expiresAtMs: Date.now() + 3_600_000 });
  linearAnswers(503);
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  await removeApp(paws.store);
  expect(await paws.session(cookies.cy)).toMatchObject({ onboarding: true, reconnect: true });
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  await paws.store.run(function* (q) {
    const install = yield* linearSignInInstallSteps(q);
    const grantStartedAt = Date.now() + 1;
    yield* restoreIssueSourceInstallSteps(q, install!.id, { grantStartedAt, now: grantStartedAt });
  });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
});

test("Paws takes up a sign-in that another Paws process saved", async () => {
  const { home, cookies } = await linearInstallation();
  linearAnswers(400, { error: "invalid_grant" });
  const paws = await openInstallation(home);
  expect(await paws.session()).toMatchObject({ onboarding: true, reconnect: true });
  await paws.store.transaction(function* (q) {
    const install = yield* linearSignInInstallSteps(q);
    const secrets = linearSignInSecrets(join(home, "secrets"));
    yield* saveLinearSignInSteps(q, {
      ...{ installId: install!.id, installation: null, secrets, now: Date.now() + 1 },
      token: { ...TOKEN, accessToken: "fake-new", expiresAtMs: Date.now() + 3_600_000 },
    });
  });
  expect(await paws.session()).not.toHaveProperty("reconnect");
  expect(await paws.alerts(cookies.ada)).toEqual([]);
});

test("without Linear, health checks still answer, and Integrations refuses to disconnect the sign-in", async () => {
  const { home, cookies } = await linearInstallation({ change: removeApp });
  linearAnswers(401);
  const paws = await openInstallation(home);
  expect(await (await paws.get("/health")).json()).toHaveProperty("checks");
  const { csrfToken } = (await paws.session(cookies.ada)) as { csrfToken: string };
  const answer = await paws.server.fetch(
    new Request(`${ORIGIN}/api/settings/issue-sources/linear/disconnect`, {
      method: "POST",
      headers: { cookie: cookies.ada, origin: ORIGIN, "x-paws-csrf": csrfToken },
    }),
  );
  expect(answer.status).toBe(409);
  expect(await answer.json()).toMatchObject({ reason: "in_use" });
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
});
