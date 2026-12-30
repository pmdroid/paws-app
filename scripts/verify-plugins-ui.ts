import { chromium, expect } from "@playwright/test";
import { pluginFixture } from "../test/plugin-admin-fixture";
const site = await pluginFixture();
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
});
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.setExtraHTTPHeaders({ cookie: site.adminCookie });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", async (r) => {
      const url = new URL(r.request().url());
      if (url.origin !== site.origin) return await r.abort();
      if (url.pathname !== "/api/auth/session") return await r.continue();
      const response = await r.fetch();
      await r.fulfill({
        response,
        json: { ...(await response.json()), setup: { complete: true } },
      });
    });
    await page.goto(site.origin + "/dashboard/workspace/plugins/vm-provider/fake");
    const form = page.locator("#plugin-page");
    const status = page.locator("#plugin-status");
    const button = (name: string) => form.getByRole("button", { name, exact: true });
    const credential = form.getByRole("form", { name: "Secret: Access key", exact: true });
    const keyAction = (name: string) => credential.getByRole("button", { name, exact: true });
    const count = form.getByLabel("Count", { exact: true });
    const toggle = form.locator("input[type=checkbox]");
    await count.fill("0");
    await button("Save settings").click();
    await expect(form.getByRole("alert")).toBeVisible();
    await count.fill("3");
    await toggle.setChecked(width !== 1440);
    await button("Save settings").click();
    await expect(form.getByText("Settings saved.")).toBeVisible();
    await page.reload();
    await expect(toggle).toBeChecked({ checked: width !== 1440 });
    await expect(count).toHaveValue("3");
    await expect(page.locator("#plugin-repository")).toHaveCount(0);
    const note = form.getByText(/A repository can set its own value/);
    await expect(note).toHaveCount(1);
    await expect(note).toBeHidden();
    await note.locator("..").getByRole("button").hover();
    await expect(note).toBeVisible();
    await page.locator(".settings-scroll").first().dispatchEvent("scroll");
    await expect(note).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(note).toBeHidden();
    for (const label of ["Save", "Replace"]) {
      await form.getByLabel("Access key", { exact: true }).fill("private-marker");
      await keyAction(label).click();
      await expect(form.getByText("Credential saved.")).toBeVisible();
      await expect(form.getByLabel("Access key", { exact: true })).toHaveValue("");
    }
    await status.getByRole("button", { name: "Check now", exact: true }).click();
    await expect(status.getByText(/echo · \[redacted\]/)).toBeVisible();
    await expect(status).not.toContainText("private-marker");
    await expect(form).not.toContainText("private-marker");
    await keyAction("Remove").click();
    await expect(keyAction("Save")).toBeVisible();
    await page.reload();
    await count.fill("5");
    const url = site.origin + "/api/settings/plugins";
    const headers = {
      cookie: site.adminCookie,
      origin: site.origin,
      "x-paws-csrf": site.adminCsrfToken,
      "content-type": "application/json",
    };
    const { entries } = await (await fetch(url, { headers })).json();
    expect(
      (
        await fetch(url, {
          method: "PUT",
          headers,
          body: JSON.stringify({
            id: entries[0].id,
            expectedRevision: entries[0].revision,
            values: { ...entries[0].workspace, count: 7 },
          }),
        })
      ).ok,
    ).toBe(true);
    await button("Save settings").click();
    await expect(form.getByText(/Settings changed/)).toBeVisible();
    await page.reload();
    await expect(count).toHaveValue("7");
    await context.setExtraHTTPHeaders({ cookie: site.cookie });
    await page.reload();
    await expect(page).toHaveURL(site.origin + "/dashboard/settings/account");
    await expect(form).toHaveCount(0);
    await expect(count).toHaveCount(0);
    await expect(form.locator('input[type="password"]')).toHaveCount(0);
    expect(errors).toEqual([]);
    await context.close();
    console.log("Plugin settings verified at", width);
  }
} finally {
  await browser.close();
  await site.close();
}
