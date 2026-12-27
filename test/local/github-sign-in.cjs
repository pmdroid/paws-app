const assert = require("node:assert/strict");

module.exports = async function signInRoute(route, identity) {
  const response = await route.fetch({ maxRedirects: 0 });
  const provider = new URL(response.headers().location);
  assert.equal(provider.origin, "https://github.com");
  assert.equal(provider.pathname, "/login/oauth/authorize");
  assert.equal(provider.searchParams.get("code_challenge_method"), "S256");
  const callback = new URL(provider.searchParams.get("redirect_uri"));
  assert.equal(callback.origin, new URL(route.request().url()).origin);
  assert.equal(callback.pathname, "/auth/github/callback");
  callback.searchParams.set("state", provider.searchParams.get("state"));
  callback.searchParams.set("code", identity);
  return route.fulfill({
    response,
    headers: { ...response.headers(), location: callback.href },
  });
};
