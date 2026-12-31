export const routes: readonly string[] = `
/api/plugin-pages
/api/plugin-pages/:plugin
/api/plugin-pages/:plugin/press
/api/plugin-pages/:plugin/rows/:row
/api/plugin-pages/:plugin/rows/:row/helper
`
  .trim()
  .split("\n");
