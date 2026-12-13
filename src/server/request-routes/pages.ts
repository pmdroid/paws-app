export const routes: readonly string[] = `
/
/dashboard
/dashboard/*
/dashboard/:page
/dashboard/assets/:file
/dashboard/runs/:id/transcript
/evidence/:id
/status
/status/:page
`
  .trim()
  .split("\n");
