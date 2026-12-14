import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeContext } from '@earendil-works/pi-ai';
import { ChatEngine, type ChatEvent } from '../src';
import { buildAgyPrompt } from '../src/chat/agy-prompt.ts';
import { agyObject } from '../src/chat/agy-output.ts';

const schema = {
  type: 'object',
  properties: { path: { type: 'string' }, content: { type: 'string' } },
  required: ['path', 'content'],
};

test('only the exact native write tool receives the body transport instructions', () => {
  const offer = (name: string, parameters: object) =>
    buildAgyPrompt(
      normalizeContext({
        messages: [],
        tools: [{ name, description: 'test', parameters }],
      }),
      'synthetic'
    );
  expect(offer('write', schema).writeText).toBeTrue();
  for (const { writeText, parts } of [
    offer('other', schema),
    offer('read', schema),
    offer('write', {}),
    offer('write', { ...schema, required: ['path'] }),
    offer('write', { ...schema, properties: { ...schema.properties, mode: { type: 'string' } } }),
    offer('write', {
      ...schema,
      properties: { ...schema.properties, content: { type: 'object' } },
    }),
  ]) {
    expect(writeText).toBeFalse();
    expect(parts[0]!.text).not.toContain('contentFrom');
  }
});

test('strict JSON unwraps whole objects and rejects duplicate keys including escaped spellings', () => {
  const source = {
    path: 'synthetic',
    content: '"key":{ } \\\\ \\n { }',
    items: [{ n: 1 }, { n: 2 }],
  };
  const raw = JSON.stringify(source);
  for (const text of [raw, JSON.stringify(raw), '\uFEFF```json\r\n' + raw + '\r\n```'])
    expect(agyObject(text, '最终回复', '')).toEqual(source);
  for (const bad of [
    'mess ' + raw,
    raw + raw,
    raw.slice(0, -1),
    '["list"]',
    '{"a":1,"\\u0061":2}',
    '{"parameters":{"x":"A","x":"B"}}',
    '```json\n' + raw,
  ])
    expect(() => agyObject(bad, '工具参数', '')).toThrow('工具参数');
});

const body =
  '  ---\r\nindex: 1\r\n---\r\n\n' +
  '𠮷说道：“走 / 到\\岸边。” "ASCII" { "a": 1, "a": 2 } \\n\n'.repeat(190) +
  '最后一行。   \n';
const cli =
  '#!/usr/bin/env bun\n' +
  String.raw`
const schema=JSON.parse(process.argv[process.argv.indexOf('--json-schema')+1]);
const prompt=JSON.parse(await Bun.stdin.text()).message.content;
const {tools,messages}=JSON.parse(prompt.split('\n').at(-1));
const last=messages.at(-1);
const allow=tools.some(t=>t.name==='write');
if (allow!==prompt.split('\n').slice(0,-1).join('\n').includes('contentFrom') ||
    allow!==schema.properties.text.description.includes('contentFrom')) process.exit(11);
const emit = data=>console.log(JSON.stringify(data));
emit({event:'init',init:{permission_mode:'strict'}});
const finish = result=>emit({event:'result',result:{status:'SUCCESS',...result}});
if(last.role==='toolResult') {
  if(messages.at(-2).content.some(c=>c.text||c.arguments.contentFrom)) process.exit(12);
  finish({structured_output:{action:'reply',text:last.isError?'未写入':'已写入',arguments:'{}'}});
  process.exit(0);
}
const mode = typeof last.content==='string'?last.content:last.content[0].text;
const path=mode==='outside'?'../unapproved.md':'chapter.md';
const args={path,contentFrom:'text'};
const proposal={action:'write',arguments:JSON.stringify(args),text:${JSON.stringify(body)}};
const raw=JSON.stringify(proposal);
const fence=String.fromCharCode(96).repeat(3);
const hidden='PRIVATE_CLI_DATA';
const bad={...proposal,text:hidden};
emit({event:'step_update',step_update:{step_type:'agent_response',text_delta:JSON.stringify(bad)}});
switch(mode){
  case 'fence': finish({response:fence+'json\n'+raw+'\n'+fence}); break;
  case 'quoted': finish({response:JSON.stringify(raw)}); break;
  case 'schema': finish({response:raw+raw,structured_output:proposal}); break;
  case 'old': finish({structured_output:{...proposal,text:'',arguments:JSON.stringify({path,content:proposal.text})}});break;
  case 'line': console.log('{"private":"'+hidden);break;
  case 'broken': finish({response:raw,structured_output:raw.slice(0,-1)});break;
  case 'missing': finish({response:''});break;
  case 'double': finish({response:raw+raw});break;
  case 'partial': finish({structured_output:proposal,finished_reason:'max_tokens'});break;
  case 'nonzero': finish({structured_output:proposal});process.exit(1);
  case 'bad-args': finish({structured_output:{...bad,arguments:'{"path":"'+hidden}});break;
  case 'duplicate': finish({structured_output:{...bad,arguments:'{"path":"a","path":"b","contentFrom":"text"}'}});break;
  case 'conflict': finish({structured_output:{...bad,arguments:JSON.stringify({...args,content:'other'})}});break;
  case 'extra': finish({structured_output:{...bad,unexpected:'extra'}});break;
  case 'broken-unicode': finish({structured_output:{...bad,text:'\ud800'}});break;
  case 'no-marker': finish({structured_output:{...bad,arguments:JSON.stringify({path})}});break;
  case 'blank': finish({structured_output:{...bad,text:' \n'}});break;
  case 'reply': finish({structured_output:{...bad,action:'reply'}});break;
  case 'read': finish({structured_output:{...bad,action:'read'}});break;
  default: finish({structured_output:proposal});
}
`;

