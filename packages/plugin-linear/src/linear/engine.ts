import { createLinearAccessReads } from "./access";
import { createLinearLedger } from "./budget";
import { createLinearFileTransfer } from "./files";
import { callerClient, createLinearClient, defaultCallerClient } from "./graphql";
import { createLinearIssueDelegation } from "./issue-delegation";
import { createLinearIssueLifecycle } from "./issue-lifecycle";
import { cacheLinearMemberships, createLinearMembershipReads } from "./membership";
import { exchangeLinearCode, linearAuthorizeUrl, refreshLinearToken } from "./oauth";
import { createLinearProjectIssues } from "./project-issues";
import { createLinearBrowserSignIn } from "./sign-in";
import {
  createLinearInstallAuth,
  createLinearSource,
  linearClientSettings,
  readLinearInstallation,
} from "./source";
import { createLinearTracker } from "./tracker";

/* Invariant: Everything Paws calls to reach Linear. The package brings all of it, so sign-in, members and issues never use two versions at once. Reading a webhook stays with Paws. */
export const linearEngine = {
  cacheLinearMemberships,
  callerClient,
  createLinearAccessReads,
  createLinearBrowserSignIn,
  createLinearClient,
  createLinearFileTransfer,
  createLinearInstallAuth,
  createLinearIssueDelegation,
  createLinearIssueLifecycle,
  createLinearLedger,
  createLinearMembershipReads,
  createLinearProjectIssues,
  createLinearSource,
  createLinearTracker,
  defaultCallerClient,
  exchangeLinearCode,
  linearAuthorizeUrl,
  linearClientSettings,
  readLinearInstallation,
  refreshLinearToken,
};
export type LinearEngine = typeof linearEngine;
