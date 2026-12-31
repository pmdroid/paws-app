/* Why: Nobody knows what the plugin still did, so a caller must not take this for a refusal. */
export class PluginProcessEnded extends Error {
  override readonly name = "PluginProcessEnded";
}
