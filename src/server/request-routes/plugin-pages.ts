export const routes: readonly string[] = `
/api/plugin-pages
/api/plugin-pages/:plugin
/api/plugin-pages/:plugin/rows/:row
`
  .trim()
  .split("\n");
