/**
 * 第二圈审批门测试 —— 全程零网络
 *
 * 覆盖：coding 工具集激活、写工具审批放行后真实落盘、拒绝即拦截、
 * 超时默认拒绝、abort 连带拒绝、路径守卫先于审批。
 */

import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChatEngine } from '../src';
import type { ChatEvent, ChatSession } from '../src';
import { CODING_TOOLS } from '../src/chat/workspace-guard';
import { createFauxHarness } from './helpers';
import type { FauxHarness } from './helpers';

async function makeWorkspace(): Promise<string> {
  const workDir = await mkdtemp(join(tmpdir(), 'tachikoma-approval-ws-'));
  await writeFile(join(workDir, 'hello.txt'), 'SEED\n');
  return workDir;
}

function codingEngine(
  harness: FauxHarness,
  workDir: string,
  approvalTimeoutMs?: number
): ChatEngine {
  return new ChatEngine(
    {
      dataDir: harness.dataDir,
      model: { provider: harness.faux.provider.id, model: 'chat' },
      memory: false,
      workDir,
      toolset: 'coding',
      ...(approvalTimeoutMs !== undefined ? { approvalTimeoutMs } : {}),
    },
    { modelRuntime: harness.modelRuntime }
  );
}

async function collectWithApprovals(
  session: ChatSession,
  text: string,
  onApprovalRequest?: (event: Extract<ChatEvent, { type: 'tool_approval_request' }>) => void
): Promise<ChatEvent[]> {
  const events: ChatEvent[] = [];
  for await (const event of session.send(text)) {
    events.push(event);
    if (event.type === 'tool_approval_request') {
      onApprovalRequest?.(event);
    }
  }
  return events;
}

