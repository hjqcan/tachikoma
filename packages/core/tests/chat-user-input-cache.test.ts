import { expect, it } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChatEngine, type ChatEvent, type ChatSession } from '../src';

interface Payload {
  tools: { function: { name: string } }[];
  messages: { role: string; content: unknown }[];
}

it('keeps the wire catalog stable while the live grant controls asking, revocation and reopen', async () => {
  const name = 'request_user_input';
  const requests: Payload[] = [];
  let attemptQuestion = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      requests.push((await request.json()) as Payload);
      const ask = attemptQuestion;
      attemptQuestion = false;
      const delta = ask
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: crypto.randomUUID(),
                type: 'function',
                function: {
                  name,
                  arguments: JSON.stringify({ question: '去哪一岸？', options: ['南岸', '北岸'] }),
                },
              },
            ],
          }
        : { role: 'assistant', content: '已完成。' };
      const chunk = {
        id: 'offline',
        model: 'writer',
        object: 'chat.completion.chunk',
        created: 1,
        choices: [{ index: 0, delta, finish_reason: ask ? 'tool_calls' : 'stop' }],
      };
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const dir = await mkdtemp(join(tmpdir(), 'tachikoma-question-catalog-'));
  async function send(session: ChatSession, text: string, grant: boolean, forceQuestion = false) {
    const offset = requests.length;
    attemptQuestion = forceQuestion;
    const events: ChatEvent[] = [];
    for await (const event of session.send(text, { allowUserInput: grant })) {
      events.push(event);
      if (event.type === 'user_input_requested')
        session.respondToUserInput(event.turnId, event.callId, '南岸');
    }
    expect(events.at(-1)).toMatchObject({ type: 'message_complete', status: 'success' });
    return { events, first: requests[offset]!, last: requests.at(-1)! };
  }
  try {
    await writeFile(
      join(dir, 'models.json'),
      JSON.stringify({
        providers: {
          trial: {
            api: 'openai-completions',
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            apiKey: 'local',
            models: [{ id: 'writer' }],
          },
        },
      })
    );
    const config = {
      dataDir: dir,
      workDir: dir,
      model: { provider: 'trial', model: 'writer' },
      memory: false as const,
    };
    const engine = new ChatEngine({ ...config, toolset: 'coding' });
    const session = await engine.createSession();
    const initial = await send(session, '核对旧账。', false);
    expect(initial.first.tools.map((t) => t.function.name)).not.toContain(name);
    const edit = await send(session, '改账。', true, true);
    expect(edit.events.filter((e) => e.type === 'user_input_requested')).toHaveLength(1);
    expect(edit.first.tools.map((t) => t.function.name)).toContain(name);
    const final = await send(session, '定稿。', false, true);
    expect(final.first.tools).toEqual(edit.last.tools);
    expect(final.first.messages.slice(0, edit.last.messages.length)).toEqual(edit.last.messages);
    expect(JSON.stringify(final.first.messages.slice(edit.last.messages.length))).toContain(
      'disabled request_user_input'
    );
    expect(final.events.some((e) => e.type === 'user_input_requested')).toBeFalse();
    expect(final.events).toContainEqual(
      expect.objectContaining({ type: 'tool_result', tool: name, isError: true })
    );
    expect(session.activeTools).not.toContain(name);

    const next = await send(session, '再改一处。', true, true);
    expect(next.first.tools).toEqual(final.last.tools);
    expect(next.first.messages.slice(0, final.last.messages.length)).toEqual(final.last.messages);
    expect(JSON.stringify(next.first.messages.slice(final.last.messages.length))).toContain(
      'enabled request_user_input'
    );
    expect(next.events.filter((e) => e.type === 'user_input_requested')).toHaveLength(1);
    await session.close();
    const file = (await readdir(join(dir, 'sessions'))).find((f) => f.endsWith('.jsonl'))!;
    expect(await readFile(join(dir, 'sessions', file), 'utf8')).not.toContain(
      'tachikoma-question-availability'
    );
    const reopened = await new ChatEngine({ ...config, toolset: 'read-only' }).openSession(
      session.id
    );
    const resumed = await send(reopened!, '重开后定稿。', false, true);
    expect(resumed.first.tools.map((t) => t.function.name)).not.toContain(name);
    expect(resumed.events.some((e) => e.type === 'user_input_requested')).toBeFalse();
    const readOnly = await send(reopened!, '回读时可以提问。', true);
    expect(readOnly.first.tools.map((t) => t.function.name).sort()).toEqual(
      ['read', 'grep', 'find', 'ls', name].sort()
    );
    await reopened!.close();
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
