import { githubSignIn } from "./github-sign-in";
import { tempStore } from "./pglite";
import { expect, test } from "bun:test";
import { createFakeGitReader } from "../src/closeout-spec";
import { doctorChecks, realProbe } from "../src/doctor";
import { startPaws } from "../src/index";
import { tempHome } from "./helpers";

test("a workspace with no Linear connection starts and Doctor fails no Linear row", async () => {
  const env = {
    PAWS_HOME: tempHome(),
    PAWS_HOST: "127.0.0.1",
    PAWS_PORT: "0",
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PUBLIC_TLS: "proxy",
    PAWS_PUBLIC_URL: "https://paws.example",
    PAWS_SIGN_IN: "github",
    PATH: process.env.PATH ?? "",
  };
  const paws = await startPaws(env);
  try {
    const response = await fetch(`http://127.0.0.1:${paws.server.port}/health`, {
      headers: { host: "paws.example" },
    });
    expect(response.status).toBe(200);
    const probe = await realProbe(env, paws.store, createFakeGitReader());
    expect(probe.facts.linear.attempted).toBe(false);
    const checks = doctorChecks(probe);
    expect(checks.filter((check) => check.name.startsWith("linear"))).toEqual([]);
    expect(checks.find((check) => check.name === "workspace")).toMatchObject({
      ok: false,
      detail: "no admin has signed in with GitHub yet",
    });
  } finally {
    await paws.stop();
  }
}, 60_000);

test("GitHub setup and an invitation admit two members without Linear", async () => {
  const { db, close } = await tempStore();
  try {
    const { principal, member } = await githubSignIn(db, tempHome());
    expect(principal.role).toBe("admin");
    expect(member).toMatchObject({ workspaceId: principal.workspaceId, role: "member" });
    expect(member.userId).not.toBe(principal.userId);
  } finally {
    await close();
  }
});
