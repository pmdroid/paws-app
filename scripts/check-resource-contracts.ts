import type { z } from "zod";
import type { resourceContracts } from "../src/settings";
import type { ItemLimitSettings, TimeLimitSettings } from "../src/config";
import type { AccountRequirements } from "../src/db";
import type { StorageUsageView } from "../src/storage-usage";
import type { VmProviderStatus } from "../src/dashboard/src/client/vm-provider-catalogue";

type Routes = typeof resourceContracts;
type Reply<K extends Exclude<keyof Routes, "refresh">> = z.infer<Routes[K]["responses"][200]>;
type Fits<View, Actual extends View> = Actual;
type Storage = {
  kind: "local" | "s3";
  source: string;
  bucket: string | null;
  endpoint: string | null;
  region: string | null;
  accessKeyId: string | null;
  hasSecretAccessKey: boolean;
  hasSessionToken: boolean;
};
type Member = { id: string; name: string | null; states: Record<string, string> };
type Accounts = { requirements: AccountRequirements; suggested: string[]; members: Member[] };
export type Responses = [
  Fits<Storage, Reply<"storage" | "saveStorage">>,
  Fits<{ ok: boolean; error?: string }, Reply<"check">>,
  Fits<StorageUsageView, Reply<"usage">>,
  Fits<{ started: true }, z.infer<Routes["refresh"]["responses"][202]>>,
  Fits<TimeLimitSettings, Reply<"time" | "saveTime">>,
  Fits<ItemLimitSettings, Reply<"items" | "saveItems">>,
  Fits<Accounts, Reply<"accounts" | "saveAccounts">>,
  Fits<VmProviderStatus, Reply<"providers" | "saveProviders">>,
];
