import type { HostAnswer, RepositoryAccess } from "../core";

export const NO_CODE_HOST = "No code host is connected.";

const unavailable = async (): Promise<HostAnswer<never>> => ({
  state: "unavailable",
  message: NO_CODE_HOST,
});

/* Invariant: A Paws without a code host answers this for every repository, so work waits for one. */
export const noRepositoryAccess: RepositoryAccess = { gitAccess: unavailable, bot: unavailable };
