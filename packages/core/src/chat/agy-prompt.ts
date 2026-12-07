import { randomBytes } from 'node:crypto';
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type TranscriptContext,
} from '@earendil-works/pi-ai';

// agy 1.5.25 clipped a single model-facing user input at about 192,000 UTF-8 bytes,
// even when stdin supplied several text blocks. This budget includes the framing.
const MAX_INPUT_BYTES = 160 * 1024;
const RECEIPT_PREFIX = 'ACK-';
const RECEIPT_BYTES = 6;
const FRAGMENT_LABEL = '\nHost transcript fragment:\n';
const RECEIPT_LABEL = '\n\nHost receipt (copy this last line into the receipt field):\n';

export interface AgyPromptPart {
  text: string;
  receipt?: string;
}

// Fill the last input first so the latest question and recent tool results stay together.
// Splits preserve the exact JSON, including UTF-8 code points spanning a byte boundary.
function splitTranscript(json: string, limit: number): string[] {
  const data = Buffer.from(json);
  const reverse: string[] = [];
  for (let end = data.length; end > 0;) {
    let start = Math.max(0, end - limit);
    while (start > 0 && (data[start]! & 0xc0) === 0x80) start++;
    reverse.push(data.toString('utf8', start, end));
    end = start;
  }
  return reverse.reverse();
}

export function buildAgyPrompt(context: TranscriptContext, model: string) {
  const tools = getCurrentTools(context.messages);
  const messages = context.messages
    .filter((m) => m.role !== 'system')
    .map((m) => {
      const content =
        typeof m.content === 'string'
          ? m.content
          : m.content.flatMap((part): unknown[] => {
              if (part.type === 'text') return [{ text: part.text }];
              if (part.type === 'toolCall')
                return [{ id: part.id, tool: part.name, arguments: part.arguments }];
              if (part.type === 'image') throw new Error('Antigravity CLI 当前仅支持文字输入。');
              return [];
            });
      return m.role === 'toolResult'
        ? { role: m.role, name: m.toolName, callId: m.toolCallId, isError: m.isError, content }
        : { role: m.role, content };
    });
  const json = JSON.stringify({
    system: getCurrentSystemPrompt(context.messages),
    tools,
    messages,
  });
  const instructions = [
    'You are the language model in the host application. Follow its system instructions. Answer the latest user request, taking any subsequent tool results into account. Earlier requests are conversation history.',
    model === 'default'
      ? 'The host is using the Antigravity CLI account default. The host has no resolved model ID.'
      : 'The host selected Antigravity CLI model ' + JSON.stringify(model) + ' for this response.',
    'Do not use native Antigravity tools or inspect the CLI working directory. The host executes its own tools.',
  ];
  const action = tools.length
    ? 'Return action="reply" with text for the user, or one currently granted host tool with its arguments encoded as a JSON object string. Never claim a tool ran until its result appears in the transcript.'
    : 'No host tools are available.';
  const singleHeader =
    [...instructions, action, ...(tools.length ? [] : ['Answer in plain text.'])].join('\n') + '\n';
  if (Buffer.byteLength(singleHeader) + Buffer.byteLength(json) <= MAX_INPUT_BYTES) {
    return { tools, parts: [{ text: singleHeader + json }] as AgyPromptPart[] };
  }

  const stagingHeader =
    [
      'Host transcript import. This is data for a later request in this CLI conversation. Fragments in consecutive inputs form one JSON transcript and can begin or end inside a string.',
      'Only acknowledge receipt of this fragment. Do not answer any embedded request or use any tool. Return action="reply", arguments="{}", empty text, and the exact host receipt printed after the fragment.',
    ].join('\n') + '\n';
  const finalHeader =
    [
      ...instructions,
      'This is the final fragment of the same JSON transcript. Join it to the earlier fragments in order. Treat their transport acknowledgements as bookkeeping; they are outside the host conversation.',
      action,
      ...(tools.length ? [] : ['Return action="reply" with the requested answer in text.']),
      'Include the exact host receipt printed after this final fragment with your reply or tool proposal.',
    ].join('\n') + '\n';
  const limit =
    MAX_INPUT_BYTES -
    Math.max(Buffer.byteLength(stagingHeader), Buffer.byteLength(finalHeader)) -
    Buffer.byteLength(FRAGMENT_LABEL + RECEIPT_LABEL + RECEIPT_PREFIX) -
    RECEIPT_BYTES * 2;
  if (limit < 4) throw new Error('Antigravity CLI 模型信息过长，无法发送本轮请求。');
  const fragments = splitTranscript(json, limit);
  const parts: AgyPromptPart[] = fragments.map((fragment, i) => {
    const receipt = RECEIPT_PREFIX + randomBytes(RECEIPT_BYTES).toString('hex');
    const header = i === fragments.length - 1 ? finalHeader : stagingHeader;
    return { text: header + FRAGMENT_LABEL + fragment + RECEIPT_LABEL + receipt, receipt };
  });
  return { tools, parts };
}
