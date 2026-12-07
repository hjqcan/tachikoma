import type { AISDKModelConfig, ExportMemoryResult, GoodMemory, MemoryScope } from 'goodmemory';
import {
  createAISDKEmbeddingAdapter,
  createDeterministicMemoryExtractor,
  createGoodMemory,
  createLLMMemoryExtractor,
  createLocalEmbeddingAdapter,
} from 'goodmemory';
import type { GoodMemoryRuntimeKit } from 'goodmemory/runtime-kit';
import { createGoodMemoryRuntimeKit } from 'goodmemory/runtime-kit';

import type {
  ChatMemoryEmbeddingConfig,
  ChatMemoryModelConfig,
  ChatRecalledMemory,
} from './types.ts';

export interface CreateChatMemoryRuntimeInput {
  databasePath: string;
  userId: string;
  /** 配置神经向量时启用 recommended 检索；辅助抽取可单独使用。 */
  embedding?: ChatMemoryEmbeddingConfig;
  extractor?: ChatMemoryModelConfig;
}

/** apiKeyEnv → 引擎进程环境变量；指了名却为空是配置错误，构造期即失败 */
function resolveMemoryModel(
  kind: 'embedding' | 'extractor',
  config: ChatMemoryModelConfig
): AISDKModelConfig {
  let apiKey: string | undefined;
  if (config.apiKeyEnv) {
    apiKey = process.env[config.apiKeyEnv];
    if (!apiKey) {
      throw new Error(
        `Memory ${kind} adapter apiKeyEnv is not set in the environment: ${config.apiKeyEnv}`
      );
    }
  }
  return {
    provider: 'openai',
    model: config.model,
    ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

export interface ChatMemoryRuntime {
  databasePath: string;
  kit: GoodMemoryRuntimeKit;
  /** 裸 GoodMemory 实例：记忆管理面（export/recall/forget）走它；注入 kit 的测试形态下缺席 */
  memory?: GoodMemory;
  scope(sessionId: string): MemoryScope;
}

/**
 * goodmemory 召回结果的桶级命中判定。
 * 空库时 buildContext 仍会渲染框架头（如"用户记忆上下文："），所以
 * "召回到了东西"必须看召回桶/元数据命中，不能只看渲染文本非空。
 */
export function recallHasHits(recall: unknown): boolean {
  if (!recall || typeof recall !== 'object') {
    return false;
  }
  for (const value of Object.values(recall)) {
    if (Array.isArray(value) && value.length > 0) {
      return true;
    }
  }
  const metadata = (recall as { metadata?: unknown }).metadata;
  if (metadata && typeof metadata === 'object') {
    const hits = (metadata as Record<string, unknown>).hits;
    if (Array.isArray(hits) && hits.length > 0) {
      return true;
    }
  }
  return false;
}

/** 记忆管理面/召回明细共用的扁平 UI 行（GoodMemory 各桶记录的投影） */
export interface ChatMemoryRecord {
  id: string;
  type:
    | 'fact'
    | 'preference'
    | 'reference'
    | 'episode'
    | 'feedback'
    | 'archive'
    | 'experience'
    | 'profile';
  content: string;
  sourceExcerpt?: string;
  updatedAt?: string;
  tags?: string[];
  importance?: number;
  createdAt?: string;
  lifecycle?: 'active' | 'superseded' | 'inactive';
  /** 仅搜索/召回结果携带（recall 命中分） */
  score?: number;
}

const MEMORY_BUCKETS: Record<string, ChatMemoryRecord['type']> = {
  facts: 'fact',
  preferences: 'preference',
  references: 'reference',
  episodes: 'episode',
  feedback: 'feedback',
  archives: 'archive',
  experiences: 'experience',
};

const MEMORY_LIFECYCLES = new Set<ChatMemoryRecord['lifecycle']>([
  'active',
  'superseded',
  'inactive',
]);

function recordContent(record: Record<string, unknown>): string {
  if (typeof record.content === 'string') return record.content;
  if (typeof record.summary === 'string') return record.summary;
  if (typeof record.rule === 'string') return record.rule;
  if (typeof record.excerpt === 'string') return record.excerpt;
  if (typeof record.title === 'string') {
    return typeof record.pointer === 'string'
      ? `${record.title} — ${record.pointer}`
      : record.title;
  }
  if (typeof record.category === 'string' && 'value' in record) {
    return `${record.category}: ${JSON.stringify(record.value)}`;
  }
  // Every populated profile section must remain visible/searchable in management.
  if (record.identity && typeof record.identity === 'object') {
    const parts: string[] = [];
    for (const section of ['identity', 'expertise', 'activeContext']) {
      const values = record[section];
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      for (const [key, value] of Object.entries(values)) {
        const text =
          typeof value === 'string'
            ? value
            : Array.isArray(value)
              ? value.filter((item): item is string => typeof item === 'string').join(', ')
              : '';
        if (text.trim()) parts.push(`${section}.${key}: ${text}`);
      }
    }
    if (parts.length > 0) return parts.join(' · ');
  }
  return JSON.stringify(record);
}

/** Profile is a user-level singleton, not a workspace-owned record. */
export function profileMemoryId(userId: string): string {
  return `gmprofile:v1:${encodeURIComponent(userId)}`;
}

export function projectMemoryProfile(profile: unknown): ChatMemoryRecord[] {
  if (!profile || typeof profile !== 'object') return [];
  const record = profile as Record<string, unknown>;
  if (typeof record.userId !== 'string') return [];
  return [
    {
      id: profileMemoryId(record.userId),
      type: 'profile',
      content: recordContent(record),
      tags: ['shared-user-profile'],
      ...(typeof record.updatedAt === 'string' ? { createdAt: record.updatedAt } : {}),
    },
  ];
}

/** Verified excerpts are for the author's local management view, separate from model context. */
export function projectAuthorExcerpts(durable: ExportMemoryResult['durable'], scope: MemoryScope) {
  const owns = (record: MemoryScope) => record.userId === scope.userId && record.tenantId === scope.tenantId &&
    record.workspaceId === scope.workspaceId && record.agentId === scope.agentId;
  const sources = (durable.sourceMessages ?? []).filter((s) => s.role === 'user' && owns(s));
  const byId = new Map(sources.map((s) => [s.id, s]));
  const bySession = new Map<string, typeof sources>();
  for (const source of sources) {
    if (!source.sessionId) continue;
    const messages = bySession.get(source.sessionId);
    if (messages) messages.push(source);
    else bySession.set(source.sessionId, [source]);
  }
  const rules = new Map(durable.feedback.filter((r) => owns(r) && r.appliesTo === 'workspace' &&
    r.tags?.includes('workspace-feedback')).map((r) => [r.id, r]));
  const excerpts = new Map<string, { text: string; sessionId?: string }>();
  const linked = new Set<string>();
  const revisions = new Map<string, string>();
  const store = (id: string, text: string, sessionId?: string, rule?: string) => {
    if (text.length > 480) {
      const start = rule ? Math.max(0, text.indexOf(rule) - 60) : 0;
      text = (start ? '…' : '') + text.slice(start, start + 478) + (text.length > start + 478 ? '…' : '');
    }
    excerpts.set(id, { text, ...(sessionId && { sessionId }) });
  };
  for (const e of durable.evidence) {
    if (owns(e) && e.kind === 'correction_context' && e.source.method === 'confirmed' && e.linkedMemoryIds.length === 2) {
      const previous = e.linkedMemoryIds.map((id) => rules.get(id)).find((r) => r?.lifecycle === 'superseded' &&
        r.supersededBy && e.linkedMemoryIds.includes(r.supersededBy));
      const next = previous?.supersededBy ? rules.get(previous.supersededBy) : undefined;
      if (previous && next?.source.method === 'confirmed' && next.evidence?.includes(e.id) &&
          previous.sessionId === next.sessionId && previous.kind === next.kind) {
        revisions.set(previous.id, next.id);
        continue; // A review receipt supplies lineage. Its editorial wording is not an author quote.
      }
    }
    for (const id of e.linkedMemoryIds) linked.add(id);
    if (!owns(e) || e.kind !== 'conversation_excerpt' || e.sourceRecordIds?.length !== 1 || !e.excerpt) continue;
    const source = byId.get(e.sourceRecordIds[0]!);
    if (!source || source.sessionId !== e.sessionId || !e.sourceMessageIds.includes(source.sourceMessageId ?? source.id)) continue;
    const clipped = e.excerpt.length > 16 && e.excerpt.endsWith('...') ? e.excerpt.slice(0, -3) : undefined;
    for (const id of e.linkedMemoryIds) {
      const rule = rules.get(id);
      if (rule?.source.method === 'explicit' && rule.sessionId === source.sessionId && rule.evidence?.includes(e.id) &&
          (e.excerpt === rule.rule || (clipped && rule.rule.startsWith(clipped))) && source.content.includes(rule.rule)) {
        store(id, source.content, source.sessionId, rule.rule);
      } else if (source.content.includes(e.excerpt) || (clipped && source.content.startsWith(clipped))) {
        store(id, e.excerpt, source.sessionId);
      }
    }
  }
  // Earlier releases stored confirmed rules without evidence IDs. Match verbatim only
  // within their originating session; multiple author messages leave attribution ambiguous.
  for (const rule of rules.values()) {
    if (rule.source.method !== 'explicit' || !rule.sessionId || !rule.rule || rule.evidence?.length || linked.has(rule.id)) continue;
    const matches = (bySession.get(rule.sessionId) ?? []).filter((s) =>
      s.content.trim() === rule.rule || (rule.rule.length >= 12 && s.content.includes(rule.rule)));
    const first = matches[0];
    // Replaying the same turn can leave two ingestion rows for one unchanged author message.
    if (first && matches.every((s) => s === first ||
      (first.sourceMessageId && s.sourceMessageId === first.sourceMessageId && s.content === first.content))) {
      store(rule.id, first.content, rule.sessionId, rule.rule);
    }
  }
  for (const root of rules.values()) {
    const quote = excerpts.get(root.id);
    if (root.source.method !== 'explicit' || !quote) continue;
    let next = revisions.get(root.id);
    while (next && !excerpts.has(next)) {
      excerpts.set(next, quote);
      next = revisions.get(next);
    }
  }
  return excerpts;
}

/** 把 exportMemory/recall 的记录桶投影成扁平行；未知桶与非记录条目静默跳过 */
export function projectMemoryBuckets(
  buckets: unknown,
  excerpts?: ReadonlyMap<string, { text: string; sessionId?: string }>
): ChatMemoryRecord[] {
  if (!buckets || typeof buckets !== 'object') return [];
  const rows: ChatMemoryRecord[] = [];
  for (const [bucket, type] of Object.entries(MEMORY_BUCKETS)) {
    const entries = (buckets as Record<string, unknown>)[bucket];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.id !== 'string') continue;
      const source = excerpts?.get(record.id);
      rows.push({
        id: record.id,
        type,
        content: recordContent(record),
        ...(source && source.sessionId === record.sessionId && { sourceExcerpt: source.text }),
        ...(typeof record.updatedAt === 'string' && { updatedAt: record.updatedAt }),
        ...(Array.isArray(record.tags)
          ? { tags: record.tags.filter((t) => typeof t === 'string') }
          : {}),
        ...(typeof record.importance === 'number' ? { importance: record.importance } : {}),
        ...(typeof record.createdAt === 'string'
          ? { createdAt: record.createdAt }
          : typeof record.updatedAt === 'string'
            ? { createdAt: record.updatedAt }
            : {}),
        ...(MEMORY_LIFECYCLES.has(record.lifecycle as ChatMemoryRecord['lifecycle'])
          ? { lifecycle: record.lifecycle as NonNullable<ChatMemoryRecord['lifecycle']> }
          : {}),
      });
    }
  }
  return rows;
}

