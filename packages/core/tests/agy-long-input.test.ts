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
const receiptLabel = '\n\nHost receipt (';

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
  const cap = 160 * 1024;
  const atLimit = 'a'.repeat(cap - Buffer.byteLength(prepare('').parts[0]!.text));
  expect(prepare(atLimit).parts).toHaveLength(1);
  const justOver = prepare(atLimit + '𠮷').parts;
  expect(justOver).toHaveLength(2);
  for (const part of justOver) expect(Buffer.byteLength(part.text)).toBeLessThan(cap * 0.55);
  const { parts } = prepare(oldText);
  expect(parts.length).toBeGreaterThan(2);
  expect(new Set(parts.map((p) => p.receipt)).size).toBe(parts.length);
  const reconstructed = parts
    .map((p, i) => {
      expect(Buffer.byteLength(p.text)).toBeLessThanOrEqual(160 * 1024);
      expect(p.receipt).toMatch(new RegExp('^ACK-' + (i + 1) + '-[0-9]{15}$'));
      expect(p.text.split('\n').at(-1)).toBe(p.receipt!);
      expect(
        parts
          .map((part) => part.text)
          .join('')
          .split(p.receipt!)
      ).toHaveLength(2);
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
if (schema.required[0] !== 'ack' || Object.keys(schema.properties)[0] !== 'ack' ||
    Object.keys(schema.properties).sort()[0] !== 'ack') process.exit(9);
const file = process.argv[1] + '.wire';
let history = '', prior;
emit({ event: 'init', init: { permission_mode: 'strict' } });
for await (const line of createInterface({ input: process.stdin })) {
  const received = JSON.parse(line).message.content;
  const visible = Buffer.from(received).subarray(0, 192_000).toString();
  const marker = '\nHost transcript fragment:\n';
  const final = !visible.startsWith('Host transcript import.');
  const receipt = visible.split('\n').at(-1);
  if (process.argv.some(arg => arg.includes(receipt))) process.exit(15);
  history += visible.slice(
    visible.indexOf(marker) + marker.length,
    visible.lastIndexOf('\n\nHost receipt')
  );
  const references = history.split('FIRST_TURN_ATTACHMENT').length - 1;
  appendFileSync(file, JSON.stringify({ final, mode, references }) + '\n');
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
    const old = getText(messages.find((m) => m.role === 'user' && getText(m).startsWith('票根在开头。')));
    if (!old.startsWith('票根在开头。') || !old.endsWith('最后还有一条船。')) process.exit(10);
    const last = messages.at(-1),
      latest = getText(last);
    if (latest === '核对两份记录' || mode === 'wrong-batch') {
      if (!visible.includes('{"reads":[')) process.exit(12);
      action = 'read';
      args = '{"reads":[{"path":"approved.md"},{"path":"other.md"}]}';
      text = '';
    } else if (last.role === 'toolResult' && last.name === 'read') {
      const calls = messages.at(-3).content;
      const results = messages.slice(-2);
      if (calls.length !== 2 || calls.some((c,i) => c.tool !== 'read' || c.id !== results[i].callId)) process.exit(13);
      if (getText(results[0]) !== '新批注' || getText(results[1]) !== '另一份') process.exit(14);
      text = '两份记录都已核对';
    } else if (latest === '写下本轮批注') {
      if (!visible.includes('contentFrom') || !schema.properties.text.description.includes('contentFrom')) process.exit(16);
      action = 'write';
      args = '{"path":"approved.md","contentFrom":"text"}';
      text = '新批注';
    } else if (last.role === 'toolResult') {
      const call = messages.at(-2).content.find((p) => p.tool === 'write');
      if (!call || call.id !== last.callId || last.isError || call.arguments.content !== '新批注' ||
        call.arguments.contentFrom || messages.at(-2).content.some(p=>p.text)) process.exit(11);
      text = '批注已写入';
    } else
      text =
        latest === '我现在使用的是哪个模型？' && visible.includes('gemini-fixture')
          ? 'gemini-fixture；票根在开头。'
          : '已收齐原文';
  }
  if ((mode === 'wrong-stage' && !final) ||
      (['wrong-final','stale-final','blank-final','missing-final','duplicate-final','extra-space','bad-args'].includes(mode) && final)) {
    action = 'write';
    args = mode === 'bad-args' ? '{"path":"bad.md"' : JSON.stringify({ path: 'bad.md', contentFrom: 'text' });
    text = 'stale action';
  }
  const value = {
    action,
    arguments: args,
    text,
    ack: !final ? receipt :
      mode === 'wrong-final' || mode === 'wrong-batch' ? 'wrong-private-detail' :
      mode === 'stale-final' ? prior :
      mode === 'blank-final' ? ' ' :
      mode === 'missing-final' ? undefined :
      mode === 'extra-space' ? receipt+' ' : receipt,
  };
  prior = receipt;
  emit({
    event: 'step_update',
    step_update: {
      step_type: 'agent_response',
      text_delta: JSON.stringify({ action: 'reply', text: 'unconfirmed text' }),
    },
  });
  const response = {
    event: 'result',
    result: {
      status: 'SUCCESS',
      conversation_id: mode === 'swapped' && final ? 'other-native-session' : 'this-native-session',
      structured_output: value,
      usage: { total_tokens: 77 },
    },
  };
  emit(response);
  if (final && mode === 'duplicate-final') emit(response);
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
          'wrong-batch',
          'bad-args',
          'stale-final',
          'blank-final',
          'missing-final',
          'duplicate-final',
          'extra-space',
          'swapped',
          'exit-early',
          'abort-load',
        ],
      },
    };
    const engine = new ChatEngine(config);
    const model = { provider: 'antigravity-cli', model: 'gemini-fixture' };
    const session = await engine.createSession({ model });
    const collect = async (
      current: ChatSession,
      text: string,
      approve = false,
      options?: Parameters<ChatSession['send']>[1]
    ) => {
      const received: ChatEvent[] = [];
      for await (const e of current.send(text, options)) {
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
    const initial = await collect(session, oldText, false, {
      readOnly: true,
      references: [
        {
          path: 'book.md',
          revision: 'test',
          label: '合成素材',
          version: '1',
          text: 'FIRST_TURN_ATTACHMENT\n' + '合成原文。'.repeat(12_000),
        },
      ],
    });
    expect(initial.at(-1)).toMatchObject({
      type: 'message_complete',
      status: 'success',
      content: '已收齐原文',
    });
    const progress = initial.filter((event) => event.type === 'model_progress');
    const total = progress[0]?.parts ?? 0;
    expect(total).toBeGreaterThan(1);
    expect(progress.map(({ phase, part }) => phase + part)).toEqual([
      'starting1',
      ...Array.from({ length: total }, (_, i) => [
        'waiting' + (i + 1),
        'receiving' + (i + 1),
      ]).flat(),
      'closing' + total,
    ]);
    expect(
      progress
        .filter((event) => event.phase === 'receiving')
        .every((event) => event.characters! > 0)
    ).toBe(true);
    expect(JSON.stringify(progress)).not.toMatch(
      /ACK-|hidden import|unconfirmed text|FIRST_TURN_ATTACHMENT/
    );
    expect(initial.findIndex((event) => event.type === 'message_delta')).toBeGreaterThan(
      initial.findIndex((event) => event.type === 'model_progress' && event.phase === 'closing')
    );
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
    expect(write.filter((e) => e.type === 'message_delta').map((e) => e.text)).toEqual([
      '批注已写入',
    ]);
    expect(await readFile(join(dir, 'approved.md'), 'utf8')).toBe('新批注');
    await writeFile(join(dir, 'other.md'), '另一份');
    const before = await readFile(executable + '.wire', 'utf8');
    const batch = await collect(reopened, '核对两份记录');
    const sent = (await readFile(executable + '.wire', 'utf8')).slice(before.length);
    expect(sent.match(/"final":true/g)).toHaveLength(2);
    expect(batch.at(-1)).toMatchObject({ status: 'success', content: '两份记录都已核对' });
    expect(batch.filter((e) => e.type === 'tool_result')).toHaveLength(2);
    expect(JSON.stringify(batch)).not.toMatch(/ACK-|hidden import|unconfirmed text/);
    await reopened.close();
    const faults = {
      'wrong-stage': '中间段提前请求了操作',
      'wrong-final': '回执与本段不符',
      'wrong-batch': '回执与本段不符',
      'bad-args': '工具参数无法完整解析',
      'stale-final': '沿用了前一段的回执',
      'blank-final': '回执为空',
      'missing-final': '回执为空',
      'duplicate-final': '重复返回了末段结果',
      'extra-space': '回执与本段不符',
      swapped: '同一会话',
      'exit-early': '收齐对话前已退出',
    };
    for (const [mode, detail] of Object.entries(faults)) {
      const other = await engine.createSession({ model: { ...model, model: mode } });
      const failed = await collect(other, oldText);
      const end = failed.at(-1);
      expect(end).toMatchObject({ type: 'message_complete', status: 'failed' });
      if (end?.type !== 'message_complete') throw Error('missing terminal error');
      if (mode === 'bad-args') expect(end.error).toMatch(/第 (\d+)\/\1 段，工具参数/);
      else expect(end.error).toContain('原会话重试');
      expect(failed.some((e) => e.type === 'tool_call' || e.type === 'tool_approval_request')).toBe(
        false
      );
      expect(end.error).toContain(detail);
      if (mode === 'wrong-stage')
        expect(failed.some((e) => e.type === 'model_progress' && e.part > 1)).toBe(false);
      if (mode === 'exit-early')
        expect(
          failed.some((e) => e.type === 'model_progress' && e.part > 1 && e.phase === 'receiving')
        ).toBe(false);
      expect(JSON.stringify(failed)).not.toMatch(
        /ACK-|wrong-private-detail|unconfirmed text|stale action|bad\.md/
      );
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
    const finalInputs = wire.filter((p) => p.final);
    expect(finalInputs[0].references).toBe(1);
    expect(finalInputs.slice(1).every((p) => p.references === 0)).toBe(true);
    expect(wire.some((p) => p.mode === 'wrong-stage' && p.final)).toBe(false);
    for (const mode of Object.keys(faults))
      expect(wire.filter((p) => p.mode === mode && p.final)).toHaveLength(
        mode === 'wrong-stage' || mode === 'exit-early' ? 0 : 1
      );
    expect(wire.some((p) => p.mode === 'abort-load' && p.final)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
