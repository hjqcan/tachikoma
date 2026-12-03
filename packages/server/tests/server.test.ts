/**
 * sidecar 测试 —— 真实 127.0.0.1 HTTP/WS，fake 引擎脚本化事件（零网络外呼、零 pi）。
 *
 * 覆盖：鉴权（token/ticket）、hello、会话 CRUD、send → WS 帧（seq 单调 + WAL 落盘）、
 * fromSeq 重放、并发 conflict、审批应答直达会话、崩溃恢复合成终结帧、未知方法。
 */

import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChatEventWire,
  CompactionResult,
  MemoryRecord,
  MemorySnapshot,
  ModelListing,
  ModelRef,
  RpcResponse,
  SessionEventFrame,
  SessionSummary,
  SkillInfo,
  ThinkingLevel,
  Toolset,
  WorkspaceState,
} from '@hjqcan/tachikoma-protocol';

import type { ServerEnginePort, ServerSessionPort } from '../src/ports';
import { startTachikomaServer } from '../src/server';
import { SessionWal } from '../src/wal';

const TOKEN = 'test-token-0123456789';

function baseEvent(
  sessionId: string,
  turnId: string
): Pick<ChatEventWire, 'sessionId' | 'turnId' | 'timestamp'> {
  return { sessionId, turnId, timestamp: 1 };
}

