export const routes: readonly string[] = `
/api/evidence
/api/evidence/*
/api/evidence/:id
/api/evidence/:id/metadata
/api/evidence-uploads/retry
`
  .trim()
  .split("\n");
