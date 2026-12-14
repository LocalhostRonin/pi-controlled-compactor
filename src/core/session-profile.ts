import { isRecord } from "./config-parse.ts";

export const SESSION_PROFILE_ENTRY = "pi-controlled-compactor:profile";

export const NATIVE_SESSION_PROFILE = "native";

export type SessionProfileEntry = {
  type: string;
  customType?: string;
  data?: unknown;
};

export function getSessionProfile(entries: readonly SessionProfileEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "custom" || entry.customType !== SESSION_PROFILE_ENTRY) continue;
    const data = entry.data;
    if (!isRecord(data) || data.version !== 1) {
      throw new Error(`Invalid ${SESSION_PROFILE_ENTRY} session entry`);
    }
    if (data.profile === null) return undefined;
    if (typeof data.profile !== "string" || !data.profile.trim()) {
      throw new Error(`Invalid ${SESSION_PROFILE_ENTRY} profile name`);
    }
    return data.profile;
  }
  return undefined;
}
