import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const last = context.messages.at(-1);
const userText = m => typeof m.content === 'string' ? m.content : m.content.map(p=>p.text??'').join('');
const emit = x => console.log(JSON.stringify(x));
emit({ event:'init', init:{permission_mode:'strict'} });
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
if (userText(last) === '记住白芦') value={action:'write', arguments:JSON.stringify({path:'manuscript/0001.md',content:'白芦驶过渡口。'}),text:''};
else if (userText(last)==='越权') value={action:'write',arguments:'{"path":"bad.md","content":"bad"}',text:''};
else if (userText(last)==='额度') {
  emit({event:'result',result:{status:'ERROR',error:'quota exceeded, private details'}}); process.exit(1);
} else value = {action:'reply',arguments:'{}',text:last.role==='toolResult' ? (last.isError?'已拒绝':'已写入') : context.messages.some(m=>m.role==='user' && userText(m)==='记住白芦') ? '白芦' : '空白会话'};
const content=args.includes('--json-schema') ? JSON.stringify(value) : value.text;
emit({event:'step_update',step_update:{step_type:'agent_response',text_delta:content}});
emit({event:'result',result:{status:'SUCCESS',response:content,structured_output:value,usage:{input_tokens:12,cache_read_tokens:2,output_tokens:3,thinking_tokens:1,total_tokens:15}}});
`;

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
    }
    expect(last).toMatchObject({ type: 'message_complete', content: '白芦' });
    const fresh = await restarted.createSession();
    for await (last of fresh.send('船名？')) {
    }
    expect(last).toMatchObject({ type: 'message_complete', content: '空白会话' });
    for await (last of fresh.send('越权', { readOnly: true })) {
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
      expect(last).toMatchObject({type:'message_complete',status:'failed',error:expect.stringContaining('生成超时')});
    }
    expect(await Bun.file(join(workDir, 'partial.md')).exists()).toBe(false);
    for await (last of fresh.send('额度')) {
    }
    expect(last).toMatchObject({
      type: 'message_complete',
      status: 'failed',
      error: expect.stringContaining('额度'),
    });
    const abortTurn = (async () => {
      for await (last of fresh.send('挂起')) {
      }
    })();
    const pidFile = executable + '.pid';
    for (let i = 0; i < 100 && !(await stat(pidFile).catch(() => null)); i++) await Bun.sleep(10);
    const pid = Number(await readFile(pidFile, 'utf8'));
    await fresh.abort();
    await abortTurn;
    expect(last).toMatchObject({ type: 'message_complete', status: 'interrupted' });
    expect(() => process.kill(pid, 0)).toThrow();
    await fresh.close();
    await resumed.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
