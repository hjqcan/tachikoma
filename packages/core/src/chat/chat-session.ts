import { referenceMetadata, type PromptContext } from './text-references.ts';
import type {
  AgentSession,
  AgentSessionEvent,
  ModelRuntime,
} from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { GoodMemoryRuntimeKit, RuntimeKitMessage } from 'goodmemory/runtime-kit';
import { randomUUID } from 'node:crypto';

import { USER_INPUT_TOOL, type UserInput } from './user-input.ts';
import { withAgyProgress } from './agy-provider.ts';
import { SessionContext } from './session-context.ts';
import { SessionTitles } from './session-title.ts';
import { EventQueue } from './event-queue.ts';
import { projectRecalledMemories, recallHasHits } from './memory.ts';
import { credentialSafeError, safeErrorMessage } from './safe-error.ts';
import { WORKSPACE_TOOLS, type ToolApprovalBridge } from './workspace-guard.ts';
import type {
  ChatCompactionResult,
  ChatContextDefaults,
  ChatEvent,
  ChatMemorySnapshot,
  ChatMemoryStatus,
  ChatMessageCompleteEvent,
  ChatModelRef,
  ChatSendOptions,
  ChatSkillInfo,
  ChatThinkingLevel,
  ChatToolset,
  ChatUsage,
  ChatWorkspaceState,
} from './types.ts';

const TITLE_MAX_LENGTH = 60;


interface EnabledMemoryBinding {
  enabled: true;
  databasePath: string;
  kit?: GoodMemoryRuntimeKit;
  scope: {
    userId: string;
    workspaceId: 'tachikoma';
    agentId: 'tachikoma';
    sessionId: string;
  };
  startupError?: string;
  timezone?: string;
}

interface DisabledMemoryBinding {
  enabled: false;
}

/** @internal */
export type ChatMemoryBinding = EnabledMemoryBinding | DisabledMemoryBinding;

/** @internal */
export interface ChatSessionDependencies {
  agentSession: AgentSession;
  contextDefaults?: ChatContextDefaults;
  modelRuntime: ModelRuntime;
  memory: ChatMemoryBinding;
  promptMemoryContext: PromptContext;
  /** 本会话允许的工具名集合；空集 = 零工具（第一圈默认） */
  allowedTools: readonly string[];
  /** 本会话的工作区授予（canonical 根 + 工具集）；缺省 = 零工具 */
  workspace?: { root: string; toolset: ChatToolset };
  /** 本会话已加载的 skills（live 授予，不落盘） */
  skills?: readonly ChatSkillInfo[];
  /** 策略扩展的审批桥；ChatSession 在回合内挂 request，回合外审批一律拒绝 */
  approvalBridge: ToolApprovalBridge;
  approvalTimeoutMs: number;
  userInput?: UserInput;
  onClose(sessionId: string): void;
}

function cloneUsage(usage: Usage): ChatUsage {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.cacheWrite1h !== undefined ? { cacheWrite1h: usage.cacheWrite1h } : {}),
    ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
    totalTokens: usage.totalTokens,
    cost: { ...usage.cost },
  };
}

function emptyUsage(): ChatUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function textContent(message: AssistantMessage): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

function toModelRef(message: AssistantMessage): ChatModelRef {
  return { provider: message.provider, model: message.model };
}

/** base64 → 精确字节数（扣除 padding） */
export function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, (data.length / 4) * 3 - padding);
}

function deriveTitle(text: string): string {
  const firstLine = text.trim().split('\n')[0] ?? '';
  return firstLine.length > TITLE_MAX_LENGTH
    ? `${firstLine.slice(0, TITLE_MAX_LENGTH)}…`
    : firstLine;
}

function terminalStatus(message: AssistantMessage): ChatMessageCompleteEvent['status'] {
  if (message.stopReason === 'stop' || message.stopReason === 'length') return 'success';
  if (message.stopReason === 'aborted') return 'interrupted';
  return 'failed';
}

