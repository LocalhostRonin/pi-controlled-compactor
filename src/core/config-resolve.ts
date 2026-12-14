import { CONFIG_VERSION, DEFAULT_SETTINGS } from "./config-schema.ts";
import type { ConfigFile, ConfigLayer, ProjectConfigFile, ResolvedSettings, SessionEntry, Summarizer } from "./config-schema.ts";

declare const windowBrand: unique symbol;

export type ContextWindow = number & { readonly [windowBrand]: true };

export type ResolvedIdle = ResolvedSettings["idle"];

export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface LoadedConfig {
  user: ConfigFile;
  project: ProjectConfigFile;
}

export interface Selection {
  sessionId?: string;
  profile?: string;
}

interface SourcedLayer {
  source: string | undefined;
  layer: ConfigLayer;
}

export const EMPTY_CONFIG: ProjectConfigFile = { version: CONFIG_VERSION };

const present = <T>(value: T | undefined): value is T => value !== undefined;

const own = <T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;

const fractionOf = (fraction: number, window: ContextWindow): number => Math.max(1, Math.floor(fraction * window));

const sessionOf = (config: LoadedConfig, selection: Selection): SessionEntry | undefined =>
  selection.sessionId === undefined ? undefined : own(config.user.sessions, selection.sessionId);

const sourced = (source: string | undefined, layer: ConfigLayer | undefined): SourcedLayer[] => (layer === undefined ? [] : [{ source, layer }]);

function sourcedLayersFor(config: LoadedConfig, model: ModelRef | undefined, selection: Selection): SourcedLayer[] {
  const modelKey = model === undefined ? undefined : `${model.provider}/${model.modelId}`;
  const profile = selection.profile;
  const forModel = (map: "providers" | "models", key: string | undefined): SourcedLayer[] =>
    key === undefined
      ? []
      : [
          ...sourced(`${map}.${key}`, own(config.user[map], key)),
          ...sourced(`project ${map}.${key}`, own(config.project[map], key)),
        ];
  return [
    ...sourced(undefined, config.user.default),
    ...sourced("project default", config.project.default),
    ...forModel("providers", model?.provider),
    ...forModel("models", modelKey),
    ...sourced("session overrides", sessionOf(config, selection)?.overrides),
    ...(profile === undefined
      ? []
      : [
          ...sourced(`session profile ${profile}`, own(config.user.profiles, profile)),
          ...sourced(`session profile ${profile}`, own(config.project.profiles, profile)),
        ]),
  ];
}

export function layersFor(config: LoadedConfig, model: ModelRef | undefined, selection: Selection = {}): ConfigLayer[] {
  return sourcedLayersFor(config, model, selection).map(({ layer }) => layer);
}

export const hasProfile = (config: LoadedConfig, name: string): boolean =>
  own(config.user.profiles, name) !== undefined || own(config.project.profiles, name) !== undefined;

const highest = <T>(layers: readonly ConfigLayer[], pick: (layer: ConfigLayer) => T | undefined): T | undefined =>
  layers.map(pick).filter(present).at(-1);

const summarizerOf = (layers: readonly ConfigLayer[]): Summarizer => highest(layers, (layer) => layer.summarizer) ?? DEFAULT_SETTINGS.summarizer;

function idleOf(layers: readonly ConfigLayer[]): ResolvedIdle {
  const configured = layers.some((layer) => layer.idle !== undefined);
  return {
    enabled: highest(layers, (layer) => layer.idle?.enabled) ?? (configured ? DEFAULT_SETTINGS.idle.enabledOnceConfigured : DEFAULT_SETTINGS.idle.enabled),
    afterIdleMinutes: highest(layers, (layer) => layer.idle?.afterIdleMinutes) ?? DEFAULT_SETTINGS.idle.afterIdleMinutes,
    minContextTokens: highest(layers, (layer) => layer.idle?.minContextTokens) ?? DEFAULT_SETTINGS.idle.minContextTokens,
  };
}

export const resolveSummarizer = (config: LoadedConfig, model: ModelRef | undefined, selection: Selection = {}): Summarizer =>
  summarizerOf(layersFor(config, model, selection));

export const resolveIdle = (config: LoadedConfig, model: ModelRef | undefined, selection: Selection = {}): ResolvedIdle =>
  idleOf(layersFor(config, model, selection));

export function describeIdleSource(config: LoadedConfig, model: ModelRef | undefined, selection: Selection = {}): string | undefined {
  return sourcedLayersFor(config, model, selection)
    .filter(({ layer }) => layer.idle !== undefined)
    .at(-1)?.source;
}

export function resolveSettings(config: LoadedConfig, model: ModelRef, window: ContextWindow, selection: Selection = {}): ResolvedSettings {
  const layers = layersFor(config, model, selection);
  return {
    summarizer: summarizerOf(layers),
    limits: {
      hard: highest(layers, (layer) => layer.limits?.hard) ?? fractionOf(DEFAULT_SETTINGS.hardFractionOfWindow, window),
      softGap: highest(layers, (layer) => layer.limits?.softGap) ?? DEFAULT_SETTINGS.softGap,
      endOfTurn: highest(layers, (layer) => layer.limits?.endOfTurn) ?? DEFAULT_SETTINGS.endOfTurn,
    },
    due: {
      maxTurns: highest(layers, (layer) => layer.due?.maxTurns) ?? DEFAULT_SETTINGS.due.maxTurns,
      notice: highest(layers, (layer) => layer.due?.notice) ?? DEFAULT_SETTINGS.due.notice,
    },
    compactNow: {
      minContext: highest(layers, (layer) => layer.compactNow?.minContext) ?? fractionOf(DEFAULT_SETTINGS.compactNowMinFractionOfWindow, window),
    },
    idle: idleOf(layers),
    memoryDir: sessionOf(config, selection)?.memoryDir ?? config.project.memoryDir ?? config.user.memoryDir ?? DEFAULT_SETTINGS.memoryDir,
  };
}
