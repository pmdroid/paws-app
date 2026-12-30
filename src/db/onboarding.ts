import type { Q } from "./db";
import {
  claimSettingSteps,
  readSettingForUpdateSteps,
  readSettingSteps,
  updateSettingSteps,
} from "./settings";

type Audience = { workspaceId: string; userId: string; role: string };
type Progress = {
  revision: number;
  status: "active" | "paused" | "complete";
  preset: string;
  resumeAt: string;
};

function key(viewer: Audience) {
  return (
    "onboarding.v1." +
    JSON.stringify([
      viewer.workspaceId,
      viewer.role,
      viewer.role === "admin" ? null : viewer.userId,
    ])
  );
}

/* Invariant: A missing row belongs to an existing user. Only workspace creation and invitation acceptance start onboarding. */
export function* startOnboardingSteps(q: Q, viewer: Audience, now: number) {
  const selected =
    viewer.role === "admin" ? yield* readSettingSteps(q, "initial-setup-preset") : null;
  const preset =
    selected === "local" || selected === "host" || selected === "tracker" ? selected : null;
  const initial: Progress = {
    revision: 1,
    status: "active",
    preset: preset ?? "local",
    resumeAt:
      viewer.role === "member"
        ? "workspace"
        : !preset
          ? "workflow"
          : preset === "local"
            ? "agents"
            : "webhooks",
  };
  yield* claimSettingSteps(q, key(viewer), JSON.stringify(initial), now);
}

export function* onboardingSteps(q: Q, viewer: Audience) {
  const value = yield* readSettingSteps(q, key(viewer));
  return value === null ? null : (JSON.parse(value) as Progress);
}

export function* saveOnboardingSteps(
  q: Q,
  viewer: Audience,
  change: Omit<Progress, "revision"> & { expectedRevision: number },
  now: number,
) {
  const name = key(viewer);
  const raw = yield* readSettingForUpdateSteps(q, name);
  const current = raw === null ? null : (JSON.parse(raw) as Progress);
  if (!current || current.revision !== change.expectedRevision) return null;
  const next: Progress = {
    revision: current.revision + 1,
    status: change.status,
    resumeAt: change.resumeAt,
    preset: change.preset,
  };
  yield* updateSettingSteps(q, name, () => JSON.stringify(next), now);
  return next;
}
