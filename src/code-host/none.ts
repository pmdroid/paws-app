import type { HostAnswer, RepositoryAccess } from "../core";

export const NO_CODE_HOST = "No code host is connected.";

const refused = async (): Promise<HostAnswer<never>> => ({
  state: "refused",
  message: NO_CODE_HOST,
});

/* Invariant: What a Paws without a code host answers for every repository. */
export const noRepositoryAccess: RepositoryAccess = { gitAccess: refused, bot: refused };
