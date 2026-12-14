import { CONFIG_VERSION, DEFAULT_SETTINGS } from "./config-schema.ts";
import type { ConfigFile, ConfigLayer, ProjectConfigFile, ResolvedSettings, SessionEntry } from "./config-schema.ts";

export interface LoadedConfig {
  user: ConfigFile;
  project: ProjectConfigFile;
}

export interface Selection {
  sessionId?: string;
  profile?: string;
}

export const EMPTY_CONFIG: ProjectConfigFile = { version: CONFIG_VERSION };

const present = <T>(value: T | undefined): value is T => value !== undefined;

const own = <T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;

const fractionOf = (fraction: number, windowTokens: number): number => Math.max(1, Math.floor(fraction * windowTokens));

const sessionOf = (config: LoadedConfig, selection: Selection): SessionEntry | undefined =>
  selection.sessionId === undefined ? undefined : own(config.user.sessions, selection.sessionId);

export function layersFor(config: LoadedConfig, provider: string, modelId: string, selection: Selection = {}): ConfigLayer[] {
  const files = [config.user, config.project];
  const session = sessionOf(config, selection);
  const profile = selection.profile;
  return [
    ...files.map((file) => file.default),
    ...files.map((file) => own(file.providers, provider)),
    ...files.map((file) => own(file.models, `${provider}/${modelId}`)),
    session?.overrides,
    ...files.map((file) => (profile === undefined ? undefined : own(file.profiles, profile))),
  ].filter(present);
}

export function resolveSettings(
  config: LoadedConfig,
  provider: string,
  modelId: string,
  contextWindow: number,
  selection: Selection = {},
): ResolvedSettings {
  const layers = layersFor(config, provider, modelId, selection);
  const highest = <T>(pick: (layer: ConfigLayer) => T | undefined): T | undefined => layers.map(pick).filter(present).at(-1);
  const idleConfigured = layers.some((layer) => layer.idle !== undefined);
  return {
    summarizer: highest((layer) => layer.summarizer) ?? DEFAULT_SETTINGS.summarizer,
    limits: {
      hard: highest((layer) => layer.limits?.hard) ?? fractionOf(DEFAULT_SETTINGS.hardFractionOfWindow, contextWindow),
      softGap: highest((layer) => layer.limits?.softGap) ?? DEFAULT_SETTINGS.softGap,
      endOfTurn: highest((layer) => layer.limits?.endOfTurn) ?? DEFAULT_SETTINGS.endOfTurn,
    },
    due: {
      maxTurns: highest((layer) => layer.due?.maxTurns) ?? DEFAULT_SETTINGS.due.maxTurns,
      notice: highest((layer) => layer.due?.notice) ?? DEFAULT_SETTINGS.due.notice,
    },
    compactNow: {
      minContext: highest((layer) => layer.compactNow?.minContext) ?? fractionOf(DEFAULT_SETTINGS.compactNowMinFractionOfWindow, contextWindow),
    },
    idle: {
      enabled:
        highest((layer) => layer.idle?.enabled) ?? (idleConfigured ? DEFAULT_SETTINGS.idle.enabledOnceConfigured : DEFAULT_SETTINGS.idle.enabled),
      afterIdleMinutes: highest((layer) => layer.idle?.afterIdleMinutes) ?? DEFAULT_SETTINGS.idle.afterIdleMinutes,
      minContextTokens: highest((layer) => layer.idle?.minContextTokens) ?? DEFAULT_SETTINGS.idle.minContextTokens,
    },
    memoryDir: sessionOf(config, selection)?.memoryDir ?? config.project.memoryDir ?? config.user.memoryDir ?? DEFAULT_SETTINGS.memoryDir,
  };
}
