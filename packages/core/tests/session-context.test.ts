import { describe, expect, it } from 'bun:test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { ChatEngine, type ChatEvent } from '../src';
import { createFauxHarness } from './helpers';

async function drain(events: AsyncIterable<ChatEvent>) {
  const result: ChatEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

describe('working context', () => {
  it('uses native usage, clamps route limits, restores a session budget and estimates immediately after compaction', async () => {
    const h = await createFauxHarness({
      tokenSize: { min: 1000, max: 1000 },
      models: [{ id: 'chat', contextWindow: 200_000 }],
    });
    try {
      const model = { provider: h.faux.provider.id, model: 'chat' };
      const engine = new ChatEngine(
        {
          dataDir: h.dataDir,
          model,
          memory: false,
          contextDefaults: {
            fallback: { windowTokens: null, autoCompact: true, thresholdPercent: 90 },
            models: {
              [JSON.stringify([model.provider, model.model])]: {
                windowTokens: 80_000,
                autoCompact: false,
                thresholdPercent: 75,
              },
            },
          },
        },
        { modelRuntime: h.modelRuntime }
      );
      h.faux.setResponses(
        ['first', 'second', 'a concise summary'].map((s) => fauxAssistantMessage(s))
      );
      const first = await engine.createSession({ persistEmpty: true });
      expect(first.getContext()).toMatchObject({
        windowTokens: 80000,
        maxWindow: 80000,
        thresholdTokens: 60000,
        autoCompact: false,
        hasHistory: false,
      });
      expect(() => first.setContextWindow(90000, model)).toThrow();
      first.setContextWindow(5000, model);
      const second = await engine.createSession();
      expect(second.getContext().budget).toBeNull();
      await second.close();
      await first.close();
      const reopened = (await engine.openSession(first.id))!;
      expect(reopened.getContext()).toMatchObject({ windowTokens: 5000, thresholdTokens: 3750 });
      await drain(reopened.send('old dialogue '.repeat(2500)));
      await drain(reopened.send('latest scene '.repeat(1200)));
      expect(reopened.getContext().usedTokens).toBeGreaterThan(0);
      const compacted = await reopened.compact();
      expect(compacted.summary).toContain('concise summary');
      const after = reopened.getContext();
      expect(after.estimated).toBeTrue();
      expect(after.usedTokens).toBeGreaterThan(0);
      expect(after.usedTokens).toBeLessThan(compacted.tokensBefore);
      await reopened.close();
      const resumed = (await engine.openSession(first.id))!;
      expect(resumed.getContext().usedTokens).toBe(after.usedTokens);
      expect(resumed.setContextWindow(null, model)).toMatchObject({
        budget: null,
        windowTokens: 80000,
      });
      await resumed.close();
    } finally {
      await h.cleanup();
    }
  });
  it('applies the working-window threshold in Pi itself and defers a mid-turn adjustment', async () => {
    const h = await createFauxHarness({
      tokenSize: { min: 1000, max: 1000 },
      models: [{ id: 'chat', contextWindow: 200000 }],
    });
    try {
      const model = { provider: h.faux.provider.id, model: 'chat' };
      const engine = new ChatEngine(
        {
          dataDir: h.dataDir,
          model,
          memory: false,
          contextDefaults: {
            fallback: { windowTokens: null, autoCompact: true, thresholdPercent: 80 },
            models: {},
          },
        },
        { modelRuntime: h.modelRuntime }
      );
      const session = await engine.createSession();
      h.faux.setResponses(
        Array.from({ length: 12 }, (_, i) => fauxAssistantMessage('response ' + i))
      );
      const prompt = 'dialogue '.repeat(2300);
      await drain(session.send(prompt));
      let observed = false;
      for await (const event of session.send(prompt)) {
        if (event.type === 'user_message') {
          const snap = session.setContextWindow(8500, model);
          expect(snap).toMatchObject({ pending: true, windowTokens: 200000, budget: 8500 });
          observed = true;
        }
      }
      expect(observed).toBeTrue();
      expect(session.getContext()).toMatchObject({
        pending: false,
        windowTokens: 8500,
        thresholdTokens: 6800,
      });
      const events = await drain(session.send('continue'));
      expect(
        events.some(
          (e) =>
            e.type === 'compaction' &&
            e.reason === 'threshold' &&
            e.phase === 'complete' &&
            !e.error
        )
      ).toBeTrue();
      await session.close();
    } finally {
      await h.cleanup();
    }
  });
});
