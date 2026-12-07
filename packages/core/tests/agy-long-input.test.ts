import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeContext } from '@earendil-works/pi-ai';
import { ChatEngine, type ChatEvent, type ChatSession } from '../src';
import { buildAgyPrompt } from '../src/chat/agy-prompt.ts';

const oldText = '票根在开头。' + '𠮷🌙、汉字\n"\\'.repeat(19_000) + '最后还有一条船。';
const question = '我现在使用的是哪个模型？';
const fragmentLabel = '\nHost transcript fragment:\n';
const receiptLabel = '\n\nHost receipt (copy this last line into the receipt field):\n';

test('each complete CLI input fits in bytes and its fragments reconstruct the exact transcript', () => {
  const prepare = (text: string) =>
    buildAgyPrompt(
      normalizeContext({
        systemPrompt: '写作规范',
        messages: [
          { role: 'user', content: text, timestamp: 1 },
          { role: 'user', content: question, timestamp: 2 },
        ],
      }),
      'gemini-4-neon-xhigh'
    );
  const small = prepare('旧消息');
  expect(small.parts).toHaveLength(1);
  expect(small.parts[0]!.receipt).toBeUndefined();
  expect(small.parts[0]!.text).toContain('gemini-4-neon-xhigh');
  const { parts } = prepare(oldText);
  expect(parts.length).toBeGreaterThan(2);
  expect(new Set(parts.map((p) => p.receipt)).size).toBe(parts.length);
  const reconstructed = parts
    .map((p) => {
      expect(Buffer.byteLength(p.text)).toBeLessThanOrEqual(160 * 1024);
      expect(p.text.endsWith(receiptLabel + p.receipt)).toBe(true);
      const start = p.text.indexOf(fragmentLabel) + fragmentLabel.length;
      return p.text.slice(start, p.text.lastIndexOf(receiptLabel));
    })
    .join('');
  const projection = JSON.parse(reconstructed);
  expect(projection.system).toContain('写作规范');
  expect(projection.messages.map((m: { content: string }) => m.content)).toEqual([
    oldText,
    question,
  ]);
  expect(parts.at(-1)!.text).toContain(question);
});

// A new process represents a new native conversation. Multiple stdin records reach that
// same conversation. Only bytes before the native single-input cutoff are model-visible.
const fixture =
  '#!/usr/bin/env bun\n' +
  String.raw`
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const mode = process.argv[process.argv.indexOf('--model') + 1];
const emit = (e) => console.log(JSON.stringify(e));
const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);
if (!schema.required.includes('receipt')) process.exit(9);
const file = process.argv[1] + '.wire';
let history = '';
emit({ event: 'init', init: { permission_mode: 'strict' } });
for await (const line of createInterface({ input: process.stdin })) {
  const received = JSON.parse(line).message.content;
  const visible = Buffer.from(received).subarray(0, 192_000).toString();
  const marker = '\nHost transcript fragment:\n';
  const final = !visible.startsWith('Host transcript import.');
  const receipt = visible.split('\n').at(-1);
  history += visible.slice(
    visible.indexOf(marker) + marker.length,
    visible.lastIndexOf('\n\nHost receipt')
  );
  appendFileSync(file, JSON.stringify({ final, mode }) + '\n');
  let action = 'reply',
    args = '{}',
    text = 'hidden import acknowledgement';
  if (!final && mode === 'abort-load') {
    writeFileSync(process.argv[1] + '.pid.tmp', String(process.pid));
    renameSync(process.argv[1] + '.pid.tmp', process.argv[1] + '.pid');
    await new Promise(() => setInterval(() => {}, 1000));
  }
  if (final) {
    const { messages } = JSON.parse(history);
    const getText = (m) =>
      typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join('');
    const old = getText(messages.find((m) => m.role === 'user'));
    if (!old.startsWith('票根在开头。') || !old.endsWith('最后还有一条船。')) process.exit(10);
    const last = messages.at(-1),
      latest = getText(last);
    if (latest === '写下本轮批注') {
      action = 'write';
      args = '{"path":"approved.md","content":"新批注"}';
      text = '';
    } else if (last.role === 'toolResult') {
      const call = messages.at(-2).content.find((p) => p.tool === 'write');
      if (!call || call.id !== last.callId || last.isError) process.exit(11);
      text = '批注已写入';
    } else
      text =
        latest === '我现在使用的是哪个模型？' && visible.includes('gemini-fixture')
          ? 'gemini-fixture；票根在开头。'
          : '已收齐原文';
  }
  if ((mode === 'wrong-stage' && !final) || (mode === 'wrong-final' && final)) {
    action = 'write';
    args = JSON.stringify({ path: 'bad.md', content: 'stale action' });
  }
  const value = {
    action,
    arguments: args,
    text,
    receipt: mode === 'wrong-final' && final ? 'wrong' : receipt,
  };
  emit({
    event: 'step_update',
    step_update: {
      step_type: 'agent_response',
      text_delta: JSON.stringify({ action: 'reply', text: 'unconfirmed text' }),
    },
  });
  emit({
    event: 'result',
    result: {
      status: 'SUCCESS',
      conversation_id: mode === 'swapped' && final ? 'other-native-session' : 'this-native-session',
      structured_output: value,
      usage: { total_tokens: 77 },
    },
  });
  if (!final && mode === 'exit-early') process.exit(0);
}
`;

