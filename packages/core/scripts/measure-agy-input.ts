// bun --no-env-file packages/core/scripts/measure-agy-input.ts
// Real ChatEngine, workspace tools and approval path. No installed CLI or account.
// Count the UTF-8 bytes of each user content field, including segment framing.
// This is local transport volume. It cannot determine provider billing or cache hits.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatEngine } from '../src/index.ts';
import { MAX_AGY_READS } from '../src/chat/agy-prompt.ts';

const reads = [29_165, 2_206, 4_385, 12_516, 12_516];
const references = Array.from({ length: 13 }, (_, i) => ({
  path: 'material-' + i + '.md',
  label: 'Fixture ' + i,
  version: 'snapshot',
  revision: 'a'.repeat(64),
  text: '[[REF]]' + '渡'.repeat(1345) + (i ? '' : '河'.repeat(9) + '.'),
}));

// Each isolated subprocess decodes only its own stream. Leave a trace of counts,
// never prompt content, user paths, receipts or credentials.
const fixture =
  '#!/usr/bin/env bun\n' +
  String.raw`
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const limit = Number(process.argv[1].split('-').at(-1));
console.log(JSON.stringify({event:'init',init:{permission_mode:'strict'}}));
let input = '', bytes = 0, parts = 0;
for await (const line of createInterface({input:process.stdin})) {
  const prompt = JSON.parse(line).message.content;
  const marker = '\nHost transcript fragment:\n';
  const split = prompt.includes(marker);
  const final = !prompt.startsWith('Host transcript import.');
  bytes += Buffer.byteLength(prompt);
  parts++;
  input += split ? prompt.slice(prompt.indexOf(marker)+marker.length, prompt.lastIndexOf('\n\nHost receipt'))
    : prompt.split('\n').at(-1);
  const value = { ...(split && {ack:prompt.split('\n').at(-1)}), action:'reply', arguments:'{}', text:'' };
  if (final) {
    const {messages} = JSON.parse(input);
    const results = name => messages.filter(m => m.role==='toolResult' && m.name===name).length;
    const read = results('read');
    const written = results('write');
    if (read<5) {
      const files = Array.from({length:Math.min(5-read,limit)},(_,i)=>({path:'input-'+(i+read)+'.md'}));
      value.action = 'read';
      value.arguments = JSON.stringify(files.length===1 ? files[0] : {reads:files});
    } else if (written<6) {
      value.action = 'write';
      value.arguments = JSON.stringify({path:'output-'+written+'.md',contentFrom:'text'});
      value.text = '[[OUTPUT]]'+('江'.repeat(99)+'\n').repeat(42);
    } else value.text = 'Done.';
    appendFileSync(process.argv[1]+'.counts', JSON.stringify({
      bytes, parts, action:value.action,
      references:input.split('[[REF]]').length-1, previousWrites:input.split('[[OUTPUT]]').length-1,
    })+'\n');
  }
  console.log(JSON.stringify({event:'result',result:{
    status:'SUCCESS',conversation_id:'offline',structured_output:value
  }}));
}
`;

type Sample = {
  bytes: number;
  parts: number;
  action: string;
  references: number;
  previousWrites: number;
};

async function measure(limit: number) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-volume-'));
  const executable = join(dir, 'fixture-' + limit);
  const workDir = join(dir, 'workspace');
  try {
    process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
    await mkdir(workDir);
    await writeFile(executable, fixture, { mode: 0o755 });
    for (const [i, size] of reads.entries()) {
      const text = '岸'.repeat(Math.floor(size / 3)) + '.'.repeat(size % 3);
      await writeFile(join(workDir, 'input-' + i + '.md'), text);
    }
    const session = await new ChatEngine({
      workDir,
      toolset: 'coding',
      dataDir: join(dir, 'engine'),
      systemPrompt: '规'.repeat(1462),
      memory: false,
      model: { provider: 'antigravity-cli', model: 'offline' },
      agyCli: { executable, models: ['offline'] },
    }).createSession();
    let starts = 0,
      submitted = 0,
      approvals = 0,
      results = 0,
      retries = 0;
    try {
      for await (const event of session.send('指'.repeat(500), {
        references,
        requireApproval: true,
      })) {
        if (event.type === 'model_progress') {
          if (event.phase === 'starting') starts++;
          if (event.phase === 'waiting') submitted++;
        } else if (event.type === 'tool_approval_request') {
          assert.equal(event.tool, 'write');
          assert.equal((event.input as { path: string }).path, 'output-' + approvals++ + '.md');
          session.respondToApproval(event.callId, true);
        } else if (event.type === 'tool_result') {
          assert.equal(event.isError, false);
          results++;
        } else if (event.type === 'retry') retries++;
        else if (event.type === 'message_complete') assert.equal(event.status, 'success');
      }
    } finally {
      await session.close();
    }
    const trace: Sample[] = (await readFile(executable + '.counts', 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(starts, trace.length);
    assert.equal(
      submitted,
      trace.reduce((sum, item) => sum + item.parts, 0)
    );
    assert.deepEqual([approvals, results, retries], [6, 11, 0]);
    assert.ok(trace.every((item) => item.references === references.length));
    assert.deepEqual(
      trace.slice(-7).map((item) => item.previousWrites),
      [0, 1, 2, 3, 4, 5, 6]
    );
    return {
      limit,
      starts,
      submitted,
      approvals,
      results,
      retries,
      bytes: trace.reduce((sum, item) => sum + item.bytes, 0),
      trace,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const four = await measure(4);
const six = await measure(MAX_AGY_READS);
console.log(
  JSON.stringify(
    {
      referenceBytes: references.reduce((n, r) => n + Buffer.byteLength(r.text), 0),
      reads,
      four,
      six,
    },
    null,
    2
  )
);
