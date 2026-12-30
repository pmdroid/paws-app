import { expect, test } from "bun:test";
import { accountContracts as routes } from "../src/account-management";
import { send, readBody, ContractBodyError } from "../src/http-contract";

const ok = { ok: true };
const notice = { text: "Read first", url: "https://example.test/terms" };
for (const [route, status, body] of [
  [routes.signIn, 400, { error: "Choose a sign-in method." }],
  [routes.poll, 200, { state: "pending" }],
  [routes.signOut, 200, { ok: true, revoked: false }],
  [routes.token, 200, ok],
  [routes.finish, 200, ok],
  [routes.finish, 409, { error: "Accept the notice.", notice }],
  [routes.save, 200, ok],
  [routes.saveWorkspace, 200, ok],
  [routes.removeKey, 200, ok],
  [routes.removeWorkspace, 200, ok],
] as const) {
  test(`${route.method} ${route.path} keeps the public ${status} response`, async () => {
    const result = send(route, status, {
      ...body,
      token: "private",
      credential: "private",
      key: "private",
    });
    expect(await result.json()).toEqual(body);
  });
}

test("pasted credentials and addresses are bounded before checking with the provider", async () => {
  for (const [route, field, limit] of [
    [routes.save, "key", 512],
    [routes.saveWorkspace, "key", 512],
    [routes.token, "token", 512],
    [routes.finish, "address", 4096],
  ] as const) {
    const request = new Request("https://example.test", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ [field]: "x".repeat(limit + 1) }),
    });
    await expect(readBody<typeof route.request>(route, request, 24 * 1024)).rejects.toBeInstanceOf(
      ContractBodyError,
    );
  }
});