function toolOutputText(result: unknown): string {
  if (typeof result === 'string') return result;
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return result == null ? '' : JSON.stringify(result);
  return content
    .map((part) => {
      if (part && typeof part === 'object' && 'text' in part) {
        return String((part as { text: unknown }).text);
      }
      if (part && typeof part === 'object' && 'mimeType' in part) {
        return `[image:${String((part as { mimeType: unknown }).mimeType)}]`;
      }
      return String(part);
    })
    .join('\n');
}

export class ChatSession {
  private readonly agentSession: AgentSession;
  private readonly context: SessionContext;
  private readonly titles: SessionTitles;
  private manualCompaction = false;
  private readonly modelRuntime: ModelRuntime;
  private readonly memory: ChatMemoryBinding;
  private readonly promptMemoryContext: PromptContext;
  private readonly workspaceGrant: { root: string; toolset: ChatToolset } | undefined;
  private readonly skillsInfo: readonly ChatSkillInfo[] | undefined;
  private readonly approvalBridge: ToolApprovalBridge;
  private readonly userInput: UserInput | undefined;
  private readonly approvalTimeoutMs: number;
  private readonly pendingApprovals = new Map<
    string,
    {
      tool: string;
      finish: (
        approved: boolean,
        reason: 'reply' | 'timeout' | 'aborted',
        scope?: 'call' | 'session'
      ) => void;
    }
  >();
  /** 本会话内免询问放行的工具（respondToApproval scope 'session' 建立；随会话消亡） */
  private readonly sessionApprovedTools = new Set<string>();
  private readonly onClose: (sessionId: string) => void;
  private memoryStarted = false;
  private memoryState: ChatMemorySnapshot;
  private activeTurnId: string | null = null;
  private activeRun: Promise<void> | null = null;
  private closed = false;

  /** @internal */
  constructor(dependencies: ChatSessionDependencies) {
    const allowed = new Set(dependencies.allowedTools);
    const unexpected = dependencies.agentSession
      .getActiveToolNames()
      .filter((name) => !allowed.has(name));
    if (unexpected.length > 0) {
      throw new Error(`Session has tools outside the allowed set: ${unexpected.join(', ')}`);
    }
    this.agentSession = dependencies.agentSession;
    this.context = new SessionContext(this.agentSession, dependencies.contextDefaults);
    this.modelRuntime = dependencies.modelRuntime;
    this.titles = new SessionTitles(this.agentSession, this.modelRuntime);
    this.memory = dependencies.memory;
    this.promptMemoryContext = dependencies.promptMemoryContext;
    this.workspaceGrant = dependencies.workspace;
    this.skillsInfo = dependencies.skills;
    this.userInput = dependencies.userInput;
    this.approvalBridge = dependencies.approvalBridge;
    this.approvalTimeoutMs = dependencies.approvalTimeoutMs;
    this.onClose = dependencies.onClose;
    this.memoryState = dependencies.memory.enabled
      ? {
          enabled: true,
          status: dependencies.memory.startupError ? 'degraded' : 'ready',
          databasePath: dependencies.memory.databasePath,
          ...(dependencies.memory.startupError ? { error: dependencies.memory.startupError } : {}),
        }
      : { enabled: false, status: 'disabled' };
  }

  get id(): string {
    return this.agentSession.sessionId;
  }

  get model(): ChatModelRef {
    const model = this.agentSession.model;
    if (!model) {
      throw new Error('Chat session has no model. Configure credentials and a model first.');
    }
    return { provider: model.provider, model: model.id };
  }

  get thinkingLevel(): ChatThinkingLevel {
    return this.agentSession.thinkingLevel;
  }

  get memoryStatus(): ChatMemorySnapshot {
    return { ...this.memoryState };
  }

  get activeTools(): readonly string[] {
    return this.agentSession.getActiveToolNames();
  }

  /** 本会话的工作区授予状态；null = 零工具会话 */
  get workspace(): ChatWorkspaceState | null {
    return this.workspaceGrant
      ? { ...this.workspaceGrant, tools: [...this.agentSession.getActiveToolNames()] }
      : null;
  }