test('agy only unwraps confirmed complete bodies into the existing guarded write tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-body-'));
  const executable = join(root, 'agy');
  const path = join(root, 'chapter.md');
  const model = { provider: 'antigravity-cli', model: 'synthetic' };
  try {
    await writeFile(executable, cli, { mode: 0o755 });
    const engine = new ChatEngine({
      dataDir: join(root, 'state'),
      workDir: root,
      toolset: 'coding',
      model,
      agyCli: { executable, models: [model.model] },
      memory: false,
    });
    const session = await engine.createSession();
    for (const mode of ['schema', 'fence', 'quoted', 'old', 'deny', 'outside']) {
      await writeFile(path, 'untouched');
      const events: ChatEvent[] = [];
      for await (const event of session.send(mode, { requireApproval: true })) {
        events.push(event);
        if (event.type === 'tool_approval_request') {
          expect(event.input).toEqual({ path: 'chapter.md', content: body });
          expect(await readFile(path, 'utf8')).toBe('untouched');
          session.respondToApproval(event.callId, mode !== 'deny');
        }
      }
      const allowed = mode !== 'outside' && mode !== 'deny';
      expect(events.filter((e) => e.type === 'tool_approval_request')).toHaveLength(
        mode === 'outside' ? 0 : 1
      );
      expect(events.filter((e) => e.type === 'message_delta').map((e) => e.text)).toEqual([
        allowed ? '已写入' : '未写入',
      ]);
      expect(events.at(-1)).toMatchObject({ type: 'message_complete', status: 'success' });
      expect(await readFile(path, 'utf8')).toBe(allowed ? body : 'untouched');
    }
    for (const [mode, detail] of Object.entries({
      line: '事件行',
      broken: '结构化回复',
      missing: '最终回复为空',
      double: '最终回复',
      partial: '输出提前结束',
      nonzero: '生成失败',
      'bad-args': '工具参数',
      duplicate: '重复字段',
      conflict: '冲突',
      extra: '冲突',
      'broken-unicode': '正文缺失',
      'no-marker': '正文缺失',
      blank: '正文缺失',
      reply: '普通回复含有工具参数',
      read: '混入',
      readonly: '未提供的工具',
    })) {
      const events: ChatEvent[] = [];
      for await (const event of session.send(mode, { readOnly: mode === 'readonly' })) {
        if (event.type === 'tool_approval_request') session.respondToApproval(event.callId, false);
        events.push(event);
      }
      expect(events.at(-1)).toMatchObject({
        type: 'message_complete',
        status: 'failed',
        error: expect.stringContaining(detail),
      });
      expect(
        events.filter((e) => e.type === 'model_progress' && e.phase === 'starting')
      ).toHaveLength(1);
      expect(
        events.some((e) =>
          ['retry', 'tool_approval_request', 'tool_call', 'message_delta'].includes(e.type)
        )
      ).toBeFalse();
      expect(JSON.stringify(events)).not.toMatch(/PRIVATE_CLI_DATA|ASCII|chapter\.md|contentFrom/);
    }
    expect(await readFile(path, 'utf8')).toBe('untouched');
    await session.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
