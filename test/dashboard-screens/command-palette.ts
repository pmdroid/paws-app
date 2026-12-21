import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [
  {
    name: "command-palette",
    path: "/issues",
    api,
    act: async (page) => await page.keyboard.press("Control+k"),
  },
] satisfies Screen[];
