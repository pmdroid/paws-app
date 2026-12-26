import { gitHub } from "../../packages/plugin-github/src";

export type BundledCodeHost = typeof gitHub;

/* Invariant: The one line that brings GitHub into Paws. With `null` here Paws has no code host. */
export const bundledCodeHost: BundledCodeHost | null = gitHub;
