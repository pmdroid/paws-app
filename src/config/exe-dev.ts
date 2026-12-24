import {
  readVmProviderToken,
  vmProviderTokenPath,
  vmProviderTokenStatus,
} from "./vm-provider-tokens";

export function exeDevTokenPath(home: string) {
  return vmProviderTokenPath(home, "exe-dev");
}
export function readExeDevToken(home: string, migrate = true) {
  return readVmProviderToken(home, "exe-dev", migrate);
}
export type ExeDevTokenStatus = "absent" | "empty" | "readable" | "unreadable";
export function exeDevTokenStatus(home: string) {
  return vmProviderTokenStatus(home, "exe-dev");
}