describe('第二圈：工具审批门', () => {
  it('长工具输入在调用和审批前报告字符数；进度既不携带正文也不提前写文件', async () => {
    const harness = await createFauxHarness({ tokenSize: { min: 8, max: 8 } });
    const workDir = await makeWorkspace();
    try {
      const args = { path: 'private-note.txt', content: '未交稿'.repeat(1000) };
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write', args)], { stopReason: 'toolUse' }),
        fauxAssistantMessage('收到了。'),
      ]);
      const session = await codingEngine(harness, workDir).createSession();
      try {
        const events = await collectWithApprovals(session, '试写', request => {
          expect(existsSync(join(workDir, args.path))).toBeFalse();
          session.respondToApproval(request.callId, false);
        });
        const call = events.findIndex(e => e.type === 'tool_call');
        const progress = events.filter(e => e.type === 'tool_input_progress');
        expect(progress.length).toBeGreaterThan(1);
        expect(progress.length).toBeLessThan(6);
        expect(events.indexOf(progress.at(-1)!)).toBeLessThan(call);
        expect(progress.every((e, i) => e.tool === 'write' && e.callId === progress[0]?.callId &&
          e.characters <= JSON.stringify(args).length && (!i || e.characters >= progress[i - 1]!.characters * 2))).toBeTrue();
        expect(JSON.stringify(progress)).not.toContain(args.path);
        expect(JSON.stringify(progress)).not.toContain('未交稿');
        expect(existsSync(join(workDir, args.path))).toBeFalse();
      } finally {
        await session.close();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it('coding 工具集激活七件套；read 免审批不产生审批事件', async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    try {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('read', { path: 'hello.txt' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('读到了。'),
      ]);
      const engine = codingEngine(harness, workDir);
      const session = await engine.createSession();
      expect([...session.activeTools].sort()).toEqual([...CODING_TOOLS].sort());

      const events = await collectWithApprovals(session, '读一下 hello.txt');
      expect(events.some((event) => event.type === 'tool_approval_request')).toBeFalse();
      expect(events.find((event) => event.type === 'tool_result')).toMatchObject({
        isError: false,
      });
      await session.close();
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it('write 审批放行后真实落盘，事件序完整（request → resolved(reply) → tool_result）', async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    try {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write', { path: 'note.txt', content: 'APPROVED' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('写好了。'),
      ]);
      const engine = codingEngine(harness, workDir);
      const session = await engine.createSession();
      const events = await collectWithApprovals(session, '写个文件', (request) => {
        expect(session.respondToApproval(request.callId, true)).toBeTrue();
      });

      expect(events.find((event) => event.type === 'tool_approval_resolved')).toMatchObject({
        approved: true,
        reason: 'reply',
      });
      expect(events.find((event) => event.type === 'tool_result')).toMatchObject({
        tool: 'write',
        isError: false,
      });
      expect(existsSync(join(workDir, 'note.txt'))).toBeTrue();
      expect(events.at(-1)).toMatchObject({ type: 'message_complete', status: 'success' });
      await session.close();
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it('write 被拒绝时不落盘，模型收到 not approved 的错误结果', async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    try {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write', { path: 'note.txt', content: 'DENIED' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('好的，不写了。'),
      ]);
      const engine = codingEngine(harness, workDir);
      const session = await engine.createSession();
      const events = await collectWithApprovals(session, '写个文件', (request) => {
        session.respondToApproval(request.callId, false);
      });

      expect(events.find((event) => event.type === 'tool_approval_resolved')).toMatchObject({
        approved: false,
        reason: 'reply',
      });
      const toolResult = events.find((event) => event.type === 'tool_result');
      expect(toolResult).toMatchObject({ isError: true });
      if (toolResult?.type === 'tool_result') {
        expect(toolResult.output).toContain('not approved');
      }
      expect(existsSync(join(workDir, 'note.txt'))).toBeFalse();
      expect(events.at(-1)).toMatchObject({ type: 'message_complete', status: 'success' });
      await session.close();
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it('无人应答时超时默认拒绝', async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    try {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write', { path: 'note.txt', content: 'TIMEOUT' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('好的。'),
      ]);
      const engine = codingEngine(harness, workDir, 50);
      const session = await engine.createSession();
      const events = await collectWithApprovals(session, '写个文件');

      expect(events.find((event) => event.type === 'tool_approval_request')).toMatchObject({
        timeoutMs: 50,
      });
      expect(events.find((event) => event.type === 'tool_approval_resolved')).toMatchObject({
        approved: false,
        reason: 'timeout',
      });
      expect(existsSync(join(workDir, 'note.txt'))).toBeFalse();
      await session.close();
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it('审批等待中 abort：审批以 aborted 拒绝，回合以 interrupted 终结', async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    try {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write', { path: 'note.txt', content: 'ABORT' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('不会用到。'),
      ]);
      const engine = codingEngine(harness, workDir);
      const session = await engine.createSession();
      const events = await collectWithApprovals(session, '写个文件', () => {
        void session.abort();
      });

      expect(events.find((event) => event.type === 'tool_approval_resolved')).toMatchObject({
        approved: false,
        reason: 'aborted',
      });
      expect(existsSync(join(workDir, 'note.txt'))).toBeFalse();
      expect(events.at(-1)).toMatchObject({ type: 'message_complete', status: 'interrupted' });
      await session.close();
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it('路径守卫先于审批：越界 write 即使自动放行也不产生审批请求、不落盘', async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    const outside = await mkdtemp(join(tmpdir(), 'tachikoma-approval-outside-'));
    try {
      harness.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: join('..', outside.split('/').at(-1) ?? '', 'escape.txt'),
              content: 'ESCAPE',
            }),
          ],
          { stopReason: 'toolUse' }
        ),
        fauxAssistantMessage('好的。'),
      ]);
      const engine = codingEngine(harness, workDir);
      const session = await engine.createSession();
      const events = await collectWithApprovals(session, '写到外面去', (request) => {
        session.respondToApproval(request.callId, true);
      });

      expect(events.some((event) => event.type === 'tool_approval_request')).toBeFalse();
      const toolResult = events.find((event) => event.type === 'tool_result');
      expect(toolResult).toMatchObject({ isError: true });
      if (toolResult?.type === 'tool_result') {
        expect(toolResult.output).toContain('outside the workspace');
      }
      expect(existsSync(join(outside, 'escape.txt'))).toBeFalse();
      await session.close();
    } finally {
      await rm(outside, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });
});

