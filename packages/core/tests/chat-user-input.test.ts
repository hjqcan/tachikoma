import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import { expect, it } from 'bun:test';
import { ChatEngine, type ChatEvent, type ChatSession } from '../src';
import { createFauxHarness, type FauxHarness } from './helpers';

const tool = 'request_user_input';
const question = { question: '谁先发现钥匙？', options: ['守门人', '掌柜'] };
const ask = () => fauxAssistantMessage([fauxToolCall(tool, question)], { stopReason: 'toolUse' });

async function withWriter(run: (session: ChatSession, h: FauxHarness) => Promise<void>) {
  const h = await createFauxHarness();
  try {
    const session = await new ChatEngine(
      {
        dataDir: h.dataDir,
        workDir: h.dataDir,
        memory: false,
        model: { provider: h.faux.provider.id, model: 'chat' },
      },
      { modelRuntime: h.modelRuntime }
    ).createSession();
    try {
      await run(session, h);
    } finally {
      await session.close();
    }
  } finally {
    await h.cleanup();
  }
}

it('blocks until a matching answer, feeds it to pi, and permits only one question in this turn', async () => {
  await withWriter(async (session, h) => {
    const answer = '让两个人同时看见，各自以为对方没发现。';
    let seenByModel = false;
    h.faux.setResponses([
      ask(),
      (context) => {
        seenByModel = context.messages.some(
          (m) => m.role === 'toolResult' && JSON.stringify(m.content).includes(answer)
        );
        return ask();
      },
      fauxAssistantMessage('已按这个走向续写。'),
    ]);
    const events: ChatEvent[] = [];
    for await (const event of session.send('续写', { allowUserInput: true })) {
      events.push(event);
      if (event.type !== 'user_input_requested') continue;
      expect(h.faux.state.callCount).toBe(1);
      expect(event).toMatchObject(question);
      expect(session.respondToUserInput('old-turn', event.callId, answer)).toBeFalse();
      expect(session.respondToUserInput(event.turnId, 'old-call', answer)).toBeFalse();
      expect(session.respondToUserInput(event.turnId, event.callId, '  ')).toBeFalse();
      expect(session.respondToUserInput(event.turnId, event.callId, answer)).toBeTrue();
      expect(session.respondToUserInput(event.turnId, event.callId, 'late reply')).toBeFalse();
    }
    expect(seenByModel).toBeTrue();
    expect(events.filter((e) => e.type === 'user_input_requested')).toHaveLength(1);
    expect(events.find((e) => e.type === 'user_input_resolved')).toMatchObject({ answer });
    expect(events.at(-1)).toMatchObject({ type: 'message_complete', status: 'success' });
    expect(session.activeTools).not.toContain(tool);

    let nextTools: string[] = [];
    h.faux.setResponses([
      (context) => {
        nextTools = (getCurrentTools(context.messages) ?? []).map((t) => t.name);
        return fauxAssistantMessage('直接写。');
      },
    ]);
    expect(await Array.fromAsync(session.send('改一句'))).not.toContainEqual(
      expect.objectContaining({ type: 'user_input_requested' })
    );
    expect(nextTools).toContain('read');
    expect(nextTools).not.toContain(tool);
  });
});

it('aborting an unanswered question unblocks the turn and rejects late replies', async () => {
  await withWriter(async (session, h) => {
    h.faux.setResponses([ask()]);
    const events: ChatEvent[] = [];
    for await (const event of session.send('续写', { allowUserInput: true })) {
      events.push(event);
      if (event.type === 'user_input_requested') {
        await session.abort();
        expect(session.respondToUserInput(event.turnId, event.callId, '迟来的答复')).toBeFalse();
      }
    }
    expect(events.find((e) => e.type === 'user_input_resolved')).toMatchObject({ answer: null });
    expect(events.at(-1)).toMatchObject({ type: 'message_complete', status: 'interrupted' });
    expect(h.faux.state.callCount).toBe(1);
  });
});
