import { createWorkspaceRelated } from "./workspace-related";
import { createAgentAccountSettings } from "./agent-account-settings";
import { mountHelpers } from "./helper-settings";
import { createBriefSettings } from "./brief-settings";
import { createDoctorChecks } from "./doctor-checks";
import { createHookSettings } from "./hooks";
import { mountPluginPackages } from "./plugin-packages";
import { mountPluginPage } from "./plugin-settings";
import { createExperimentalSettings } from "./experimental-settings";
import { createIssueVmSettings } from "./issue-vm-settings";
import { createAuditSettings } from "./workspace-audit";
import { createRequiredAccounts } from "./required-accounts";
import { mountWorkPayer } from "./work-payer";
import { createMembersSettings } from "./workspace-members";
import { createMergeSettings } from "./merge-settings";
import { createNotebooks } from "./notebooks";
import { createPerformance } from "./performance";
import { dropStaleSaveBar } from "./settings-save-bar";
import { mountWorkspaceOverview } from "./settings-overview";
import type { ViewStatus } from "./issue-tracker";
import { createSkillSettings } from "./skills";
import { createStorageDisk } from "./storage-disk";
import { createStorageSettings } from "./storage-settings";
import { createAlertSettings } from "./alert-settings";
import { mountVmCosts } from "./vm-costs";
import { createVmTest } from "./vm-test";
import { createItemLimitSettings } from "./item-limit-settings";
import { createLimitSettings } from "./limit-settings";
import { createWebhookSettings } from "./webhook-settings";

export function createSettingsMounts(
  paint: () => void,
  open: (path: string) => void,
  summary: (status: ViewStatus | null) => void,
) {
  const webhooks = createWebhookSettings();
  const skillSettings = createSkillSettings();
  const mergeSettings = createMergeSettings(paint);
  const hookSettings = createHookSettings();
  const briefSettings = createBriefSettings();
  const storageSettings = createStorageSettings();
  const alertSettings = createAlertSettings();
  const storageDisk = createStorageDisk();
  const performancePage = createPerformance();
  const issueVmSettings = createIssueVmSettings();
  const vmTest = createVmTest();
  const doctorChecks = createDoctorChecks();
  const itemLimitSettings = createItemLimitSettings();
  const limitSettings = createLimitSettings();
  const experimentalSettings = createExperimentalSettings();
  const notebooks = createNotebooks();
  const agentAccountSettings = createAgentAccountSettings();

  const required = createRequiredAccounts();
  const membersSettings = createMembersSettings();
  const auditSettings = createAuditSettings();
  const related = createWorkspaceRelated();

  return {
    mount(engine: string) {
      dropStaleSaveBar();
      related();
      webhooks.mount(document.querySelector<HTMLElement>("#webhook-settings"), engine);
      const overviewRoot = document.querySelector<HTMLElement>("#settings-overview");
      const setupRoot = document.querySelector<HTMLElement>("#workspace-onboarding");
      if (overviewRoot || setupRoot)
        mountWorkspaceOverview(overviewRoot ?? setupRoot!, !!setupRoot, summary);
      const helpers = document.querySelector<HTMLElement>("#helper-settings");
      if (helpers) mountHelpers(helpers, engine);
      const skillsRoot = document.querySelector<HTMLElement>("#skill-settings");
      if (skillsRoot) skillSettings.mount(skillsRoot, engine);
      const mergeRoot = document.querySelector<HTMLElement>("#merge-settings");
      mergeSettings.mount(mergeRoot, engine);
      const hooksRoot = document.querySelector<HTMLElement>("#hook-settings");
      if (hooksRoot) hookSettings.mount(hooksRoot, engine);
      const accountsRoot = document.querySelector<HTMLElement>("#agent-account-settings");
      if (accountsRoot) agentAccountSettings.mount(accountsRoot, engine);
      limitSettings.mount(document.querySelector<HTMLElement>("#limit-settings"), engine);
      const pluginRoot = document.querySelector<HTMLElement>("#plugin-page");
      if (pluginRoot) mountPluginPage(pluginRoot, engine, open);
      const packageRoot = document.querySelector<HTMLElement>("#plugin-packages");
      if (packageRoot) mountPluginPackages(packageRoot, engine, summary);
      const experimentalRoot = document.querySelector<HTMLElement>("#experimental-settings");
      if (experimentalRoot) experimentalSettings.mount(experimentalRoot, engine);
      notebooks.mount(document.querySelector<HTMLElement>("#notebooks-page"), engine);
      const storageRoot = document.querySelector<HTMLElement>("#storage-settings");
      if (storageRoot) storageSettings.mount(storageRoot, engine);
      const alertRoot = document.querySelector<HTMLElement>("#alert-settings");
      if (alertRoot) alertSettings.mount(alertRoot, engine);
      const storageDiskRoot = document.querySelector<HTMLElement>("#storage-disk-settings");
      if (storageDiskRoot) storageDisk.mount(storageDiskRoot, engine);
      const performanceRoot = document.querySelector<HTMLElement>("#performance-settings");
      if (performanceRoot) performancePage.mount(performanceRoot, engine);
      vmTest.mount(document.querySelector<HTMLElement>("#test-vm"), engine);
      const vmCostsRoot = document.querySelector<HTMLElement>("#vm-costs");
      if (vmCostsRoot) mountVmCosts(vmCostsRoot);
      const issueVmRoot = document.querySelector<HTMLElement>("#issue-vm-settings");
      if (issueVmRoot) issueVmSettings.mount(issueVmRoot, engine);
      const doctorRoot = document.querySelector<HTMLElement>("#doctor-checks");
      if (doctorRoot) doctorChecks.mount(doctorRoot, engine);
      itemLimitSettings.mount(document.querySelector<HTMLElement>("#item-limit-settings"), engine);
      const payerRoot = document.querySelector<HTMLElement>("#work-payer-settings");
      if (payerRoot && engine) mountWorkPayer(payerRoot, engine);
      const requiredRoot = document.querySelector<HTMLElement>("#required-accounts-settings");
      if (requiredRoot) required.mount(requiredRoot, engine);
      const membersRoot = document.querySelector<HTMLElement>("#members-settings");
      if (membersRoot) membersSettings.mount(membersRoot);
      const auditRoot = document.querySelector<HTMLElement>("#audit-settings");
      if (auditRoot) auditSettings.mount(auditRoot);
      const briefSettingsRoot = document.querySelector<HTMLElement>("#brief-settings");
      if (briefSettingsRoot) briefSettings.mount(briefSettingsRoot, engine);
    },
  };
}