describe('第二圈：会话级放行（scope session）', () => {
  it("respondToApproval(…, 'session') 后同工具不再发审批事件，且真实执行", async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    try {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write', { path: 'a.txt', content: 'one' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage([fauxToolCall('write', { path: 'b.txt', content: 'two' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('两个都写完了。'),
      ]);
      const engine = codingEngine(harness, workDir);
      const session = await engine.createSession();

      const events = await collectWithApprovals(session, '写两个文件', (request) => {
        session.respondToApproval(request.callId, true, 'session');
      });

      const requests = events.filter((event) => event.type === 'tool_approval_request');
      expect(requests).toHaveLength(1);
      const resolved = events.find((event) => event.type === 'tool_approval_resolved');
      expect(resolved).toMatchObject({ approved: true, reason: 'reply', scope: 'session' });
      const results = events.filter((event) => event.type === 'tool_result');
      expect(results).toHaveLength(2);
      expect(results.every((event) => event.type === 'tool_result' && !event.isError)).toBeTrue();
      expect(existsSync(join(workDir, 'a.txt'))).toBeTrue();
      expect(existsSync(join(workDir, 'b.txt'))).toBeTrue();
      const write = (value: string) => fauxAssistantMessage(
        [fauxToolCall('write', { path: 'a.txt', content: value })], { stopReason: 'toolUse' }
      );
      harness.faux.setResponses([write('candidate'), fauxAssistantMessage('Done.')]);
      const review: ChatEvent[] = [];
      for await (const event of session.send('Preview this change', { requireApproval: true })) {
        review.push(event);
        if (event.type === 'tool_approval_request') session.respondToApproval(event.callId, false);
      }
      expect(review.find(event => event.type === 'user_message')).toMatchObject({ requireApproval: true });
      expect(review.filter(event => event.type === 'tool_approval_request')).toHaveLength(1);
      expect(await readFile(join(workDir, 'a.txt'), 'utf8')).toBe('one');
      harness.faux.setResponses([write('normal'), fauxAssistantMessage('Done.')]);
      const ordinary = await collectWithApprovals(session, 'Resume normal writing');
      expect(ordinary.some(event => event.type === 'tool_approval_request')).toBeFalse();
      expect(await readFile(join(workDir, 'a.txt'), 'utf8')).toBe('normal');
      await session.close();
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it('拒绝时 scope session 被忽略（只拒这一次），下次同工具仍询问', async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    try {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write', { path: 'x.txt', content: 'no' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('被拒了，作罢。'),
        fauxAssistantMessage([fauxToolCall('write', { path: 'y.txt', content: 'again' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('这次写好了。'),
      ]);
      const engine = codingEngine(harness, workDir);
      const session = await engine.createSession();

      const first = await collectWithApprovals(session, '写 x.txt', (request) => {
        session.respondToApproval(request.callId, false, 'session');
      });
      expect(first.find((event) => event.type === 'tool_approval_resolved')).toMatchObject({
        approved: false,
      });
      expect(existsSync(join(workDir, 'x.txt'))).toBeFalse();

      const second = await collectWithApprovals(session, '再写 y.txt', (request) => {
        session.respondToApproval(request.callId, true);
      });
      expect(second.filter((event) => event.type === 'tool_approval_request')).toHaveLength(1);
      expect(existsSync(join(workDir, 'y.txt'))).toBeTrue();
      await session.close();
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });
});

describe('第二圈：bash 超时策略', () => {
  it('模型未传 timeout 时兜底 120s；超上限钳到 600s——审批请求里看到的即执行值', async () => {
    const harness = await createFauxHarness();
    const workDir = await makeWorkspace();
    try {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('bash', { command: 'echo ok' })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage([fauxToolCall('bash', { command: 'echo again', timeout: 99_999 })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage('都执行完了。'),
      ]);
      const engine = codingEngine(harness, workDir);
      const session = await engine.createSession();

      const seenTimeouts: unknown[] = [];
      const events = await collectWithApprovals(session, '跑两条命令', (request) => {
        seenTimeouts.push((request.input as { timeout?: number }).timeout);
        session.respondToApproval(request.callId, true);
      });

      expect(seenTimeouts).toEqual([120, 600]);
      const results = events.filter((event) => event.type === 'tool_result');
      expect(results).toHaveLength(2);
      expect(results.every((event) => event.type === 'tool_result' && !event.isError)).toBeTrue();
      await session.close();
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });
});

it('generates a read-only draft in a coding session and restores the original tools afterwards', async () => {
  const harness = await createFauxHarness();
  const workDir = await makeWorkspace();
  try {
    const session = await codingEngine(harness, workDir).createSession();
    const advertised: string[][] = [];
    harness.faux.setResponses([
      (context) => {
        advertised.push(getCurrentTools(context.messages).map((tool) => tool.name));
        return fauxAssistantMessage(
          [fauxToolCall('write', { path: 'hello.txt', content: 'wrong' })],
          { stopReason: 'toolUse' }
        );
      },
      fauxAssistantMessage('candidate'),
      (context) => {
        advertised.push(getCurrentTools(context.messages).map((tool) => tool.name));
        return fauxAssistantMessage('normal');
      },
    ]);
    const events: ChatEvent[] = [];
    for await (const event of session.send('only propose', {
      readOnly: true,
      allowUserInput: true,
    }))
      events.push(event);
    expect(await readFile(join(workDir, 'hello.txt'), 'utf8')).toBe('SEED\n');
    expect(events.some((event) => event.type === 'tool_approval_request')).toBe(false);
    await collectWithApprovals(session, 'normal turn');
    expect(advertised[0]?.sort()).toEqual(['find', 'grep', 'ls', 'read']);
    expect(advertised[1]).toContain('edit');
    await session.close();
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await harness.cleanup();
  }
});
