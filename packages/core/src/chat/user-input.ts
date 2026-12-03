// A live, single-use reply channel. The normal pi tool result carries the user's answer
// back to the model; the two typed events let clients render and replay the decision.
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import type { ChatEvent } from './types.ts';

export const USER_INPUT_TOOL = 'request_user_input';

// Flat Chat Completions requests put tools ahead of the conversation. Keep a previously
// declared question schema there and replay its availability at the original turn boundary.
// This projection goes only to the provider. Pi executes against its live tool set.
function projectQuestionCatalog(messages: AgentMessage[]): AgentMessage[] {
  const projected: AgentMessage[] = [];
  let available = false;
  for (const message of messages) {
    if (message.role !== 'system') {
      projected.push(message);
      continue;
    }
    const added = message.toolsAdded?.some((tool) => tool.name === USER_INPUT_TOOL);
    const removedTools = message.toolsRemoved ?? [];
    const removed = removedTools.some((tool) => tool.name === USER_INPUT_TOOL);
    if (removed) {
      projected.push({
        ...message,
        toolsRemoved: removedTools.filter((tool) => tool.name !== USER_INPUT_TOOL),
      });
    } else {
      projected.push(message);
    }
    if (!added && !removed) continue;
    const next = Boolean(added); // Pi applies removals before additions in the same entry.
    if (next === available) continue;
    available = next;
    projected.push({
      role: 'custom',
      customType: 'tachikoma-question-availability',
      content: available
        ? 'The host has enabled request_user_input. Ask at most one question per user turn.'
        : 'The host has disabled request_user_input. Continue without asking or waiting for an answer.',
      display: false,
      timestamp: message.timestamp,
    });
  }
  return projected;
}

export class UserInput {
  private request?: (
    callId: string,
    question: string,
    options: string[],
    signal?: AbortSignal
  ) => Promise<string>;
  private pending?: { callId: string; finish(answer: string | null): void };

  readonly extension: InlineExtension = {
    name: 'tachikoma-user-input',
    hidden: true,
    factory: (pi) => {
      let usedQuestionCatalog = false;
      pi.on('context_with_system', (event, ctx) => {
        const model = ctx.model;
        if (model?.api !== 'openai-completions') return undefined;
        if (
          model.compat &&
          'supportsMidConvoToolAdditions' in model.compat &&
          model.compat.supportsMidConvoToolAdditions &&
          model.compat.supportsMidConvoSystemMessages
        )
          return undefined;
        usedQuestionCatalog ||= pi.getActiveTools().includes(USER_INPUT_TOOL);
        return usedQuestionCatalog
          ? { messages: projectQuestionCatalog(event.messages) }
          : undefined;
      });
      pi.registerTool({
        name: USER_INPUT_TOOL,
        label: 'Ask the user',
        description:
          'Pause for one consequential decision that the available context cannot settle. Give 2–3 distinct options. The user may write their own answer. Call alone, before taking dependent actions. At most once per user turn.',
        defaultActive: false,
        executionMode: 'sequential',
        parameters: Type.Object({
          question: Type.String({ minLength: 1, maxLength: 500 }),
          options: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
            minItems: 2,
            maxItems: 3,
          }),
        }),
        execute: async (callId, { question, options }, signal) => {
          if (!this.request)
            throw new Error(
              'No more questions this turn. Continue with the available information.'
            );
          const choices = options.map((option) => option.trim());
          if (
            !question.trim() ||
            choices.some((s) => !s) ||
            new Set(choices).size !== choices.length
          )
            throw new Error('Provide a question and distinct, non-empty options.');
          const answer = await this.request(callId, question.trim(), choices, signal);
          return { content: [{ type: 'text', text: answer }], details: {} };
        },
      });
    },
  };

  begin(sessionId: string, turnId: string, emit: (event: ChatEvent) => void): void {
    this.request = (callId, question, options, signal) => {
      delete this.request; // consume before yielding, including multiple calls in one model message
      return new Promise<string>((resolve, reject) => {
        const finish = (answer: string | null) => {
          delete this.pending;
          signal?.removeEventListener('abort', abort);
          emit({
            type: 'user_input_resolved',
            sessionId,
            turnId,
            callId,
            answer,
            timestamp: Date.now(),
          });
          if (answer === null) reject(new DOMException('Question interrupted', 'AbortError'));
          else resolve(answer);
        };
        const abort = () => finish(null);
        this.pending = { callId, finish };
        emit({
          type: 'user_input_requested',
          sessionId,
          turnId,
          callId,
          question,
          options,
          timestamp: Date.now(),
        });
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
    };
  }

  respond(callId: string, answer: string): boolean {
    const text = answer.trim();
    if (!this.pending || this.pending.callId !== callId || !text || text.length > 8000)
      return false;
    this.pending.finish(text);
    return true;
  }

  end(): void {
    delete this.request;
    this.pending?.finish(null);
  }
}