function turnEvents(sessionId: string, turnId: string, text: string): ChatEventWire[] {
  const base = baseEvent(sessionId, turnId);
  return [
    { ...base, type: 'message_start', messageId: `${turnId}-m` },
    { ...base, type: 'message_delta', messageId: `${turnId}-m`, text },
    {
      ...base,
      type: 'message_complete',
      messageId: `${turnId}-m`,
      status: 'success',
      content: text,
      model: { provider: 'faux', model: 'chat' },
      stopReason: 'stop',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  ];
}

class FakeSession implements ServerSessionPort {
  model: ModelRef = { provider: 'faux', model: 'chat' };
  thinkingLevel: ThinkingLevel = 'off';
  memoryStatus: MemorySnapshot = { enabled: false, status: 'disabled' };
  activeTools: readonly string[] = [];
  workspace: WorkspaceState | null = null;
  skills: readonly SkillInfo[] | null = null;
  approvals: { callId: string; approved: boolean; scope?: 'call' | 'session' }[] = [];
  aborted = 0;
  closed = 0;
  sending = false;
  script: ChatEventWire[][] = [];
  /** 测试用门闩：设置后回合在产出全部事件后保持"生成中"直到 promise 解决 */
  holdTurnOpen: Promise<void> | null = null;
  private turn = 0;

  constructor(readonly id: string) {}

  allowUserInput = false;
  requireApproval = false;
  userAnswer: { turnId: string; callId: string; answer: string } | undefined;
  sentImages: { name?: string; mimeType: string; data: string }[][] = [];

  async *send(
    text: string,
    options?: {
      signal?: AbortSignal;
      turnId?: string;
      allowUserInput?: boolean;
      requireApproval?: boolean;
      images?: { name?: string; mimeType: string; data: string }[];
    }
  ): AsyncGenerator<ChatEventWire> {
    if (this.sending) {
      throw new Error(`会话 ${this.id} 已有生成在进行中`);
    }
    this.allowUserInput = options?.allowUserInput === true;
    this.requireApproval = options?.requireApproval === true;
    if (options?.images) this.sentImages.push(options.images);
    this.sending = true;
    try {
      const events =
        this.script[this.turn] ??
        turnEvents(this.id, options?.turnId ?? `turn-${this.turn + 1}`, `echo:${text}`);
      this.turn += 1;
      for (const event of events) {
        await Bun.sleep(1);
        yield event;
      }
      if (this.holdTurnOpen) {
        await this.holdTurnOpen;
      }
    } finally {
      this.sending = false;
    }
  }

  async abort(): Promise<boolean> {
    this.aborted += 1;
    return true;
  }

  respondToUserInput(turnId: string, callId: string, answer: string): boolean {
    this.userAnswer = { turnId, callId, answer };
    return true;
  }
  respondToApproval(callId: string, approved: boolean, scope?: 'call' | 'session'): boolean {
    this.approvals.push({ callId, approved, ...(scope ? { scope } : {}) });
    return true;
  }

  async setModel(model: ModelRef): Promise<ModelRef> {
    this.model = model;
    return model;
  }

  setThinkingLevel(level: ThinkingLevel): ThinkingLevel {
    this.thinkingLevel = level;
    return level;
  }

  title = '';

  rename(title: string): string {
    this.title = title;
    return title;
  }

  async compact(): Promise<CompactionResult> {
    return { summary: 'compacted', firstKeptEntryId: 'e1', tokensBefore: 10 };
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}

class FakeEngine implements ServerEnginePort {
  readonly sessions = new Map<string, FakeSession>();
  private counter = 0;

  async createSession(init?: {
    workDir?: string;
    toolset?: Toolset;
    skills?: string[];
  }): Promise<FakeSession> {
    this.counter += 1;
    const session = new FakeSession(`session-${this.counter}`);
    if (init?.skills?.length) {
      session.skills = init.skills.map((path, index) => ({
        name: `skill-${index + 1}`,
        description: `from ${path}`,
      }));
    }
    if (init?.workDir) {
      const toolset = init.toolset ?? 'read-only';
      session.workspace = {
        root: init.workDir,
        toolset,
        tools:
          toolset === 'coding'
            ? ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash']
            : ['read', 'grep', 'find', 'ls'],
      };
      session.activeTools = session.workspace.tools;
    }
    this.sessions.set(session.id, session);
    return session;
  }

  async openSession(sessionId: string): Promise<FakeSession | null> {
    return this.sessions.get(sessionId) ?? null;
  }

  async listSessions(): Promise<SessionSummary[]> {
    return [...this.sessions.values()].map((session) => ({
      sessionId: session.id,
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
      model: session.model,
      thinkingLevel: session.thinkingLevel,
      status: 'ready' as const,
    }));
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    return this.sessions.delete(sessionId);
  }

  historyEvents: ChatEventWire[] = [];

  async history(): Promise<ChatEventWire[]> {
    return this.historyEvents;
  }

  memoryRecords: MemoryRecord[] = [
    {
      id: 'm1',
      type: 'feedback',
      content: '用户喜欢等宽字体',
      lifecycle: 'active',
      createdAt: '2026-08-12T00:00:00Z',
    },
  ];
  forgotten: string[] = [];

  async memoryList(): Promise<MemoryRecord[]> {
    return this.memoryRecords;
  }

  async memorySearch(query: string): Promise<MemoryRecord[]> {
    return this.memoryRecords
      .filter((record) => record.content.includes(query))
      .map((record) => ({ ...record, score: 0.9 }));
  }

  async memoryForget(memoryId: string): Promise<boolean> {
    this.forgotten.push(memoryId);
    return this.memoryRecords.some((record) => record.id === memoryId);
  }

  async memoryClear(): Promise<number> {
    const count = this.memoryRecords.length;
    this.memoryRecords = [];
    return count;
  }

  async listModels(): Promise<ModelListing[]> {
    return [
      { provider: 'faux', model: 'chat', reasoning: true, contextWindow: 200_000, maxTokens: 8192 },
    ];
  }
}

interface Harness {
  engine: FakeEngine;
  port: number;
  dataDir: string;
  rpc(method: string, params?: unknown, token?: string): Promise<RpcResponse>;
  ws(
    sessionId: string,
    fromSeq: number
  ): Promise<{ frames: SessionEventFrame[]; close(): void; waitFor(count: number): Promise<void> }>;
  stop(): Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const engine = new FakeEngine();
  const dataDir = await mkdtemp(join(tmpdir(), 'tachikoma-server-'));
  const server = await startTachikomaServer({
    engine,
    token: TOKEN,
    dataDir,
    engineVersion: '0.2.0-test',
    sessionDefaults: {
      workDir: '/workspaces/demo',
      toolset: 'read-only',
      skills: ['/skills/default'],
    },
  });

  async function rpc(method: string, params: unknown = {}, token = TOKEN): Promise<RpcResponse> {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
    });
    return (await response.json()) as RpcResponse;
  }

  async function ws(sessionId: string, fromSeq: number) {
    const ticketResponse = await fetch(`http://127.0.0.1:${server.port}/v1/auth/ws-ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const { ticket } = (await ticketResponse.json()) as { ticket: string };
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?ticket=${ticket}`);
    const frames: SessionEventFrame[] = [];
    const waiters: { count: number; resolve(): void }[] = [];
    socket.addEventListener('message', (event) => {
      frames.push(JSON.parse(String(event.data)) as SessionEventFrame);
      for (const waiter of [...waiters]) {
        if (frames.length >= waiter.count) {
          waiter.resolve();
          waiters.splice(waiters.indexOf(waiter), 1);
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error('ws failed')));
    });
    socket.send(JSON.stringify({ sessionId, fromSeq }));
    return {
      frames,
      close: () => socket.close(),
      waitFor: (count: number) =>
        frames.length >= count
          ? Promise.resolve()
          : new Promise<void>((resolve, reject) => {
              const timer = setTimeout(
                () =>
                  reject(new Error(`timed out waiting for ${count} frames (got ${frames.length})`)),
                5_000
              );
              waiters.push({
                count,
                resolve: () => {
                  clearTimeout(timer);
                  resolve();
                },
              });
            }),
    };
  }

  return {
    engine,
    port: server.port,
    dataDir,
    rpc,
    ws,
    stop: async () => {
      await server.stop();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

describe('sidecar', () => {
  it('healthz 无鉴权可达；RPC 错误 token 401；未知方法 unsupported', async () => {
    const harness = await startHarness();
    try {
      const health = await fetch(`http://127.0.0.1:${harness.port}/healthz`);
      expect(health.status).toBe(200);

      const bad = await fetch(`http://127.0.0.1:${harness.port}/v1/rpc`, {
        method: 'POST',
        headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
        body: JSON.stringify({ id: '1', method: 'engine.hello', params: {} }),
      });
      expect(bad.status).toBe(401);

      const unknown = await harness.rpc('engine.doesNotExist');
      expect(unknown).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    } finally {
      await harness.stop();
    }
  });

  it('hello 报协议版本、能力与工具姿态；不含凭证', async () => {
    const harness = await startHarness();
    try {
      const hello = await harness.rpc('engine.hello', { protocolVersion: 2, client: 'test/0' });
      expect(hello.ok).toBeTrue();
      if (hello.ok) {
        expect(hello.result).toMatchObject({
          protocolVersion: 2,
          engineVersion: '0.2.0-test',
          session: {
            workDir: '/workspaces/demo',
            toolset: 'read-only',
            skills: ['/skills/default'],
          },
        });
        expect(JSON.stringify(hello.result)).not.toContain('sk-');
      }
    } finally {
      await harness.stop();
    }
  });

  it('send 返回 turnId；WS 收到 seq 单调帧且与 WAL 文件一致；fromSeq 重放', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;

      const live = await harness.ws(sessionId, 0);
      const sent = await harness.rpc('session.send', { sessionId, text: '你好' });
      expect(sent).toMatchObject({ ok: true, result: { turnId: 'turn-1' } });

      await live.waitFor(3);
      expect(live.frames.map((frame) => frame.seq)).toEqual([1, 2, 3]);
      expect(live.frames.at(-1)?.event).toMatchObject({
        type: 'message_complete',
        content: 'echo:你好',
      });
      live.close();

      const walContent = await readFile(
        join(harness.dataDir, 'events', `${sessionId}.jsonl`),
        'utf8'
      );
      const walSeqs = walContent
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as SessionEventFrame).seq);
      expect(walSeqs).toEqual([1, 2, 3]);

      const replay = await harness.ws(sessionId, 1);
      await replay.waitFor(2);
      expect(replay.frames.map((frame) => frame.seq)).toEqual([2, 3]);
      replay.close();
    } finally {
      await harness.stop();
    }
  });

  it('按会话和发送编号核对受理记录，同一编号只启动一次回合', async () => {
    const harness = await startHarness();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const created = await harness.rpc('session.create');
      const other = await harness.rpc('session.create');
      if (!created.ok || !other.ok) throw new Error('create failed');
      const { sessionId } = created.result as SessionSummary;
      const turnId = crypto.randomUUID();
      const params = { sessionId, text: '相同正文', turnId };
      const state = () => harness.rpc('session.recoveryState', { sessionId, turnId });
      expect(await state()).toMatchObject({
        ok: true,
        result: { idleAtSeq: 0, acceptedTurnId: null },
      });
      const session = harness.engine.sessions.get(sessionId)!;
      session.holdTurnOpen = held;
      expect(await harness.rpc('session.send', params)).toMatchObject({
        ok: true,
        result: { turnId },
      });
      expect(await state()).toMatchObject({ result: { idleAtSeq: null, acceptedTurnId: turnId } });
      expect(await harness.rpc('session.send', params)).toMatchObject({
        ok: true,
        result: { turnId },
      });
      const stream = await harness.ws(sessionId, 0);
      await stream.waitFor(3);
      release();
      expect(await harness.rpc('session.send', params)).toMatchObject({
        ok: true,
        result: { turnId },
      });
      expect(await state()).toMatchObject({ result: { idleAtSeq: 3, acceptedTurnId: turnId } });
      const newId = crypto.randomUUID();
      expect(await harness.rpc('session.send', { ...params, turnId: newId })).toMatchObject({
        ok: true,
      });
      await stream.waitFor(6);
      expect(
        stream.frames.filter((f) => f.event.type === 'message_start').map((f) => f.event.turnId)
      ).toEqual([turnId, newId]);
      const reloaded = await SessionWal.load(harness.dataDir, sessionId);
      expect(reloaded.hasStartedTurn(turnId)).toBe(true);
      expect(reloaded.hasStartedTurn(newId)).toBe(true);
      expect(
        await harness.rpc('session.recoveryState', {
          sessionId: (other.result as SessionSummary).sessionId,
          turnId,
        })
      ).toMatchObject({ result: { idleAtSeq: 0, acceptedTurnId: null } });
      stream.close();
    } finally {
      release();
      await harness.stop();
    }
  });

  it('未送达的编号可在原会话撤回，迟到的请求不会执行，新编号仍可使用', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      const other = await harness.rpc('session.create');
      if (!created.ok || !other.ok) throw new Error('create failed');
      const { sessionId } = created.result as SessionSummary;
      const turnId = crypto.randomUUID();
      const ref = { sessionId, turnId };
      await harness.rpc('session.recoveryState', ref);
      const markerDir = join(harness.dataDir, 'events', sessionId + '.jsonl.discarded');
      await writeFile(markerDir, 'temporarily unavailable');
      expect(await harness.rpc('session.resolveSend', ref)).toMatchObject({
        ok: false,
        error: { code: 'internal' },
      });
      await rm(markerDir);
      for (let i = 0; i < 2; i++) {
        expect(await harness.rpc('session.resolveSend', ref)).toMatchObject({
          ok: true,
          result: { turnId, status: 'discarded', idleAtSeq: 0 },
        });
      }
      const send = { ...ref, text: '同一段文字' };
      expect(await harness.rpc('session.send', send)).toMatchObject({
        ok: false,
        error: { code: 'conflict' },
      });
      expect(await harness.rpc('session.recoveryState', ref)).toMatchObject({
        result: { acceptedTurnId: null, idleAtSeq: 0 },
      });
      const fresh = crypto.randomUUID();
      expect(await harness.rpc('session.send', { ...send, turnId: fresh })).toMatchObject({
        result: { turnId: fresh },
      });
      expect(
        await harness.rpc('session.send', {
          ...send,
          sessionId: (other.result as SessionSummary).sessionId,
        })
      ).toMatchObject({ result: { turnId } });
      const reopened = await SessionWal.load(harness.dataDir, sessionId);
      expect(await reopened.isSendDiscarded(turnId)).toBe(true);
      expect(reopened.hasStartedTurn(turnId)).toBe(false);
      expect(reopened.hasStartedTurn(fresh)).toBe(true);
      await reopened.clearFrames();
      expect(await reopened.isSendDiscarded(turnId)).toBe(true);
      await harness.rpc('session.delete', { sessionId });
      expect(await reopened.isSendDiscarded(turnId)).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it('首帧落盘失败时没有受理回执或可重放的未存帧', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const { sessionId } = created.result as SessionSummary;
      const turnId = crypto.randomUUID();
      await mkdir(join(harness.dataDir, 'events', sessionId + '.jsonl'), { recursive: true });
      expect(await harness.rpc('session.send', { sessionId, turnId, text: 'held' })).toMatchObject({
        ok: false,
      });
      expect(await harness.rpc('session.recoveryState', { sessionId, turnId })).toMatchObject({
        ok: true,
        result: { idleAtSeq: 0, acceptedTurnId: null },
      });
      expect(await harness.rpc('session.resolveSend', { sessionId, turnId })).toMatchObject({
        result: { turnId, status: 'pending', idleAtSeq: null },
      });
    } finally {
      await harness.stop();
    }
  });

  it('恢复游标只在会话空闲时返回，覆盖首次写帧前、发送收尾和手动压缩', async () => {
    const harness = await startHarness();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finishCompaction!: () => void;
    const compaction = new Promise<void>((resolve) => {
      finishCompaction = resolve;
    });
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const { sessionId } = created.result as SessionSummary;
      const ref = { sessionId };
      const state = () => harness.rpc('session.recoveryState', ref);
      const session = harness.engine.sessions.get(sessionId)!;
      expect(await state()).toMatchObject({ ok: true, result: { idleAtSeq: 0 } });
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const send = session.send.bind(session);
      let emit!: () => void;
      const beforeFirst = new Promise<void>((resolve) => {
        emit = resolve;
      });
      session.send = async function* (text, options) {
        enter();
        await beforeFirst;
        yield* send(text, options);
      };
      session.holdTurnOpen = hold;
      const turnId = crypto.randomUUID();
      const sending = harness.rpc('session.send', { ...ref, turnId, text: 'hello' });
      await entered;
      try {
        expect(await state()).toMatchObject({ result: { idleAtSeq: null } });
        expect(await harness.rpc('session.recoveryState', { ...ref, turnId })).toMatchObject({
          result: { idleAtSeq: null, acceptedTurnId: null },
        });
        expect(await harness.rpc('session.resolveSend', { ...ref, turnId })).toMatchObject({
          result: { turnId, status: 'pending', idleAtSeq: null },
        });
        expect(await harness.rpc('session.compact', ref)).toMatchObject({
          error: { code: 'conflict' },
        });
      } finally {
        emit();
      }
      expect(await sending).toMatchObject({ ok: true, result: { turnId } });
      expect(await harness.rpc('session.resolveSend', { ...ref, turnId })).toMatchObject({
        result: { turnId, status: 'accepted', idleAtSeq: null },
      });
      const stream = await harness.ws(sessionId, 0);
      await stream.waitFor(3);
      stream.close();
      expect(await state()).toMatchObject({ result: { idleAtSeq: null } });
      release();
      expect(await state()).toMatchObject({ result: { idleAtSeq: 3 } });

      const compact = session.compact.bind(session);
      let started!: () => void;
      const compacting = new Promise<void>((resolve) => {
        started = resolve;
      });
      session.compact = async () => {
        started();
        await compaction;
        return compact();
      };
      const request = harness.rpc('session.compact', ref);
      await compacting;
      expect(await state()).toMatchObject({ result: { idleAtSeq: null } });
      expect(await harness.rpc('session.send', { ...ref, text: 'later' })).toMatchObject({
        error: { code: 'conflict' },
      });
      finishCompaction();
      expect(await request).toMatchObject({ ok: true });
      expect(await state()).toMatchObject({ result: { idleAtSeq: 3 } });
      session.compact = async () => {
        throw new Error('Nothing to compact');
      };
      expect(await harness.rpc('session.compact', ref)).toMatchObject({ ok: false });
      expect(await state()).toMatchObject({ result: { idleAtSeq: 3 } });
      session.send = async function* () {
        yield await Promise.reject(new Error('Invalid upstream model reply'));
      };
      expect(await harness.rpc('session.send', { ...ref, text: 'try' })).toMatchObject({
        error: { code: 'internal' },
      });
      expect(await state()).toMatchObject({ result: { idleAtSeq: 3 } });
      expect(await harness.rpc('session.recoveryState', { sessionId: 'missing' })).toMatchObject({
        error: { code: 'not_found' },
      });
    } finally {
      release();
      finishCompaction();
      await harness.stop();
    }
  });

  it('恢复位置取自可重放的最后一帧，兼容旧账本中未识别的尾部事件', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const { sessionId } = created.result as SessionSummary;
      const turnId = 'old';
      const events = [
        { ...baseEvent(sessionId, turnId), type: 'user_message', text: 'old' },
        ...turnEvents(sessionId, turnId, 'done'),
        { ...baseEvent(sessionId, turnId), type: 'future_event' },
      ];
      const frames = events.map((event, i) =>
        JSON.stringify({ v: 1, sessionId, seq: i + 1, event })
      );
      await mkdir(join(harness.dataDir, 'events'), { recursive: true });
      await writeFile(
        join(harness.dataDir, 'events', sessionId + '.jsonl'),
        frames.join('\n') + '\n'
      );
      expect(await harness.rpc('session.recoveryState', { sessionId })).toMatchObject({
        ok: true,
        result: { idleAtSeq: 4 },
      });
      const stream = await harness.ws(sessionId, 0);
      await stream.waitFor(4);
      expect(stream.frames.map((frame) => frame.seq)).toEqual([1, 2, 3, 4]);
      stream.close();
    } finally {
      await harness.stop();
    }
  });

  it('同会话并发 send 得 conflict', async () => {
    const harness = await startHarness();
    let releaseTurn: (() => void) | undefined;
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;
      const session = harness.engine.sessions.get(sessionId);
      if (!session) throw new Error('missing fake session');
      session.script = [
        turnEvents(sessionId, 'turn-1', 'slow').slice(0, 2),
        turnEvents(sessionId, 'turn-2', 'second'),
      ];
      // 确定性并发窗口：第一回合产完事件后由门闩保持"生成中"，
      // 不依赖毫秒级时序（全量并跑时曾抖动）。
      session.holdTurnOpen = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });

      const first = await harness.rpc('session.send', { sessionId, text: 'a' });
      expect(first.ok).toBeTrue();
      const second = await harness.rpc('session.send', { sessionId, text: 'b' });
      expect(second).toMatchObject({ ok: false, error: { code: 'conflict' } });
    } finally {
      releaseTurn?.();
      await harness.stop();
    }
  });

  it('session.create 携带 workDir/toolset 时，摘要带回 live workspace；零工具会话不带', async () => {
    const harness = await startHarness();
    try {
      const granted = await harness.rpc('session.create', {
        workDir: '/workspaces/demo',
        toolset: 'coding',
      });
      expect(granted.ok).toBeTrue();
      if (granted.ok) {
        expect(granted.result).toMatchObject({
          workspace: { root: '/workspaces/demo', toolset: 'coding' },
        });
        expect((granted.result as SessionSummary).workspace?.tools).toContain('bash');
      }

      const bare = await harness.rpc('session.create');
      expect(bare.ok).toBeTrue();
      if (bare.ok) {
        expect((bare.result as SessionSummary).workspace).toBeUndefined();
      }

      const invalid = await harness.rpc('session.create', { toolset: 'sudo' });
      expect(invalid).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    } finally {
      await harness.stop();
    }
  });

  it('session.create 携带 skills 时摘要带回已加载 skills；裸建不带该字段', async () => {
    const harness = await startHarness();
    try {
      const granted = await harness.rpc('session.create', {
        workDir: '/workspaces/demo',
        skills: ['/skills/demo'],
      });
      expect(granted.ok).toBeTrue();
      if (granted.ok) {
        expect((granted.result as SessionSummary).skills).toEqual([
          { name: 'skill-1', description: 'from /skills/demo' },
        ]);
      }

      const bare = await harness.rpc('session.create');
      expect(bare.ok).toBeTrue();
      if (bare.ok) {
        expect((bare.result as SessionSummary).skills).toBeUndefined();
      }
    } finally {
      await harness.stop();
    }
  });

  it('grants one interactive send and routes a scoped answer only to a live session', async () => {
    const h = await startHarness();
    try {
      const created = await h.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const { sessionId } = created.result as SessionSummary;
      const sent = await h.rpc('session.send', { sessionId, text: 'write', allowUserInput: true, requireApproval: true });
      if (!sent.ok) throw new Error('send failed');
      const session = h.engine.sessions.get(sessionId);
      expect(session?.allowUserInput).toBeTrue();
      expect(session?.requireApproval).toBeTrue();
      const params = {
        sessionId,
        turnId: (sent.result as { turnId: string }).turnId,
        callId: 'c',
        answer: 'free text',
      };
      expect(
        await h.rpc('session.respondToUserInput', { ...params, sessionId: 'old' })
      ).toMatchObject({ ok: true, result: { matched: false } });
      expect(await h.rpc('session.respondToUserInput', { ...params, answer: '  ' })).toMatchObject({
        ok: false,
      });
      expect(await h.rpc('session.respondToUserInput', params)).toMatchObject({
        ok: true,
        result: { matched: true },
      });
      expect(session?.userAnswer).toEqual({
        turnId: params.turnId,
        callId: 'c',
        answer: 'free text',
      });
    } finally {
      await h.stop();
    }
  });

  it('respondToApproval 直达会话', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;
      const response = await harness.rpc('session.respondToApproval', {
        sessionId,
        callId: 'call-9',
        approved: true,
      });
      expect(response).toMatchObject({ ok: true, result: { matched: true } });
      expect(harness.engine.sessions.get(sessionId)?.approvals).toEqual([
        { callId: 'call-9', approved: true },
      ]);

      const sessionScoped = await harness.rpc('session.respondToApproval', {
        sessionId,
        callId: 'call-10',
        approved: true,
        scope: 'session',
      });
      expect(sessionScoped).toMatchObject({ ok: true, result: { matched: true } });
      expect(harness.engine.sessions.get(sessionId)?.approvals.at(-1)).toEqual({
        callId: 'call-10',
        approved: true,
        scope: 'session',
      });
    } finally {
      await harness.stop();
    }
  });

  it('session.send 的 images 透传到会话（capability image-input）', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;
      const sent = await harness.rpc('session.send', {
        sessionId,
        text: '看图',
        images: [{ name: 'lens.png', mimeType: 'image/png', data: 'aGVsbG8=' }],
      });
      expect(sent.ok).toBeTrue();
      expect(harness.engine.sessions.get(sessionId)?.sentImages).toEqual([
        [{ name: 'lens.png', mimeType: 'image/png', data: 'aGVsbG8=' }],
      ]);
    } finally {
      await harness.stop();
    }
  });

  it('memory.* 管理面透传引擎：list/search/forget/clear', async () => {
    const harness = await startHarness();
    try {
      const listed = await harness.rpc('memory.list');
      expect(listed).toMatchObject({
        ok: true,
        result: { records: [{ id: 'm1', type: 'feedback', lifecycle: 'active' }] },
      });

      const found = await harness.rpc('memory.search', { query: '等宽' });
      if (!found.ok) throw new Error('search failed');
      expect((found.result as { records: MemoryRecord[] }).records[0]).toMatchObject({
        id: 'm1',
        score: 0.9,
      });

      const forgotten = await harness.rpc('memory.forget', { memoryId: 'm1' });
      expect(forgotten).toMatchObject({ ok: true, result: { forgotten: true } });
      expect(harness.engine.forgotten).toEqual(['m1']);

      const cleared = await harness.rpc('memory.clear');
      expect(cleared).toMatchObject({ ok: true, result: { deleted: 1 } });
      const after = await harness.rpc('memory.list');
      expect(after).toMatchObject({ ok: true, result: { records: [] } });
    } finally {
      await harness.stop();
    }
  });

  it('session.rename 透传到会话并回传规范化标题', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;
      const renamed = await harness.rpc('session.rename', { sessionId, title: '新标题' });
      expect(renamed).toMatchObject({ ok: true, result: { title: '新标题' } });
      expect(harness.engine.sessions.get(sessionId)?.title).toBe('新标题');

      const empty = await harness.rpc('session.rename', { sessionId, title: '' });
      expect(empty.ok).toBeFalse();
    } finally {
      await harness.stop();
    }
  });

  it('缺"人"侧的账本从转录回填重建：残缺旧帧被替换为完整文本回合', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;

      // 铺一个只有助手侧的残缺账本（user_message 出现前的旧版本写的）
      const stale = {
        v: 1,
        sessionId,
        seq: 1,
        event: {
          type: 'message_start',
          sessionId,
          turnId: 'stale-t1',
          timestamp: 1,
          messageId: 'stale-m1',
        },
      };
      await mkdir(join(harness.dataDir, 'events'), { recursive: true });
      await writeFile(
        join(harness.dataDir, 'events', `${sessionId}.jsonl`),
        `${JSON.stringify(stale)}\n`
      );
      const historyTurn = turnEvents(sessionId, 'history-1', '回填的历史');
      harness.engine.historyEvents = [
        {
          sessionId,
          turnId: 'history-1',
          timestamp: 2,
          type: 'user_message',
          text: '当年的提问',
        },
        ...historyTurn,
      ];

      const replay = await harness.ws(sessionId, 0);
      await replay.waitFor(4);
      expect(replay.frames[0]?.event).toMatchObject({
        type: 'user_message',
        text: '当年的提问',
      });
      expect(replay.frames.some((frame) => frame.event.turnId === 'stale-t1')).toBeFalse();
      expect(replay.frames.at(-1)?.event).toMatchObject({
        type: 'message_complete',
        content: '回填的历史',
      });
      replay.close();
    } finally {
      await harness.stop();
    }
  });

  it('旧布局 WAL（sessions/<id>.events.jsonl）在订阅时自动迁移到 events/ 并可重放', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;

      // 手工铺一个旧布局账本（模拟迁移前版本写下的历史）
      const legacyFrame = {
        v: 1,
        sessionId,
        seq: 1,
        event: {
          type: 'user_message',
          sessionId,
          turnId: 'legacy-t1',
          timestamp: 1,
          text: '迁移前的历史',
        },
      };
      await mkdir(join(harness.dataDir, 'sessions'), { recursive: true });
      await writeFile(
        join(harness.dataDir, 'sessions', `${sessionId}.events.jsonl`),
        `${JSON.stringify(legacyFrame)}\n`
      );

      const replay = await harness.ws(sessionId, 0);
      await replay.waitFor(1);
      expect(replay.frames[0]?.event).toMatchObject({
        type: 'user_message',
        text: '迁移前的历史',
      });
      replay.close();
      expect(existsSync(join(harness.dataDir, 'events', `${sessionId}.jsonl`))).toBeTrue();
      expect(
        existsSync(join(harness.dataDir, 'sessions', `${sessionId}.events.jsonl`))
      ).toBeFalse();
    } finally {
      await harness.stop();
    }
  });

  it('session.delete 连带销毁 WAL 文件并断开订阅者；重开报 not_found', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;

      const live = await harness.ws(sessionId, 0);
      await harness.rpc('session.send', { sessionId, text: '留点事件' });
      await live.waitFor(3);
      const walPath = join(harness.dataDir, 'events', `${sessionId}.jsonl`);
      expect(existsSync(walPath)).toBeTrue();

      const deleted = await harness.rpc('session.delete', { sessionId });
      expect(deleted).toMatchObject({ ok: true, result: { deleted: true } });
      expect(existsSync(walPath)).toBeFalse();

      const reopened = await harness.rpc('session.open', { sessionId });
      expect(reopened).toMatchObject({ ok: false, error: { code: 'not_found' } });
      live.close();
    } finally {
      await harness.stop();
    }
  });

  it('WS 无 ticket 拒绝；ticket 只能用一次', async () => {
    const harness = await startHarness();
    try {
      const direct = await fetch(`http://127.0.0.1:${harness.port}/ws?ticket=nope`);
      expect(direct.status).toBe(401);

      const ticketResponse = await fetch(`http://127.0.0.1:${harness.port}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const { ticket } = (await ticketResponse.json()) as { ticket: string };
      const reuse = await fetch(`http://127.0.0.1:${harness.port}/ws?ticket=${ticket}`);
      // 非升级请求消费掉 ticket 后，第二次使用必须失败。
      void reuse;
      const second = await fetch(`http://127.0.0.1:${harness.port}/ws?ticket=${ticket}`);
      expect(second.status).toBe(401);
    } finally {
      await harness.stop();
    }
  });

  it('崩溃恢复：WAL 里未终结的回合在下次加载时补合成 failed 终结帧', async () => {
    const harness = await startHarness();
    try {
      const created = await harness.rpc('session.create');
      if (!created.ok) throw new Error('create failed');
      const sessionId = (created.result as SessionSummary).sessionId;
      const session = harness.engine.sessions.get(sessionId);
      if (!session) throw new Error('missing fake session');
      // 脚本一个只有 start+delta、没有 complete 的"死亡回合"
      session.script = [turnEvents(sessionId, 'turn-1', 'dead').slice(0, 2)];
      await harness.rpc('session.send', { sessionId, text: 'x' });
      await Bun.sleep(30);

      // 模拟重启：新 server 挂同一 dataDir
      const revived = await startTachikomaServer({
        engine: harness.engine,
        token: TOKEN,
        dataDir: harness.dataDir,
        engineVersion: '0.2.0-test',
      });
      try {
        const ticketResponse = await fetch(`http://127.0.0.1:${revived.port}/v1/auth/ws-ticket`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}` },
        });
        const { ticket } = (await ticketResponse.json()) as { ticket: string };
        const socket = new WebSocket(`ws://127.0.0.1:${revived.port}/ws?ticket=${ticket}`);
        const frames: SessionEventFrame[] = [];
        const done = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`replay timeout (got ${frames.length})`)),
            5_000
          );
          socket.addEventListener('message', (event) => {
            frames.push(JSON.parse(String(event.data)) as SessionEventFrame);
            const last = frames.at(-1);
            if (last?.event.type === 'message_complete') {
              clearTimeout(timer);
              resolve();
            }
          });
          socket.addEventListener('open', () =>
            socket.send(JSON.stringify({ sessionId, fromSeq: 0 }))
          );
          socket.addEventListener('error', () => reject(new Error('ws failed')));
        });
        await done;
        socket.close();

        const terminal = frames.at(-1);
        expect(terminal?.event).toMatchObject({
          type: 'message_complete',
          status: 'failed',
          error: 'engine restarted',
        });
        expect(terminal?.seq).toBe(3);
      } finally {
        await revived.stop();
      }
    } finally {
      await harness.stop();
    }
  });
});