test('only the verified final answer reaches the book, including after reopening a long session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-long-'));
  const executable = join(dir, 'agy');
  try {
    await writeFile(executable, fixture, { mode: 0o755 });
    const config = {
      dataDir: join(dir, 'engine'),
      workDir: dir,
      toolset: 'coding' as const,
      memory: false as const,
      agyCli: {
        executable,
        models: [
          'gemini-fixture',
          'wrong-stage',
          'wrong-final',
          'swapped',
          'exit-early',
          'abort-load',
        ],
      },
    };
    const engine = new ChatEngine(config);
    const model = { provider: 'antigravity-cli', model: 'gemini-fixture' };
    const session = await engine.createSession({ model });
    const collect = async (current: ChatSession, text: string, approve = false) => {
      const received: ChatEvent[] = [];
      for await (const e of current.send(text)) {
        received.push(e);
        if (e.type === 'tool_approval_request') {
          if (approve) {
            expect(e.tool).toBe('write');
            expect(await Bun.file(join(dir, 'approved.md')).exists()).toBe(false);
          }
          current.respondToApproval(e.callId, approve);
        }
      }
      return received;
    };
    const initial = await collect(session, oldText);
    expect(initial.at(-1)).toMatchObject({
      type: 'message_complete',
      status: 'success',
      content: '已收齐原文',
    });
    await session.close();
    const reopened = await new ChatEngine(config).openSession(session.id);
    if (!reopened) throw Error('missing session');
    const result = await collect(reopened, question);
    expect(result.at(-1)).toMatchObject({
      type: 'message_complete',
      status: 'success',
      model,
      content: 'gemini-fixture；票根在开头。',
      usage: { totalTokens: 77 },
    });
    expect(result.some((e) => e.type === 'tool_call' || e.type === 'tool_approval_request')).toBe(
      false
    );
    expect(JSON.stringify(result)).not.toMatch(/ACK-|hidden import|unconfirmed text/);
    const durable = await engine.history(session.id);
    expect(durable.filter((e) => e.type === 'user_message')).toHaveLength(2);
    expect(JSON.stringify(durable)).not.toMatch(/ACK-|hidden import|unconfirmed text/);
    const write = await collect(reopened, '写下本轮批注', true);
    expect(write.at(-1)).toMatchObject({
      type: 'message_complete',
      status: 'success',
      content: '批注已写入',
    });
    expect(write.filter((e) => e.type === 'tool_approval_request')).toHaveLength(1);
    expect(await readFile(join(dir, 'approved.md'), 'utf8')).toBe('新批注');
    await reopened.close();
    for (const mode of ['wrong-stage', 'wrong-final', 'swapped', 'exit-early']) {
      const other = await engine.createSession({ model: { ...model, model: mode } });
      const failed = await collect(other, oldText);
      expect(failed.at(-1)).toMatchObject({
        type: 'message_complete',
        status: 'failed',
        error: expect.stringContaining('原会话重试'),
      });
      expect(failed.some((e) => e.type === 'tool_call' || e.type === 'tool_approval_request')).toBe(
        false
      );
      expect(JSON.stringify(failed)).not.toContain('unconfirmed text');
      await other.close();
    }
    const noTools = await new ChatEngine({
      dataDir: join(dir, 'private'),
      model,
      memory: false,
      agyCli: config.agyCli,
    }).createSession();
    expect((await collect(noTools, oldText)).at(-1)).toMatchObject({
      type: 'message_complete',
      status: 'success',
      content: '已收齐原文',
    });
    await noTools.close();
    const waiting = await engine.createSession({ model: { ...model, model: 'abort-load' } });
    const inFlight = collect(waiting, oldText);
    let pid = 0;
    for (let i = 0; i < 200 && !pid; i++) {
      pid = Number(await readFile(executable + '.pid', 'utf8').catch(() => ''));
      if (!pid) await Bun.sleep(10);
    }
    await waiting.abort();
    expect((await inFlight).at(-1)).toMatchObject({
      type: 'message_complete',
      status: 'interrupted',
    });
    expect(pid).toBeGreaterThan(1);
    expect(() => process.kill(pid, 0)).toThrow();
    await waiting.close();
    expect(await Bun.file(join(dir, 'bad.md')).exists()).toBe(false);
    const wire = (await readFile(executable + '.wire', 'utf8'))
      .trim()
      .split('\n')
      .map((v) => JSON.parse(v));
    expect(wire.some((p) => p.mode === 'wrong-stage' && p.final)).toBe(false);
    expect(wire.some((p) => p.mode === 'abort-load' && p.final)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
