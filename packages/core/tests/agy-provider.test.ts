import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import { ChatEngine } from '../src';
import type { ChatEvent } from '../src';

// The fixture speaks agy's real NDJSON format without reading the user's CLI account.
const cli =
  '#!/usr/bin/env bun\n' +
  String.raw`const args = process.argv.slice(2);
const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
if (settings.toolPermission !== 'strict' || !args.includes('--sandbox') || args.includes('--dangerously-skip-permissions') ||
    process.env.OPENAI_API_KEY || process.env.TACHIKOMA_WORKDIR || args.includes('记住白芦')) process.exit(11);
const packet = JSON.parse(await Bun.stdin.text());
if (packet.event !== 'user') process.exit(12);
const prompt = packet.message.content;
const context = JSON.parse(prompt.split('\n').at(-1));
const offered = prompt.split('\n').slice(0, -1).join('\n').includes('{"reads":[');
if (offered !== context.tools.some(t => t.name === 'read')) process.exit(13);
const last = context.messages.at(-1);
const userText = m => typeof m.content === 'string' ? m.content : m.content.map(p=>p.text??'').join('');
const emit = x => console.log(JSON.stringify(x));
if (userText(last) === '启动挂起') await Bun.sleep(2000);
emit({ event:'init', init:{permission_mode:'strict'} });
if (userText(last) === '等待挂起') await Bun.sleep(2000);
if (userText(last) === '接收挂起' || userText(last) === '超时工具') {
  emit({ event:'step_update', step_update:{ step_type:'agent_response',
    text_delta:JSON.stringify({ action:'reply',text:'private incomplete result' }) } });
  if (userText(last) === '接收挂起') await Bun.sleep(2000);
}
if (userText(last) === '挂起') {
  await Bun.write(process.argv[1]+'.pid',String(process.pid));
  await new Promise(()=>setInterval(()=>{},1000));
}
let value;
if (userText(last).startsWith('超时')) {
  const partial = {action:'write',arguments:'{"path":"partial.md","content":"partial"}',text:''};
  emit({event:'result',result:{status:'SUCCESS',finished_reason:'print_timeout',response:'',
    ...(userText(last)==='超时工具' && {structured_output:partial})}});
  process.exit(0);
}
if (last.role === 'user' && userText(last).startsWith('测试读取 ')) {
  if (context.tools.some(t => t.name === 'write')) process.exit(14);
  value={action:'read', arguments:userText(last).slice('测试读取 '.length),text:''};
} else if (userText(last) === '自定义查询') value={action:'host_lookup', arguments:'{"reads":["one","two"]}',text:''};
else if (userText(last) === '记住白芦') value={action:'write', arguments:JSON.stringify({path:'manuscript/0001.md',content:'白芦驶过渡口。'}),text:''};
else if (userText(last)==='越权' || userText(last)==='退出挂起') value={action:'write',arguments:'{"path":"bad.md","content":"bad"}',text:''};
else if (userText(last)==='额度') {
  emit({event:'result',result:{status:'ERROR',error:'quota exceeded, private details'}}); process.exit(1);
} else value = {action:'reply',arguments:'{}',text:last.role==='toolResult' ? (last.isError?'已拒绝':'已写入') : context.messages.some(m=>m.role==='user' && userText(m)==='记住白芦') ? '白芦' : '空白会话'};
const content=args.includes('--json-schema') ? JSON.stringify(value) : value.text;
emit({event:'step_update',step_update:{step_type:'agent_response',text_delta:content}});
emit({event:'result',result:{status:'SUCCESS',response:content,structured_output:value,usage:{input_tokens:12,cache_read_tokens:2,output_tokens:3,thinking_tokens:1,total_tokens:15}}});
if (userText(last) === '退出挂起') await Bun.sleep(2000);
`;

