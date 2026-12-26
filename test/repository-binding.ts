// Why: A runner command names its repository by ID, and the item's row keeps the host's address.
export function repositoryBinding({ id, baseSha }: { id: string; baseSha: string }) {
  const [owner = id, repo = id] = id.split("/");
  return { owner, repo, remoteUrl: `https://github.com/${id}.git`, baseSha };
}
