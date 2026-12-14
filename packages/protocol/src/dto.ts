/**
 * DTO schemas —— core JSON-safe 类型的 wire 镜像。
 * 全部 strictObject：未知顶层字段一律拒绝（防止引擎内部字段意外上线）。
 */

import { z } from 'zod';

export const referenceMetaSchema = z.strictObject({
  path: z.string().min(1), label: z.string().min(1), version: z.string().min(1), revision: z.string().min(1),
});
export const textReferenceSchema = referenceMetaSchema.extend({ text: z.string() });
export type TextReference = z.infer<typeof textReferenceSchema>;
export type ReferenceMeta = z.infer<typeof referenceMetaSchema>;

export const modelRefSchema = z.strictObject({
  provider: z.string(),
  model: z.string(),
});
export type ModelRef = z.infer<typeof modelRefSchema>;

export const contextPolicySchema = z.strictObject({
  windowTokens: z.number().int().positive().nullable(),
  autoCompact: z.boolean(),
  thresholdPercent: z.number().int().min(50).max(95),
  /** Route's normal working window when the physical model also supports a larger tier. */
  catalogWindow: z.number().int().positive().optional(),
});
export type ContextPolicy = z.infer<typeof contextPolicySchema>;
export const contextDefaultsSchema = z.strictObject({
  fallback: contextPolicySchema,
  models: z.record(z.string(), contextPolicySchema),
});
export const contextSnapshotSchema = z.strictObject({
  model: modelRefSchema,
  usedTokens: z.number().int().nonnegative(),
  estimated: z.boolean(),
  hasHistory: z.boolean(),
  // Zero denotes a virtual route with no reported physical window yet.
  windowTokens: z.number().int().nonnegative(),
  defaultWindow: z.number().int().nonnegative(),
  maxWindow: z.number().int().nonnegative(),
  budget: z.number().int().positive().nullable(),
  autoCompact: z.boolean(),
  thresholdTokens: z.number().int().nonnegative(),
  pending: z.boolean(),
});
export type ContextSnapshot = z.infer<typeof contextSnapshotSchema>;

export const modelListingSchema = z.strictObject({
  provider: z.string(),
  model: z.string(),
  reasoning: z.boolean(),
  /** 上下文窗口与单次输出上限（tokens）；上下文用量仪表的分母 */
  contextWindow: z.number(),
  maxTokens: z.number(),
});
export type ModelListing = z.infer<typeof modelListingSchema>;

export const thinkingLevelSchema = z.enum([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;

export const usageSchema = z.strictObject({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  cacheWrite1h: z.number().optional(),
  reasoning: z.number().optional(),
  totalTokens: z.number(),
  cost: z.strictObject({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    total: z.number(),
    /** Pi 区分服务商返回的账单金额与本地按费率估算的总价。 */
    totalFromProvider: z.boolean().optional(),
  }),
});
export type Usage = z.infer<typeof usageSchema>;

export const toolsetSchema = z.enum(['read-only', 'coding']);
export type Toolset = z.infer<typeof toolsetSchema>;

/** live 会话的工作区授予状态；授予不持久化（重开会话需重新授予），列表摘要不携带 */
export const workspaceStateSchema = z.strictObject({
  root: z.string(),
  toolset: toolsetSchema,
  tools: z.array(z.string()),
});
export type WorkspaceState = z.infer<typeof workspaceStateSchema>;

/** 已加载 skill 的展示信息（capability 'skills'）；授予同为 live 态，不持久化 */
export const skillInfoSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
});
export type SkillInfo = z.infer<typeof skillInfoSchema>;

export const memoryStatusSchema = z.enum([
  'disabled',
  'ready',
  'recalled',
  'empty',
  'degraded',
  'write-failed',
]);
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;
export const memoryRequestSchema = z.enum(['remember', 'workspace-feedback']);
export type MemoryRequest = z.infer<typeof memoryRequestSchema>;

/** 记忆管理面的扁平记录行（GoodMemory 各桶投影；score 仅搜索结果携带） */
export const memoryRecordSchema = z.strictObject({
  id: z.string(),
  type: z.enum([
    'fact',
    'preference',
    'reference',
    'episode',
    'feedback',
    'archive',
    'experience',
    'profile',
  ]),
  content: z.string(),
  sourceExcerpt: z.string().optional(),
  updatedAt: z.string().optional(),
  tags: z.array(z.string()).optional(),
  importance: z.number().optional(),
  createdAt: z.string().optional(),
  lifecycle: z.enum(['active', 'superseded', 'inactive']).optional(),
  score: z.number().optional(),
});
export type MemoryRecord = z.infer<typeof memoryRecordSchema>;

export const memorySnapshotSchema = z.strictObject({
  enabled: z.boolean(),
  status: memoryStatusSchema,
  databasePath: z.string().optional(),
  error: z.string().optional(),
});
export type MemorySnapshot = z.infer<typeof memorySnapshotSchema>;

export const sessionSummarySchema = z.strictObject({
  sessionId: z.string(),
  title: z.string().optional(),
  titleIsPreview: z.literal(true).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  messageCount: z.number(),
  model: modelRefSchema.nullable(),
  thinkingLevel: thinkingLevelSchema.nullable(),
  status: z.enum(['ready', 'corrupt']),
  error: z.string().optional(),
  /** 仅 live 会话携带（server 侧补充） */
  workspace: workspaceStateSchema.optional(),
  /** 仅 live 会话携带（server 侧补充）：已加载 skills（capability 'skills'） */
  skills: z.array(skillInfoSchema).optional(),
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const compactionResultSchema = z.strictObject({
  summary: z.string(),
  firstKeptEntryId: z.string(),
  tokensBefore: z.number(),
  estimatedTokensAfter: z.number().optional(),
  usage: usageSchema.optional(),
});
export type CompactionResult = z.infer<typeof compactionResultSchema>;
