import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [
  {
    name: "new-work",
    path: "/issues",
    api,
    act: async (page) => await page.locator("#new-work summary").first().click(),
  },
] satisfies Screen[];