function truncate(text: string): string {
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

/**
 * recall 结果 → 事件里的召回明细。以 metadata.hits 为准（durable 桶之外，
 * profile/workingMemory 等运行时命中也如实呈现），预览从各桶按 id 反查。
 */
export function projectRecalledMemories(
  recall: unknown,
  recordRefs: readonly string[] = [],
  deliveredWorkspaceFeedbackIds?: readonly string[]
): ChatRecalledMemory[] {
  const result = recall && typeof recall === 'object' ? (recall as Record<string, unknown>) : {};
  const hits = (result.metadata as { hits?: unknown } | undefined)?.hits;
  const findById = (id: string): Record<string, unknown> | undefined => {
    for (const [key, value] of Object.entries(result)) {
      if (key === 'metadata') continue;
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (entry && typeof entry === 'object' && (entry as { id?: unknown }).id === id) {
            return entry as Record<string, unknown>;
          }
        }
      } else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (record.id === id || record.userId === id) return record;
      }
    }
    return undefined;
  };
  const rows: ChatRecalledMemory[] = [];
  const seen = new Set<string>();
  if (Array.isArray(hits)) {
    for (const hit of hits) {
      if (!hit || typeof hit !== 'object') continue;
      const { id, type, score } = hit as { id?: unknown; type?: unknown; score?: unknown };
      if (typeof id !== 'string' || typeof type !== 'string') continue;
      const source = findById(id);
      if (deliveredWorkspaceFeedbackIds && type === 'feedback' && source &&
          Array.isArray(source.tags) && source.tags.includes('workspace-feedback') &&
          !deliveredWorkspaceFeedbackIds.includes(id)) continue;
      rows.push({
        id,
        type,
        preview: source ? truncate(recordContent(source)) : '',
        ...(typeof score === 'number' ? { score } : {}),
      });
      seen.add(`${type}:${id}`);
    }
  }
  for (const recordRef of recordRefs) {
    const match = /^gmrec:v1:[^:]+:experience:(.+)$/u.exec(recordRef);
    if (!match) continue;
    const encodedId = match[1];
    if (!encodedId) continue;
    let canonicalId: string;
    try {
      canonicalId = decodeURIComponent(encodedId);
    } catch {
      continue;
    }
    const key = `experience:${canonicalId}`;
    if (seen.has(key)) continue;
    rows.push({ id: recordRef, type: 'experience', preview: recordRef });
    seen.add(key);
  }
  return rows;
}

