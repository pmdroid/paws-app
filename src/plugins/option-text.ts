/* Invariant: What a person reads about one way to sign in or about one key. Paws shows it as it is and adds no words of its own. */
export type OptionText = Readonly<{
  label: string;
  /* Why: Says who pays for the work and when Paws uses this option. */
  description: string;
  link: Readonly<{ label: string; url: `https://${string}` }>;
}>;

const filled = (value: unknown, longest: number) =>
  typeof value === "string" && value.trim() !== "" && value.length <= longest;

/* Security: The link opens from the settings page, so anything but a plain https address is refused before the plugin starts. */
export function optionTextProblem(option: OptionText): string | null {
  /* Why: A plugin is plain JavaScript, so it can leave the whole text out. */
  const { label, description, link } = (option ?? {}) as Partial<OptionText>;
  if (!filled(label, 80)) return "needs a label of at most 80 characters";
  if (!filled(description, 400)) return "needs a description of at most 400 characters";
  if (!filled(link?.label, 80)) return "needs a link with a label of at most 80 characters";
  const address = String(link?.url);
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url?.protocol !== "https:" || url.username || url.password)
    return "needs a link that starts with https:// and has no user name";
  return null;
}
