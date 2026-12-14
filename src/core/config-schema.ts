import { Type } from "typebox";
import type { Static, TSchema } from "typebox";

export const CONFIG_VERSION = 2;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const FAILURE_POLICIES = ["fail", "native"] as const;
export const PROMPT_PLACEHOLDERS = ["conversation", "previousSummary", "turnPrefix", "customInstructions"] as const;
export const NOTICE_PLACEHOLDERS = ["maxTurns", "memoryDir"] as const;

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]*";

const nonEmptyWithPlaceholders = (names: readonly string[]): string =>
  `^(?=[\\s\\S]*\\S)(?![\\s\\S]*\\{\\{(?!(?:${names.join("|")})\\}\\})[^{}]+\\}\\})`;

export const PATTERNS = {
  model: "^[^/\\s]+/\\S+$",
  provider: "^[^/\\s]+$",
  profileName: `^(?!(?:native|reset)$)${NAME}$`,
  sessionId: `^${NAME}$`,
  nonEmpty: "\\S",
  prompt: nonEmptyWithPlaceholders(PROMPT_PLACEHOLDERS),
  notice: nonEmptyWithPlaceholders(NOTICE_PLACEHOLDERS),
} as const;

const strict = { additionalProperties: false } as const;

const TokensSchema = Type.Integer({ minimum: 1 });
const ModelSchema = Type.String({ pattern: PATTERNS.model });
const NonEmptySchema = Type.String({ pattern: PATTERNS.nonEmpty });

const summarizerOptions = {
  thinkingLevel: Type.Optional(Type.Enum(THINKING_LEVELS)),
  prompt: Type.Optional(Type.String({ pattern: PATTERNS.prompt })),
  summaryRetries: Type.Optional(Type.Integer({ minimum: 0 })),
  failurePolicy: Type.Optional(Type.Enum(FAILURE_POLICIES)),
};

export const SummarizerSchema = Type.Union([
  Type.Object({ mode: Type.Literal("native") }, strict),
  Type.Object({ mode: Type.Literal("same-model"), ...summarizerOptions }, strict),
  Type.Object(
    { mode: Type.Literal("specified"), models: Type.Array(ModelSchema, { minItems: 1, uniqueItems: true }), ...summarizerOptions },
    strict,
  ),
]);

const IdleSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    afterIdleMinutes: Type.Optional(Type.Number({ minimum: 1, maximum: 1440 })),
    minContextTokens: Type.Optional(TokensSchema),
  },
  strict,
);

const LimitsSchema = Type.Object(
  {
    hard: Type.Optional(TokensSchema),
    softGap: Type.Optional(TokensSchema),
    endOfTurn: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  strict,
);

const DueSchema = Type.Object(
  {
    maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
    notice: Type.Optional(Type.String({ pattern: PATTERNS.notice })),
  },
  strict,
);

const CompactNowSchema = Type.Object({ minContext: Type.Optional(TokensSchema) }, strict);

const layerSchema = <Summarizer extends TSchema>(summarizer: Summarizer) =>
  Type.Object(
    {
      summarizer: Type.Optional(summarizer),
      limits: Type.Optional(LimitsSchema),
      due: Type.Optional(DueSchema),
      compactNow: Type.Optional(CompactNowSchema),
      idle: Type.Optional(IdleSchema),
    },
    strict,
  );

const sessionEntrySchema = <Summarizer extends TSchema>(summarizer: Summarizer) =>
  Type.Object(
    {
      label: NonEmptySchema,
      memoryDir: NonEmptySchema,
      overrides: Type.Optional(layerSchema(summarizer)),
      replacedBy: Type.Optional(Type.String({ pattern: PATTERNS.sessionId })),
    },
    strict,
  );

const sharedFileProperties = <Summarizer extends TSchema>(summarizer: Summarizer) => ({
  version: Type.Literal(CONFIG_VERSION),
  memoryDir: Type.Optional(NonEmptySchema),
  default: Type.Optional(layerSchema(summarizer)),
  providers: Type.Optional(Type.Record(Type.String({ pattern: PATTERNS.provider }), layerSchema(summarizer), strict)),
  models: Type.Optional(Type.Record(Type.String({ pattern: PATTERNS.model }), layerSchema(summarizer), strict)),
  profiles: Type.Optional(Type.Record(Type.String({ pattern: PATTERNS.profileName }), layerSchema(summarizer), strict)),
});

const userFileSchema = <Summarizer extends TSchema>(summarizer: Summarizer) =>
  Type.Object(
    {
      ...sharedFileProperties(summarizer),
      sessions: Type.Optional(Type.Record(Type.String({ pattern: PATTERNS.sessionId }), sessionEntrySchema(summarizer), strict)),
    },
    strict,
  );

const projectFileSchema = <Summarizer extends TSchema>(summarizer: Summarizer) => Type.Object(sharedFileProperties(summarizer), strict);

export const ConfigLayerSchema = layerSchema(SummarizerSchema);
export const SessionEntrySchema = sessionEntrySchema(SummarizerSchema);
export const ConfigFileSchema = userFileSchema(SummarizerSchema);
export const ProjectConfigFileSchema = projectFileSchema(SummarizerSchema);

export const ConfigFileShapeSchema = userFileSchema(Type.Any());
export const ProjectConfigFileShapeSchema = projectFileSchema(Type.Any());

export const ResolvedSettingsSchema = Type.Object(
  {
    summarizer: SummarizerSchema,
    limits: Type.Required(LimitsSchema, strict),
    due: Type.Required(DueSchema, strict),
    compactNow: Type.Required(CompactNowSchema, strict),
    idle: Type.Required(IdleSchema, strict),
    memoryDir: NonEmptySchema,
  },
  strict,
);

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type Summarizer = Static<typeof SummarizerSchema>;
export type ConfigLayer = Static<typeof ConfigLayerSchema>;
export type SessionEntry = Static<typeof SessionEntrySchema>;
export type ConfigFile = Static<typeof ConfigFileSchema>;
export type ProjectConfigFile = Static<typeof ProjectConfigFileSchema>;
export type ResolvedSettings = Static<typeof ResolvedSettingsSchema>;

export const DEFAULT_SETTINGS = {
  summarizer: { mode: "native" },
  hardFractionOfWindow: 0.8,
  softGap: 30_000,
  endOfTurn: 0,
  due: {
    maxTurns: 3,
    notice:
      "Compaction is due. You have up to {{maxTurns}} turns to save your progress to {{memoryDir}}, then call compact_now with a focus note.",
  },
  compactNowMinFractionOfWindow: 0.2,
  idle: { enabled: false, enabledOnceConfigured: true, afterIdleMinutes: 60, minContextTokens: 50_000 },
  memoryDir: ".pi-memory",
} as const;
