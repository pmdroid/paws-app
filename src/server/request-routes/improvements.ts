export const routes: readonly string[] = `
/api/improvements
/api/improvements/:id
/api/improvements/:id/criterion
/api/improvements/:id/decision
/api/improvements/:id/delegate
/api/improvements/:id/deliveries/:delivery/cancel
/api/improvements/:id/deliveries/:delivery/destination
/api/improvements/:id/deliveries/:delivery/retry
/api/improvements/:id/follow-through
/api/improvements/:id/recovery
/api/improvements/:id/verification
/api/improvements/attention
`
  .trim()
  .split("\n");