test('agy deadlines distinguish startup, generation, partial output and a process stuck after its result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-deadlines-'));
  const executable = join(root, 'agy');
  const model = { provider: 'antigravity-cli', model: 'gemini-fixture' };
  try {
    await writeFile(executable, cli, { mode: 0o755 });
    const session = await new ChatEngine({
      dataDir: join(root, 'engine'),
      workDir: root,
      toolset: 'coding',
      model,
      memory: false,
      agyCli: { executable, models: [model.model] },
    }).createSession();
    for (const [text, phase, detail, limit] of [
      ['启动挂起', 'starting', '未收到启动回执', 60_000],
      ['等待挂起', 'waiting', '尚未收到回复', 610_000],
      ['接收挂起', 'receiving', '未收到完整结果', 610_000],
      ['退出挂起', 'closing', '进程未退出', 15_000],
      ['超时工具', null, '生成超时', 0],
    ] as const) {
      const events: ChatEvent[] = [];
      const timers = spyOn(globalThis, 'setTimeout');
      try {
        for await (const event of session.send(text)) {
          events.push(event);
          if (event.type === 'tool_approval_request')
            session.respondToApproval(event.callId, false);
          if (event.type === 'model_progress' && event.phase === phase) {
            // Trigger the actual watchdog instead of sleeping ten minutes.
            const timer = timers.mock.calls.findLast(
              ([, ms]) => ms && ms <= limit && ms > limit - 2000
            );
            expect(timer).toBeDefined();
            (timer![0] as () => void)();
          }
        }
      } finally {
        timers.mockRestore();
      }
      expect(events.at(-1)).toMatchObject({
        type: 'message_complete',
        status: 'failed',
        content: '',
        error: expect.stringContaining(detail),
      });
      expect(
        events.filter((e) => e.type === 'model_progress' && e.phase === 'starting')
      ).toHaveLength(1);
      expect(
        events.some(
          (e) =>
            e.type === 'tool_approval_request' ||
            e.type === 'tool_call' ||
            e.type === 'message_delta' ||
            e.type === 'retry'
        )
      ).toBe(false);
      expect(JSON.stringify(events)).not.toMatch(/private incomplete|bad\.md|partial\.md/);
    }
    expect(await Bun.file(join(root, 'bad.md')).exists()).toBeFalse();
    await session.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('agy only unpacks granted read batches and Pi checks each path separately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-read-'));
  const executable = join(dir, 'agy');
  const workDir = join(dir, 'book');
  const config = {
    memory: false as const,
    model: { provider: 'antigravity-cli', model: 'gemini-fixture' },
    agyCli: { executable, models: ['gemini-fixture'] },
  };
  try {
    await mkdir(workDir);
    await writeFile(executable, cli, { mode: 0o755 });
    await writeFile(join(workDir, 'a.md'), '第一行\n第二行\n第三行');
    await writeFile(join(workDir, 'b.md'), '渡口');
    const engine = new ChatEngine({
      ...config,
      dataDir: join(dir, 'data'),
      workDir,
      toolset: 'coding',
    });
    const session = await engine.createSession();
    const read = async (args: unknown) => {
      const events: ChatEvent[] = [];
      for await (const e of session.send('测试读取 ' + JSON.stringify(args), { readOnly: true })) {
        expect(e.type).not.toBe('tool_approval_request');
        events.push(e);
      }
      return events;
    };
    const first = { path: 'a.md', offset: 2, limit: 1 };
    const inputs = [
      first,
      { path: '../agy' },
      { path: 'b.md' },
      { path: 'a.md', offset: 1, limit: 1 },
      { path: 'a.md', offset: 3 },
      { path: '../agy' },
    ];
    const events = await read({ reads: inputs });
    const calls = events.filter((e) => e.type === 'tool_call');
    expect(calls.map((e) => e.input)).toEqual(inputs);
    expect(new Set(calls.map((e) => e.callId)).size).toBe(inputs.length);
    const results = events.filter((e) => e.type === 'tool_result');
    expect(results).toHaveLength(inputs.length);
    const byCall = calls.map((c) => results.find((r) => r.callId === c.callId));
    expect(byCall[0]?.isError).toBeFalse();
    expect(byCall[0]?.output).toContain('第二行');
    expect(byCall[0]?.output).not.toContain('第三行');
    expect(byCall[1]).toMatchObject({
      isError: true,
      output: expect.stringContaining('outside the workspace'),
    });
    expect(byCall[2]).toMatchObject({ isError: false, output: '渡口' });
    expect(byCall[3]?.output).toContain('第一行');
    expect(byCall[4]).toMatchObject({ isError: false, output: '第三行' });
    expect(byCall[5]).toMatchObject({
      isError: true,
      output: expect.stringContaining('outside the workspace'),
    });
    expect(events.at(-1)).toMatchObject({
      type: 'message_complete',
      status: 'success',
      model: config.model,
    });
    expect((await read(first)).filter((e) => e.type === 'tool_call')).toHaveLength(1);
    for (const invalid of [
      { reads: [first, { ...first, action: 'write' }] },
      { reads: [first, { path: 'b.md', limit: -1 }] },
      { reads: [first, null] },
      { reads: Array(7).fill(first) },
      { reads: inputs, path: 'b.md' },
    ]) {
      const failed = await read(invalid);
      expect(failed.at(-1)).toMatchObject({ type: 'message_complete', status: 'failed' });
      expect(failed.some((e) => e.type === 'tool_call')).toBeFalse();
    }
    await session.close();
    const history = await engine.history(session.id);
    expect(
      history
        .filter((e) => e.type === 'tool_call')
        .slice(0, inputs.length)
        .map((e) => e.callId)
    ).toEqual(calls.map((e) => e.callId));

    const received: unknown[] = [];
    const custom = await new ChatEngine({
      ...config,
      dataDir: join(dir, 'custom'),
      customTools: [
        {
          name: 'host_lookup',
          label: '查询',
          description: '查询',
          parameters: Type.Object({ reads: Type.Array(Type.String()) }),
          async execute(_id, input) {
            received.push(input);
            return { content: [{ type: 'text', text: 'ok' }], details: {} };
          },
        },
      ],
    }).createSession();
    for await (const e of custom.send('自定义查询')) {
      if (e.type === 'tool_call') expect(e.tool).toBe('host_lookup');
    }
    expect(received).toEqual([{ reads: ['one', 'two'] }]);
    await custom.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agy writes through Pi approval, resumes only its own book session, and reports quota errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-provider-'));
  const executable = join(root, 'agy');
  const workDir = join(root, 'book');
  const model = { provider: 'antigravity-cli', model: 'gemini-fixture' };
  const config = {
    dataDir: join(root, 'engine'),
    workDir,
    toolset: 'coding' as const,
    model,
    memory: false as const,
    agyCli: { executable, models: [model.model] },
  };
  try {
    await mkdir(join(workDir, 'manuscript'), { recursive: true });
    await writeFile(executable, cli, { mode: 0o755 });
    const engine = new ChatEngine(config);
    const session = await engine.createSession();
    const turn = async (approve: boolean) => {
      const events: ChatEvent[] = [];
      for await (const e of session.send('记住白芦')) {
        events.push(e);
        if (e.type === 'tool_approval_request') {
          expect(e.tool).toBe('write');
          expect(await Bun.file(join(workDir, 'manuscript/0001.md')).exists()).toBe(false);
          session.respondToApproval(e.callId, approve);
        }
      }
      expect(events.at(-1)).toMatchObject({
        type: 'message_complete',
        status: 'success',
        model,
        content: approve ? '已写入' : '已拒绝',
        usage: { totalTokens: 15 },
      });
      expect(events.filter((e) => e.type === 'tool_approval_request')).toHaveLength(1);
    };
    await turn(false);
    await turn(true);
    expect(await readFile(join(workDir, 'manuscript/0001.md'), 'utf8')).toBe('白芦驶过渡口。');
    await session.close();
    const restarted = new ChatEngine(config);
    const resumed = await restarted.openSession(session.id);
    if (!resumed) throw new Error('missing session');
    let last: ChatEvent | undefined;
    for await (last of resumed.send('船名？')) {
      expect(last.type).not.toBe('tool_approval_request');
    }
    expect(last).toMatchObject({ type: 'message_complete', content: '白芦' });
    const fresh = await restarted.createSession();
    for await (last of fresh.send('船名？')) {
      expect(last.type).not.toBe('tool_approval_request');
    }
    expect(last).toMatchObject({ type: 'message_complete', content: '空白会话' });
    for await (last of fresh.send('越权', { readOnly: true })) {
      expect(last.type).not.toBe('tool_approval_request');
    }
    expect(last).toMatchObject({
      type: 'message_complete',
      status: 'failed',
      error: expect.stringContaining('未提供的工具'),
    });
    expect(await Bun.file(join(workDir, 'bad.md')).exists()).toBe(false);
    for (const text of ['超时空回复', '超时工具']) {
      for await (last of fresh.send(text)) {
        expect(last.type).not.toBe('tool_approval_request');
      }
      expect(last).toMatchObject({
        type: 'message_complete',
        status: 'failed',
        error: expect.stringContaining('生成超时'),
      });
    }
    expect(await Bun.file(join(workDir, 'partial.md')).exists()).toBe(false);
    for await (last of fresh.send('额度')) {
      expect(last.type).not.toBe('tool_approval_request');
    }
    expect(last).toMatchObject({
      type: 'message_complete',
      status: 'failed',
      error: expect.stringContaining('额度'),
    });
    const abortTurn = (async () => {
      for await (last of fresh.send('挂起')) {
        expect(last.type).not.toBe('tool_approval_request');
      }
    })();
    const pidFile = executable + '.pid';
    for (let i = 0; i < 100 && !(await stat(pidFile).catch(() => null)); i++) await Bun.sleep(10);
    const pid = Number(await readFile(pidFile, 'utf8'));
    await fresh.abort();
    await abortTurn;
    expect(last).toMatchObject({ type: 'message_complete', status: 'interrupted' });
    expect(() => process.kill(pid, 0)).toThrow();
    const stopped = last!.turnId;
    const next: ChatEvent[] = [];
    for await (const event of fresh.send('再次提问')) next.push(event);
    expect(next.at(-1)).toMatchObject({ type: 'message_complete', status: 'success' });
    expect(next.every((event) => event.turnId !== stopped)).toBeTrue();
    expect(next.filter((e) => e.type === 'model_progress' && e.phase === 'starting')).toHaveLength(
      1
    );
    await fresh.close();
    await resumed.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
