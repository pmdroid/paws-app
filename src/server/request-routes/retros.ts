export const routes: readonly string[] = `
/api/retros/history
/api/retros/preview
/api/retros/reports/:id
/api/retros/reports/:id/digest
/api/retros/reports/:id/items/:item/evidence
/api/retros/reports/:id/prompt
/api/retros/reports/:id/report
/api/retros/reports/:id/settings
/api/retros/runs
/api/retros/schedule
/api/retros/settings
`
  .trim()
  .split("\n");
