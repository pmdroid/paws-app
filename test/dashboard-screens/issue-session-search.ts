import { statusApi, type Screen } from "./screen";
const api = statusApi();
const path = "/issues/ENG-101";
Object.assign(api["/api" + path] as object, {
  sessionSearch: { itemId: "ENG-101", hidden: false },
});
export default [
  {
    name: "issue-session-search",
    path,
    widths: [1440, 390],
    api,
    async act(page) {
      const details = page.locator(".work-details-open");
      if (await details.isVisible()) await details.click();
      await page.getByRole("button", { name: "Hide from search" }).waitFor();
    },
  },
] satisfies Screen[];
