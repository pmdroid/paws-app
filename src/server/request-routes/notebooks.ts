export const routes: readonly string[] = `
/api/notebooks
/api/notebooks/:kind/:id
/api/notebooks/:kind/:id/edits
/api/notebooks/:kind/:id/forget
/api/notebooks/:kind/:id/undo
`
  .trim()
  .split("\n");
