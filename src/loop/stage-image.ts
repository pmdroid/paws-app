import { compareScreenshots } from "./screenshot-diff";

export async function compareStageScreenshots(before: Blob, after: Blob) {
  const max = 10_000_000;
  if (before.size > max || after.size > max) return null;
  return compareScreenshots(
    new Uint8Array(await before.arrayBuffer()),
    new Uint8Array(await after.arrayBuffer()),
    true,
  );
}
