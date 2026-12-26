export const routes: readonly string[] = `
/api/work
/api/work/archive
/api/work/files
/api/work/files/:id
/api/work/local-change
/api/work/proposals
/api/work/relations
/api/work/schedules
/api/work/schedules/:id
/api/work/templates
/api/work/templates/:id
`
  .trim()
  .split("\n");