  /** 本会话已加载的 skills；null = 无授予 */
  get skills(): ChatSkillInfo[] | null {
    return this.skillsInfo?.length ? this.skillsInfo.map((skill) => ({ ...skill })) : null;
  }

  async *send(text: string, options: ChatSendOptions = {}): AsyncGenerator<ChatEvent> {
    this.assertOpen();
    if (this.activeTurnId) {
      throw new Error(`Session ${this.id} is already generating a response.`);
    }

    const observedAt = new Date().toISOString();
    const turnId = options.turnId ?? randomUUID();
    const messageId = randomUUID();
    const events = new EventQueue<ChatEvent>();
    this.activeTurnId = turnId;
    this.promptMemoryContext.abortRequested = false;
    // 事件只带图片元数据；像素随 prompt 进 pi 转录
    const attachments = (options.images ?? []).map((image) => ({
      kind: 'image' as const,
      mimeType: image.mimeType,
      bytes: base64Bytes(image.data),
      ...(image.name ? { name: image.name } : {}),
    }));
    events.push({
      type: 'user_message',
      sessionId: this.id,
      turnId,
      timestamp: Date.now(),
      text,
      ...(options.requireApproval && { requireApproval: true as const }),
      ...(options.memoryRequest && { memoryRequest: options.memoryRequest }),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(options.references?.length ? { references: referenceMetadata(options.references) } : {}),
    });
    events.push({
      type: 'message_start',
      sessionId: this.id,
      turnId,
      messageId,
      timestamp: Date.now(),
    });

    const onAbort = () => {
      void this.abort().catch((error: unknown) => {
        console.error('Failed to abort Tachikoma chat turn.', safeErrorMessage(error));
      });
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
    }

    const run = this.runTurn(text, turnId, messageId, events, observedAt, options);
    this.activeRun = run;
    try {
      for await (const event of events) {
        yield event;
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      if (this.activeTurnId === turnId) {
        await this.abort();
      }
      await run;
      if (this.activeRun === run) {
        this.activeRun = null;
      }
    }
  }

  async abort(): Promise<boolean> {
    if (!this.activeTurnId) {
      return false;
    }
    this.promptMemoryContext.abortRequested = true;
    // 先发中止信号再解审批：钩子解锁时 pi 循环已见 abort，不会再跑下一步模型调用。
    // 不能先 await——abort 可能等待被审批挂起的工具收尾，互相等死。
    const aborting = this.agentSession.abort();
    this.userInput?.end();
    this.resolveAllApprovals(false, 'aborted');
    await aborting;
    return true;
  }

  /**
   * 应答一个在途的工具审批；返回是否命中待决项。
   * scope 'session'（仅在 approved 时有意义）：该工具本会话内此后自动放行、不再发审批事件。
   */
  respondToApproval(
    callId: string,
    approved: boolean,
    scope: 'call' | 'session' = 'call'
  ): boolean {
    const pending = this.pendingApprovals.get(callId);
    if (!pending) {
      return false;
    }
    const effectiveScope = approved ? scope : 'call';
    if (effectiveScope === 'session') {
      this.sessionApprovedTools.add(pending.tool);
    }
    pending.finish(approved, 'reply', effectiveScope);
    return true;
  }

  respondToUserInput(turnId: string, callId: string, answer: string): boolean {
    return this.activeTurnId === turnId && (this.userInput?.respond(callId, answer) ?? false);
  }

  async setModel(modelRef: ChatModelRef): Promise<ChatModelRef> {
    this.assertOpen();
    const model = this.modelRuntime.getModel(modelRef.provider, modelRef.model);
    if (!model) {
      throw new Error(`Unknown model: ${modelRef.provider}/${modelRef.model}`);
    }
    try {
      await this.agentSession.setModel(model);
      this.context.apply();
      return this.model;
    } catch (error) {
      throw credentialSafeError(error);
    }
  }

  setThinkingLevel(level: ChatThinkingLevel): ChatThinkingLevel {
    this.assertOpen();
    this.agentSession.setThinkingLevel(level);
    return this.agentSession.thinkingLevel;
  }

  /** 重命名会话：pi session_info 追加式条目（与自动命名同一持久化通道）；返回规范化标题 */
  rename(title: string): string {
    this.assertOpen();
    const normalized = deriveTitle(title);
    if (!normalized) {
      throw new Error('Session title must not be empty.');
    }
    this.agentSession.setSessionName(normalized);
    this.titles.cancelAutoTitle();
    return normalized;
  }

  prepareTitle(draftTitle: string | undefined, opening: string) {
    this.assertOpen();
    return this.titles.prepare(draftTitle, opening);
  }

  generateTitle(locale: 'zh-CN' | 'en', revision?: string) {
    this.assertOpen();
    return this.titles.generate(locale, revision);
  }

  get title(): string | undefined {
    return this.agentSession.sessionName;
  }

  getContext() {
    return this.context.snapshot();
  }

  setContextWindow(tokens: number | null, model: ChatModelRef) {
    this.assertOpen();
    return this.context.setBudget(
      tokens,
      model,
      this.activeTurnId !== null || this.manualCompaction
    );
  }

  async compact(instructions?: string): Promise<ChatCompactionResult> {
    this.assertOpen();
    try {
      this.manualCompaction = true;
      const result = await this.agentSession.compact(instructions);
      return {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: result.tokensBefore,
        ...(result.estimatedTokensAfter !== undefined
          ? { estimatedTokensAfter: result.estimatedTokensAfter }
          : {}),
        ...(result.usage ? { usage: cloneUsage(result.usage) } : {}),
      };
    } catch (error) {
      throw credentialSafeError(error);
    } finally {
      this.manualCompaction = false;
      this.context.apply();
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.titles.close();
    const activeRun = this.activeRun;
    if (this.activeTurnId) {
      await this.abort();
    }
    if (activeRun) {
      await activeRun;
    }
    if (this.memory.enabled && this.memory.kit && this.memoryStarted) {
      try {
        await this.memory.kit.sessionEnd({ scope: this.memory.scope });
      } catch (error) {
        this.setMemoryState('degraded', safeErrorMessage(error));
      }
    }
    this.agentSession.dispose();
    this.closed = true;
    this.onClose(this.id);
  }

  private async runTurn(
    text: string,
    turnId: string,
    messageId: string,
    events: EventQueue<ChatEvent>,
    observedAt: string,
    options: ChatSendOptions
  ): Promise<void> {
    const { images } = options;
    const userInput = options.allowUserInput && !options.readOnly ? this.userInput : undefined;
    const originalTools = this.agentSession.getActiveToolNames();
    let finalMessage: AssistantMessage | undefined;
    let terminalSent = false;

    let writebackReported = false;
    const emit = (event: ChatEvent): void => {
      if (event.type === 'memory_status' && event.phase === 'writeback') writebackReported = true;
      if (event.type === 'message_complete' && options.memoryRequest && !writebackReported) {
        events.push({
          type: 'memory_status', sessionId: this.id, turnId, timestamp: Date.now(),
          phase: 'writeback', status: 'empty', writeback: { request: options.memoryRequest, satisfied: false },
        });
      }
      events.push(event);
    };
    this.approvalBridge.request = (request) => this.requestApproval(request, turnId, emit, options.requireApproval === true);
    const toolInputs = new Map<number, { characters: number; nextReport: number }>();
    const unsubscribe = this.agentSession.subscribe((event) => {
      finalMessage = this.handlePiEvent(event, turnId, messageId, emit, finalMessage, toolInputs);
    });
    const { agent } = this.agentSession;
    const stream = this.model.provider === 'antigravity-cli' ? agent.streamFunction : undefined;
    if (stream) {
      // Capture the owning turn. A late callback must not attach to a later send.
      agent.streamFunction = withAgyProgress(stream, ({ phase, part, parts, characters }) => {
        if (terminalSent || this.activeTurnId !== turnId || this.promptMemoryContext.abortRequested) return;
        emit({
          type: 'model_progress', sessionId: this.id, turnId, timestamp: Date.now(),
          phase, part, parts, ...(characters !== undefined && { characters }),
        });
      });
    }

    try {
      this.throwIfTurnAborted();
      if (!this.agentSession.sessionName) {
        const title = deriveTitle(text);
        if (title) {
          this.agentSession.setSessionName(title);
        }
      }

      await this.prepareMemory(text, turnId, observedAt, emit);
      this.throwIfTurnAborted();
      if (options.readOnly) {
        const readers = this.workspaceGrant
          ? originalTools.filter((name) => WORKSPACE_TOOLS.includes(name))
          : [];
        this.agentSession.setActiveToolsByName(readers);
      } else if (userInput) {
        userInput.begin(this.id, turnId, emit);
        this.agentSession.setActiveToolsByName([...originalTools, USER_INPUT_TOOL]);
      }
      if (options.references?.length) this.promptMemoryContext.references = { turnId, files: options.references };
      await this.agentSession.prompt(text, {
        expandPromptTemplates: false,
        source: 'extension',
        ...(images && images.length > 0
          ? {
              images: images.map((image) => ({
                type: 'image' as const,
                data: image.data,
                mimeType: image.mimeType,
              })),
            }
          : {}),
      });
      await this.agentSession.waitForIdle();

      if (!finalMessage) {
        throw new Error('pi AgentSession ended without a terminal assistant message.');
      }
      // 用户请求过中止时，非成功终结一律归为 interrupted——abort 命中工具执行窗口时
      // pi 会以 stopReason 'error'（AbortError 文本）结束，而不是 'aborted'。
      const rawStatus = terminalStatus(finalMessage);
      const status =
        this.promptMemoryContext.abortRequested && rawStatus !== 'success'
          ? 'interrupted'
          : rawStatus;
      const content = textContent(finalMessage);
      if (status === 'success' && !options.skipMemoryWriteback) {
        await this.finishMemory(
          text,
          content,
          turnId,
          observedAt,
          new Date(finalMessage.timestamp).toISOString(),
          options.memoryRequest,
          options.workspaceFeedbackExcerpt,
          emit
        );
      }

      const complete: ChatMessageCompleteEvent = {
        type: 'message_complete',
        sessionId: this.id,
        turnId,
        messageId,
        timestamp: Date.now(),
        status,
        content,
        model: toModelRef(finalMessage),
        stopReason: finalMessage.stopReason,
        usage: cloneUsage(finalMessage.usage),
        ...(finalMessage.errorMessage
          ? { error: safeErrorMessage(finalMessage.errorMessage) }
          : status === 'failed'
            ? { error: `Chat-only session rejected model stop reason: ${finalMessage.stopReason}.` }
            : {}),
      };
      emit(complete);
      terminalSent = true;
    } catch (error) {
      const interrupted =
        this.promptMemoryContext.abortRequested ||
        (error instanceof Error && error.name === 'AbortError');
      const complete: ChatMessageCompleteEvent = {
        type: 'message_complete',
        sessionId: this.id,
        turnId,
        messageId,
        timestamp: Date.now(),
        status: interrupted ? 'interrupted' : 'failed',
        content: finalMessage ? textContent(finalMessage) : '',
        model: finalMessage ? toModelRef(finalMessage) : this.model,
        stopReason: finalMessage?.stopReason ?? (interrupted ? 'aborted' : 'error'),
        usage: finalMessage ? cloneUsage(finalMessage.usage) : emptyUsage(),
        error: safeErrorMessage(error),
      };
      emit(complete);
      terminalSent = true;
    } finally {
      if (stream) agent.streamFunction = stream;
      userInput?.end();
      if (options.readOnly || userInput) this.agentSession.setActiveToolsByName(originalTools);
      unsubscribe();
      delete this.approvalBridge.request;
      this.resolveAllApprovals(false, 'aborted');
      delete this.promptMemoryContext.references;
      this.promptMemoryContext.value = '';
      this.promptMemoryContext.abortRequested = false;
      this.activeTurnId = null;
      this.context.apply();
      if (!terminalSent) {
        emit({
          type: 'message_complete',
          sessionId: this.id,
          turnId,
          messageId,
          timestamp: Date.now(),
          status: 'failed',
          content: '',
          model: this.model,
          stopReason: 'error',
          usage: emptyUsage(),
          error: 'Chat turn ended without a terminal model event.',
        });
      }
      events.close();
    }
  }

  private handlePiEvent(
    event: AgentSessionEvent,
    turnId: string,
    messageId: string,
    emit: (event: ChatEvent) => void,
    finalMessage: AssistantMessage | undefined,
    toolInputs: Map<number, { characters: number; nextReport: number }>
  ): AssistantMessage | undefined {
    const base = { sessionId: this.id, turnId, timestamp: Date.now() };
    if (event.type === 'message_start' && event.message.role === 'assistant') toolInputs.clear();
    if (event.type === 'message_update' && event.message.role === 'assistant') {
      const update = event.assistantMessageEvent;
      if (update.type === 'text_delta') {
        emit({ ...base, type: 'message_delta', messageId, text: update.delta });
      } else if (update.type === 'thinking_delta') {
        emit({ ...base, type: 'reasoning_delta', messageId, text: update.delta });
      } else if (update.type === 'toolcall_delta' && update.delta) {
        const index = update.contentIndex;
        const count = toolInputs.get(index) ?? { characters: 0, nextReport: 256 };
        count.characters += update.delta.length;
        toolInputs.set(index, count);
        const block = update.partial.content[index];
        if (block?.type === 'toolCall' && block.name && block.id && count.characters >= count.nextReport) {
          // Sample geometrically to keep the WAL small; only counts are public here.
          emit({
            ...base,
            type: 'tool_input_progress',
            callId: block.id,
            tool: block.name,
            characters: count.characters,
          });
          count.nextReport = count.characters * 2;
        }
      }
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      return event.message;
    } else if (event.type === 'tool_execution_start') {
      emit({
        ...base,
        type: 'tool_call',
        callId: event.toolCallId,
        tool: event.toolName,
        input: event.args,
      });
    } else if (event.type === 'tool_execution_update') {
      emit({
        ...base,
        type: 'tool_update',
        callId: event.toolCallId,
        tool: event.toolName,
        output: toolOutputText(event.partialResult),
      });
    } else if (event.type === 'tool_execution_end') {
      emit({
        ...base,
        type: 'tool_result',
        callId: event.toolCallId,
        tool: event.toolName,
        output: toolOutputText(event.result),
        isError: event.isError,
      });
    } else if (event.type === 'auto_retry_start') {
      emit({
        ...base,
        type: 'retry',
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        error: safeErrorMessage(event.errorMessage),
      });
    } else if (event.type === 'compaction_start') {
      emit({ ...base, type: 'compaction', phase: 'start', reason: event.reason });
    } else if (event.type === 'compaction_end') {
      emit({
        ...base,
        type: 'compaction',
        phase: 'complete',
        reason: event.reason,
        aborted: event.aborted,
        willRetry: event.willRetry,
        ...(event.errorMessage ? { error: safeErrorMessage(event.errorMessage) } : {}),
      });
    }
    return finalMessage;
  }

  private async prepareMemory(
    text: string,
    turnId: string,
    observedAt: string,
    emit: (event: ChatEvent) => void
  ): Promise<void> {
    const base = { sessionId: this.id, turnId, timestamp: Date.now() };
    if (!this.memory.enabled) {
      if (!this.memoryStarted) {
        this.memoryStarted = true;
        emit({ ...base, type: 'memory_status', phase: 'session_start', status: 'disabled' });
      }
      return;
    }
    if (!this.memory.kit) {
      emit({
        ...base,
        type: 'memory_status',
        phase: 'session_start',
        status: 'degraded',
        error: this.memory.startupError ?? 'GoodMemory failed to initialize.',
      });
      return;
    }

    if (!this.memoryStarted) {
      try {
        await this.memory.kit.sessionStart({ scope: this.memory.scope });
        this.memoryStarted = true;
        this.setMemoryState('ready');
        emit({ ...base, type: 'memory_status', phase: 'session_start', status: 'ready' });
      } catch (error) {
        const message = safeErrorMessage(error);
        this.setMemoryState('degraded', message);
        emit({
          ...base,
          type: 'memory_status',
          phase: 'session_start',
          status: 'degraded',
          error: message,
        });
        return;
      }
    }

    try {
      const messages: RuntimeKitMessage[] = [{ role: 'user', content: text, id: `${turnId}:user`, observedAt }];
      // A bare follow-up may need the preceding brief to rank this workspace's rules.
      // Read the active branch so reopening, switching sessions and compaction keep their boundaries.
      const kit: GoodMemoryRuntimeKit & { needsWorkspaceFeedbackTopic?(query: string): boolean } = this.memory.kit;
      if (kit.needsWorkspaceFeedbackTopic?.(text)) {
        const branch = this.agentSession.messages ?? [];
        for (let i = branch.length - 1; i >= 0; i--) {
          const message = branch[i];
          if (message?.role !== 'user') continue;
          const raw = typeof message.content === 'string' ? message.content :
            message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
          if (!raw.trim() || kit.needsWorkspaceFeedbackTopic(raw)) continue;
          const content = raw.length <= 1200 ? raw : raw.slice(0, 599) + '\n' + raw.slice(-600);
          const when = new Date(message.timestamp);
          if (!Number.isFinite(when.getTime()) || when.getTime() > Date.parse(observedAt)) continue;
          messages.unshift({ role: 'user', content, observedAt: when.toISOString() });
          break;
        }
      }
      const result = await kit.beforeModelCall({
        scope: this.memory.scope,
        query: text,
        retrievalProfile: 'general_chat',
        messages,
        referenceTime: observedAt,
        ...(this.memory.timezone ? { timezone: this.memory.timezone } : {}),
      });
      const recordRefs = result.context.recordRefs ?? [];
      // fragment/progressive 上下文可能只给 recordRefs，不回填 recall 桶；两者都是真实命中。
      // recall 缺失则保持旧 runtime-kit 的文本判定兼容。
      const context: typeof result.context & { deliveredWorkspaceFeedbackIds?: string[] } = result.context;
      const recalled = projectRecalledMemories(result.recall, recordRefs, context.deliveredWorkspaceFeedbackIds);
      const hasContext =
        (result.recall === undefined || recallHasHits(result.recall) || recordRefs.length > 0) &&
        (!context.deliveredWorkspaceFeedbackIds || recalled.length > 0) &&
        result.context.content.trim().length > 0;
      this.promptMemoryContext.value = hasContext ? result.context.content : '';
      this.promptMemoryContext.hasConfirmedWorkspaceFeedback = hasContext && Boolean(context.deliveredWorkspaceFeedbackIds?.length);
      const status: ChatMemoryStatus = hasContext ? 'recalled' : 'empty';
      this.setMemoryState(status);
      emit({
        ...base,
        type: 'memory_status',
        phase: 'recall',
        status,
        hasContext,
        estimatedTokens: result.context.estimatedTokens,
        ...(hasContext && recalled.length > 0 ? { recalled } : {}),
      });
    } catch (error) {
      const message = safeErrorMessage(error);
      this.promptMemoryContext.value = '';
      this.setMemoryState('degraded', message);
      emit({
        ...base,
        type: 'memory_status',
        phase: 'recall',
        status: 'degraded',
        error: message,
      });
    }
  }

  private async finishMemory(
    userText: string,
    assistantText: string,
    turnId: string,
    observedAt: string,
    assistantObservedAt: string,
    request: ChatSendOptions['memoryRequest'],
    workspaceFeedbackExcerpt: string | undefined,
    emit: (event: ChatEvent) => void
  ): Promise<void> {
    const base = { sessionId: this.id, turnId, type: 'memory_status', phase: 'writeback' } as const;
    if (!this.memory.enabled || !this.memory.kit || !this.memoryStarted) {
      if (request) emit({
        ...base, timestamp: Date.now(),
        status: this.memory.enabled ? 'degraded' : 'disabled', writeback: { request, satisfied: false },
      });
      return;
    }
    try {
      const result = await this.memory.kit.afterModelCall({
        scope: this.memory.scope,
        messages: [{ role: 'user', content: userText, id: `${turnId}:user`, observedAt }],
        assistantText,
        assistantObservedAt,
        referenceTime: observedAt,
        ...(this.memory.timezone ? { timezone: this.memory.timezone } : {}),
        writeback: { mode: 'selective', annotation: 'durable_candidate', policy: 'allow',
          ...(request && { userRequest: request }),
          ...(workspaceFeedbackExcerpt && { workspaceFeedbackExcerpt }),
        },
      });
      const written = result.rememberResult;
      let status: ChatMemoryStatus = written?.accepted ? 'ready' : 'empty';
      if (written?.outcome === 'failed' || written?.warnings?.includes('assisted_extraction_failed'))
        status = written.accepted > 0 ? 'degraded' : 'write-failed';
      this.setMemoryState(status);
      emit({
        ...base, timestamp: Date.now(), status,
        writeback: {
          ...(request && { request }),
          ...(request && 'requestSatisfied' in result && typeof result.requestSatisfied === 'boolean' &&
            { satisfied: result.requestSatisfied }),
          ...(written && { accepted: written.accepted, rejected: written.rejected }),
          ...(written?.outcome && { outcome: written.outcome }),
          ...(written?.warnings?.length && { warnings: written.warnings }),
        },
      });
    } catch (error) {
      const message = safeErrorMessage(error);
      this.setMemoryState('write-failed', message);
      emit({
        ...base,
        timestamp: Date.now(),
        status: 'write-failed',
        ...(request && { writeback: { request } }),
        error: message,
      });
    }
  }

  private requestApproval(
    request: { callId: string; tool: string; input: unknown },
    turnId: string,
    emit: (event: ChatEvent) => void,
    requireApproval: boolean
  ): Promise<boolean> {
    // 会话级放行过的工具直接通过，不再制造审批噪音（tool_call 事件仍然可见）。
    if (!requireApproval && this.sessionApprovedTools.has(request.tool)) {
      return Promise.resolve(true);
    }
    emit({
      type: 'tool_approval_request',
      sessionId: this.id,
      turnId,
      timestamp: Date.now(),
      callId: request.callId,
      tool: request.tool,
      input: request.input,
      timeoutMs: this.approvalTimeoutMs,
    });
    return new Promise((resolveApproval) => {
      // finish 只会在 timer 初始化之后被调用（超时回调或 pendingApprovals 应答）
      const finish = (
        approved: boolean,
        reason: 'reply' | 'timeout' | 'aborted',
        scope?: 'call' | 'session'
      ): void => {
        if (!this.pendingApprovals.delete(request.callId)) {
          return;
        }
        clearTimeout(timer);
        emit({
          type: 'tool_approval_resolved',
          sessionId: this.id,
          turnId,
          timestamp: Date.now(),
          callId: request.callId,
          approved,
          reason,
          ...(scope && scope !== 'call' ? { scope } : {}),
        });
        resolveApproval(approved);
      };
      const timer = setTimeout(() => finish(false, 'timeout'), this.approvalTimeoutMs);
      this.pendingApprovals.set(request.callId, { tool: request.tool, finish });
    });
  }

  private resolveAllApprovals(approved: boolean, reason: 'reply' | 'timeout' | 'aborted'): void {
    for (const pending of [...this.pendingApprovals.values()]) {
      pending.finish(approved, reason);
    }
  }

  private setMemoryState(status: ChatMemoryStatus, error?: string): void {
    this.memoryState = {
      ...this.memoryState,
      status,
      ...(error ? { error } : {}),
    };
    if (!error) {
      delete this.memoryState.error;
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`Session ${this.id} is closed.`);
    }
  }

  private throwIfTurnAborted(): void {
    if (!this.promptMemoryContext.abortRequested) {
      return;
    }
    const error = new Error('Chat turn was aborted.');
    error.name = 'AbortError';
    throw error;
  }
}
