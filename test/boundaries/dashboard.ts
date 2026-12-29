export default [
  "assets",
  "config",
  "db",
  "runner-transcripts",
  "core",
  "dashboard-links",
  "http-contract",
  "webhook-body",
  "issue-vm",
  "item-phase",
  // Why: A type only. The plugin list has a group for every plugin kind, and the type check says when one is missing.
  "plugins",
];