export function createChatMemoryRuntime(input: CreateChatMemoryRuntimeInput): ChatMemoryRuntime {
  const memory = createGoodMemory({
    storage: { provider: 'sqlite', url: input.databasePath },
    // 本地哈希向量与 recommended 的词项通道重复。单独启用抽取器时保留本地检索。
    ...(input.embedding ? { retrieval: { preset: 'recommended' as const } } : {}),
    adapters: {
      assistedExtractor: input.extractor
        ? createLLMMemoryExtractor({ model: resolveMemoryModel('extractor', input.extractor) })
        : createDeterministicMemoryExtractor(),
      embeddingAdapter: input.embedding
        ? createAISDKEmbeddingAdapter({
            model: resolveMemoryModel('embedding', input.embedding),
            ...(input.embedding.dimensions !== undefined
              ? { expectedDimensions: input.embedding.dimensions }
              : {}),
          })
        : createLocalEmbeddingAdapter(),
    },
  });
  const kitOptions = { memory, stableFactOrder: true, includeWorkspaceFeedback: true };
  const kit = createGoodMemoryRuntimeKit(kitOptions);

  return {
    databasePath: input.databasePath,
    kit,
    memory,
    scope(sessionId) {
      return {
        userId: input.userId,
        workspaceId: 'tachikoma',
        agentId: 'tachikoma',
        sessionId,
      };
    },
  };
}
