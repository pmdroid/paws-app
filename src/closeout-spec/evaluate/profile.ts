import { loadedRuleFiles, routeFits } from "../../core";
import { PUBLIC_POLICY_PATH } from "../policy/resolve";
import type { PolicyFile, PolicyProfiles, ResolvedRequirement } from "../types";

export type CloseoutRoute = {
  name: string;
  profile: string;
  paths: string[];
  maxFiles: number;
  maxLines: number;
  highRiskGlobs: string[];
};

export type RoutedChange = {
  paths: readonly string[] | null | undefined;
  lines: number | undefined;
};

export const PROFILE_KEPT_ALL_CODE = "profile-skipped-nothing";

const OPTIONAL_SKIP = "optional, no profile added it";

type Profiled<P> = { ok: true; policy: P; note?: string } | { ok: false; message: string };

/* Invariant: An optional check that no profile added stays skipped, also where nobody applied a profile. */
export function skipReason(item: { optional?: boolean; skipped?: string }): string | undefined {
  return item.skipped ?? (item.optional === true ? OPTIONAL_SKIP : undefined);
}

/* Why: An added check always runs, so it can't be lost to its own paths or to a change that outgrew
   the route. A skip needs a change that still fits the route, and counts for nothing while unsure. */
export function applyProfile<
  P extends {
    items: ResolvedRequirement[];
    profiles?: PolicyProfiles;
    entryPath?: string | null;
    files?: readonly PolicyFile[];
  },
>(policy: P, route: CloseoutRoute | undefined, change: RoutedChange): Profiled<P> {
  if (route === undefined) return { ok: true, policy };
  const profile = Object.hasOwn(policy.profiles ?? {}, route.profile)
    ? policy.profiles?.[route.profile]
    : undefined;
  if (profile === undefined)
    return {
      ok: false,
      message: `The route ${route.name} asks for the profile ${route.profile}, which ${PUBLIC_POLICY_PATH} does not have. Add it under profiles there, or change the route's checks in .agents/paws.yaml and start this work again.`,
    };
  const skip = new Set(profile.skip);
  const add = new Set(profile.add);
  const misfit = skip.size === 0 ? undefined : unfit(route, change, policy.files ?? []);
  const items = policy.items.map((item): ResolvedRequirement => {
    if (add.has(item.id)) return addedItem(item);
    if (skip.has(item.id) && misfit === undefined)
      return {
        ...item,
        skipped: `skipped by profile ${route.profile} of route ${route.name}`,
        skippedBy: { profile: route.profile, route: route.name },
      };
    return item;
  });
  return {
    ok: true,
    policy: { ...policy, items },
    ...(misfit === undefined
      ? {}
      : {
          note: `Profile ${route.profile} of route ${route.name} skipped no check. ${misfit}`,
        }),
  };
}

function unfit(
  route: CloseoutRoute,
  change: RoutedChange,
  files: readonly PolicyFile[],
): string | undefined {
  const { paths, lines } = change;
  if (paths == null || lines === undefined)
    return "The changed files could not be compared with the route.";
  const fit = routeFits(route, { paths, lines }, [
    ...route.highRiskGlobs,
    ...loadedRuleFiles(files.map((file) => file.path)),
  ]);
  return fit.fits ? undefined : fit.reason;
}

function addedItem(item: ResolvedRequirement): ResolvedRequirement {
  const { optional, paths, except, ...rest } = item;
  const added = {
    ...(optional === undefined ? {} : { optional }),
    ...(paths === undefined ? {} : { paths }),
    ...(except === undefined ? {} : { except }),
    ...("minChangedLines" in rest && rest.minChangedLines !== undefined
      ? { minChangedLines: rest.minChangedLines }
      : {}),
  };
  if ("minChangedLines" in rest) delete rest.minChangedLines;
  return Object.assign(rest, { added }) as ResolvedRequirement;
}
