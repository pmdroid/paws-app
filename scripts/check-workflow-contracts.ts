import type { z } from "zod";
import type { workflowContracts } from "../src/settings";
import type { BriefTemplates, ExperimentalSettings, QueueSettings } from "../src/config";
import type { MergeSettingsView } from "../src/dashboard/src/merge-settings";
import type { SkillListing } from "../src/dashboard/src/client/skills";
import type { HookListing } from "../src/dashboard/src/client/hooks";
import type { FindingSettings } from "../src/dashboard/src/client/finding-settings";

type Routes = typeof workflowContracts;
type Body<K extends keyof Routes> = z.infer<Routes[K]["responses"][200]>;
type Fits<View, Response extends View> = Response;
type Brief = BriefTemplates & { defaultTemplate: string; placeholders: string[] };
type Preview = { text: string; total: number; sections: { name: string; characters: number }[] };
export type Responses = [
  Fits<Brief, Body<"brief" | "saveBrief">>,
  Fits<Preview, Body<"preview">>,
  Fits<HookListing, Body<"hooks" | "changeHooks">>,
  Fits<SkillListing, Body<"skills" | "saveSkills" | "changeSkills">>,
  Fits<MergeSettingsView, Body<"merging" | "saveMerging">>,
  Fits<{ queue: QueueSettings }, Body<"queue" | "saveQueue">>,
  Fits<FindingSettings, Body<"findings" | "saveFindings" | "groupFindings">>,
  Fits<ExperimentalSettings, Body<"experimental" | "saveExperimental">>,
];
