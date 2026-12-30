/* Security: Text from a plugin, an agent or a file name stays text in Markdown. It draws no link, mention or picture. */
export function inertMarkdown(text: string): string {
  return text
    .replace(/[\\`*_[\]<>|~&!]/g, "\\$&")
    .replace(/@/g, "@⁠")
    .replace(/#(?=\w)/g, "#⁠")
    .replace(/:\/\//g, ":⁠//")
    .replace(/\bwww\./gi, (match) => `${match.slice(0, 3)}⁠.`);
}
