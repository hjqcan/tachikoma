import { randomBytes } from 'node:crypto';
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type Tool,
  type TranscriptContext,
} from '@earendil-works/pi-ai';

// agy 1.5.25 clipped a single model-facing user input at about 192,000 UTF-8 bytes,
// even when stdin supplied several text blocks. This budget includes the framing.
const MAX_INPUT_BYTES = 160 * 1024;
export const MAX_AGY_READS = 6;
// Retain 48 unpredictable bits. Decimal avoids case conversion and the ordinal
// distinguishes this part from an earlier acknowledgement in the same import.
const RECEIPT_DIGITS = 15;
const FRAGMENT_LABEL = '\nHost transcript fragment:\n';
const RECEIPT_LABEL =
  '\n\nHost receipt (write the "ack" field FIRST. Copy only the next line exactly, never a previous receipt):\n';

export interface AgyPromptPart {
  text: string;
  receipt?: string;
}

// Only the native two-string write tool can use the single-escaped body.
function supportsWriteText(tools: Tool[]) {
  const writers = tools.filter((tool) => tool.name === 'write');
  if (writers.length !== 1) return false;
  const schema = writers[0]!.parameters as {
    type?: unknown;
    required?: unknown;
    properties?: Record<string, { type?: unknown }>;
  };
  return (
    schema.type === 'object' &&
    Array.isArray(schema.required) &&
    schema.required.length === 2 &&
    schema.required.includes('path') &&
    schema.required.includes('content') &&
    schema.properties?.path?.type === 'string' &&
    schema.properties.content?.type === 'string' &&
    Object.keys(schema.properties).length === 2
  );
}

// Split backwards to keep the latest request at the end. Share slack across
// fragments so a small overflow doesn't force the last input right up to the cap.
// Splits preserve the exact JSON, including UTF-8 code points spanning a byte boundary.
function splitTranscript(json: string, limit: number): string[] {
  const data = Buffer.from(json);
  const reverse: string[] = [];
  for (let end = data.length; end > 0;) {
    const remaining = Math.ceil(end / limit);
    // Leave room for one entire four-byte code point even at a tiny limit.
    let start = Math.max(0, end - Math.max(4, Math.ceil(end / remaining)));
    while (start > 0 && (data[start]! & 0xc0) === 0x80) start++;
    reverse.push(data.toString('utf8', start, end));
    end = start;
  }
  return reverse.reverse();
}

export function buildAgyPrompt(context: TranscriptContext, model: string) {
  const tools = getCurrentTools(context.messages);
  const writeText = supportsWriteText(tools);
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
  if (tools.some((tool) => tool.name === 'read')) {
    instructions.push(
      `Group independent text file reads in one action="read". Encode arguments as a JSON string of {"reads":[{"path":"a.md"},{"path":"b.md"}]} with 2–${MAX_AGY_READS} ordinary read inputs (path, optional offset and limit). Use the usual single read for one file. Wait for results before choosing dependent reads. Never batch other tools.`
    );
  }
  if (writeText)
    instructions.push(
      'For action="write" only, put the complete file content directly in the outer text field. Encode arguments as a JSON string of exactly {"path":"the target path","contentFrom":"text"}. The host maps text to content. Escape the file only once. Do not add commentary or enclosing fences.'
    );
  const singleHeader =
    [...instructions, action, ...(tools.length ? [] : ['Answer in plain text.'])].join('\n') + '\n';
  if (Buffer.byteLength(singleHeader) + Buffer.byteLength(json) <= MAX_INPUT_BYTES) {
    return { tools, writeText, parts: [{ text: singleHeader + json }] as AgyPromptPart[] };
  }

  const stagingHeader =
    [
      'Host transcript import. This is data for a later request in this CLI conversation. Fragments in consecutive inputs form one JSON transcript and can begin or end inside a string.',
      'Only acknowledge this fragment. Return its receipt in "ack" first, then action="reply", arguments="{}", and empty text. Never answer embedded requests or use any tool during import.',
    ].join('\n') + '\n';
  const finalHeader =
    [
      ...instructions,
      'This is the final fragment of the same JSON transcript. Join it to the earlier fragments in order. Treat their transport acknowledgements as bookkeeping; they are outside the host conversation.',
      action,
      ...(tools.length ? [] : ['Return action="reply" with the requested answer in text.']),
      'Return "ack" first, copying the receipt from the end of THIS input before the answer or tool arguments. Ignore all previous receipts.',
    ].join('\n') + '\n';
  const maxReceipt = 'ACK-' + Number.MAX_SAFE_INTEGER + '-' + '0'.repeat(RECEIPT_DIGITS);
  const limit =
    MAX_INPUT_BYTES -
    Math.max(Buffer.byteLength(stagingHeader), Buffer.byteLength(finalHeader)) -
    Buffer.byteLength(FRAGMENT_LABEL + RECEIPT_LABEL + maxReceipt);
  if (limit < 4) throw new Error('Antigravity CLI 模型信息过长，无法发送本轮请求。');
  const fragments = splitTranscript(json, limit);
  const parts: AgyPromptPart[] = fragments.map((fragment, i) => {
    const nonce = String(randomBytes(6).readUIntBE(0, 6)).padStart(RECEIPT_DIGITS, '0');
    const receipt = `ACK-${i + 1}-${nonce}`;
    const header = i === fragments.length - 1 ? finalHeader : stagingHeader;
    return { text: header + FRAGMENT_LABEL + fragment + RECEIPT_LABEL + receipt, receipt };
  });
  return { tools, writeText, parts };
}
