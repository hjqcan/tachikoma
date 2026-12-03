/**
 * server 对引擎的结构化端口（@hjqcan/tachikoma-core 的 ChatEngine/ChatSession 天然满足）。
 * 测试用 fake 实现脚本化事件，零网络零 pi 依赖。
 */

import type {
  ChatEventWire,
  CompactionResult,
  ContextSnapshot,
  MemoryRecord,
  MemoryRequest,
  MemorySnapshot,
  ModelListing,
  ModelRef,
  SessionSummary,
  SkillInfo,
  ThinkingLevel,
  Toolset,
  WorkspaceState,
} from '@hjqcan/tachikoma-protocol';

export interface ServerSessionPort {
  readonly id: string;
  readonly model: ModelRef;
  readonly thinkingLevel: ThinkingLevel;
  readonly memoryStatus: MemorySnapshot;
  readonly activeTools: readonly string[];
  /** live 会话的工作区授予；null = 零工具 */
  readonly workspace: WorkspaceState | null;
  /** live 会话已加载的 skills；null = 无授予 */
  readonly skills: readonly SkillInfo[] | null;
  send(
    text: string,
    options?: {
      signal?: AbortSignal;
      turnId?: string;
      allowUserInput?: boolean;
      requireApproval?: boolean;
      readOnly?: boolean;
      memoryRequest?: MemoryRequest;
      skipMemoryWriteback?: true;
      workspaceFeedbackExcerpt?: string;
      references?: import('@hjqcan/tachikoma-protocol').TextReference[];
      images?: { name?: string | undefined; mimeType: string; data: string }[];
    }
  ): AsyncGenerator<ChatEventWire>;
  abort(): Promise<boolean>;
  respondToUserInput?(turnId: string, callId: string, answer: string): boolean;
  respondToApproval(callId: string, approved: boolean, scope?: 'call' | 'session'): boolean;
  setModel(model: ModelRef): Promise<ModelRef>;
  setThinkingLevel(level: ThinkingLevel): ThinkingLevel;
  rename(title: string): string;
  prepareTitle?(
    draftTitle: string | undefined,
    opening: string
  ): { title: string | null; revision?: string };
  generateTitle?(locale: 'zh-CN' | 'en', revision?: string): Promise<string | null>;
  getContext?(): ContextSnapshot;
  setContextWindow?(tokens: number | null, model: ModelRef): ContextSnapshot;
  compact(instructions?: string): Promise<CompactionResult>;
  close(): Promise<void>;
}

export interface ServerEnginePort {
  createSession(init?: {
    persistEmpty?: boolean;
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
    title?: string;
    /** 会话级工作区授予（不持久化；重开回到引擎默认） */
    workDir?: string;
    toolset?: Toolset;
    /** 会话级 skill 授予，替换引擎默认（[] = 显式无）；要求工作区授予 */
    skills?: string[];
  }): Promise<ServerSessionPort>;
  openSession(sessionId: string): Promise<ServerSessionPort | null>;
  listSessions(): Promise<SessionSummary[]>;
  deleteSession(sessionId: string): Promise<boolean>;
  listModels(): Promise<ModelListing[]>;
  /** 从转录导出文本回合历史；账本缺失/缺"人"侧时 server 用它重建重放缓存 */
  history(sessionId: string): Promise<ChatEventWire[]>;
  /** 记忆管理面（capability 'memory-management'）；库禁用时抛错 */
  memoryList(): Promise<MemoryRecord[]>;
  memorySearch(query: string): Promise<MemoryRecord[]>;
  memoryForget(memoryId: string): Promise<boolean>;
  memorySaveWorkspaceFeedback?(text: string): Promise<string>;
  memorySetActive?(input: {
    memoryId: string; memoryType: 'fact' | 'preference' | 'feedback'; active: boolean; expectedUpdatedAt?: string;
  }): Promise<boolean>;
  memoryClear(): Promise<number>;
}
