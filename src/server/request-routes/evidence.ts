export const routes: readonly string[] = `
/api/evidence
/api/evidence/*
/api/evidence/:id
/api/evidence/:id/metadata
`
  .trim()
  .split("\n");
