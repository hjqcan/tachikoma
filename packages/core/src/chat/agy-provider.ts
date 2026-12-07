import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { buildAgyPrompt, type AgyPromptPart } from './agy-prompt.ts';
import {
  createAssistantMessageEventStream,
  createProvider,
  parseStreamingJson,
  type AssistantMessage,
  type Model,
  type StreamFunction,
  type Usage,
  type JsonObject,
} from '@earendil-works/pi-ai';

export interface AgyCliConfig {
  executable: string;
  models: string[];
}

const provider = 'antigravity-cli';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const responseSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', description: 'reply, or the exact name of one host tool' },
    arguments: {
      type: 'string',
      description: 'JSON object encoded as a string. Use {} for a reply.',
    },
    text: { type: 'string', description: 'The answer to the author, empty for a tool call' },
  },
  required: ['action', 'arguments', 'text'],
};
const receiptSchema = {
  ...responseSchema,
  properties: {
    ...responseSchema.properties,
    receipt: { type: 'string', description: 'The host receipt on the last line of this input' },
  },
  required: [...responseSchema.required, 'receipt'],
};

interface AgyResult {
  status?: string;
  finished_reason?: string;
  conversation_id?: string;
  response?: string;
  structured_output?: unknown;
  usage?: Record<string, unknown>;
  error?: string;
}

interface AgyResponse {
  action: string;
  text?: unknown;
  arguments?: unknown;
  receipt?: unknown;
}

function responseEnvelope(result: AgyResult, structured: boolean): AgyResponse {
  if (!structured) return { action: 'reply', text: result.response };
  const value: unknown = result.structured_output ?? JSON.parse(result.response ?? '');
  if (
    !value ||
    typeof value !== 'object' ||
    !('action' in value) ||
    typeof value.action !== 'string'
  )
    throw new Error('Antigravity CLI 未返回有效的写作结果，请重试。');
  return value as AgyResponse;
}

function failure(detail: string) {
  if (/authenticat|not logged|login|log in|unauthori[sz]ed|credential|sign in|401/i.test(detail))
    return '请在终端运行 agy 完成登录，再回到写作台重试。';
  if (/quota|rate.limit|resource.exhausted|429/i.test(detail))
    return 'Antigravity 账户额度或请求频率已达上限。';
  if (/model.*(unknown|not recognized|not found|invalid|unavailable)|invalid model/i.test(detail))
    return '此模型目前不可用，请在模型连接中刷新 Antigravity 模型。';
  if (/timeout|timed out|deadline exceeded/i.test(detail))
    return 'Antigravity CLI 响应超时，请重试。';
  return 'Antigravity CLI 生成失败，请在终端运行 agy 检查账户和连接。';
}

function cliUsage(raw: Record<string, unknown> = {}): Usage {
  const count = (key: string) =>
    typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? Math.max(0, raw[key]) : 0;
  const input = count('input_tokens'),
    output = count('output_tokens'),
    cacheRead = count('cache_read_tokens');
  const totalTokens = count('total_tokens') || input + output;
  return {
    input: Math.max(0, totalTokens - output - cacheRead),
    output,
    cacheRead,
    cacheWrite: 0,
    reasoning: count('thinking_tokens'),
    totalTokens,
    cost: { ...cost, total: 0 },
  };
}

// A headless invocation computes one Pi response. Pi retains the transcript, book tools,
// permissions and compaction. The CLI receives no write grant, even during "full auto".
async function runCli(
  executable: string,
  model: string,
  parts: AgyPromptPart[],
  structured: boolean,
  signal: AbortSignal | undefined,
  onText: (delta: string) => void
) {
  const cwd = await mkdtemp(join(tmpdir(), 'tachikoma-agy-'));
  try {
    signal?.throwIfAborted();
    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--settings',
      '{"toolPermission":"strict","agentMode":""}',
      '--print-timeout',
      `${parts.length * 10}m`,
    ];
    if (model !== 'default') args.push('--model', model);
    if (structured)
      args.push('--json-schema', JSON.stringify(parts.length > 1 ? receiptSchema : responseSchema));
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        /^(?:HOME|USER|LOGNAME|SHELL|PATH|TMPDIR|TMP|TEMP|LANG|LC_.+|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|XDG_(?:CONFIG_HOME|DATA_HOME|CACHE_HOME|STATE_HOME|RUNTIME_DIR)|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS)$/i.test(
          key
        )
      )
        env[key] = value;
    }
    const child = spawn(executable, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.stdin.on('error', () => {}); // Early CLI exit is reported by close / its result.
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', (err: NodeJS.ErrnoException) =>
        reject(
          new Error(
            err.code === 'ENOENT' || err.code === 'EACCES'
              ? '找不到可执行的 agy。请安装 Antigravity CLI 并在终端完成登录。'
              : '无法启动 Antigravity CLI。'
          )
        )
      );
      child.once('close', resolve);
    });
    void closed.catch(() => {}); // stdout may close after the spawn error.
    const timeout = new AbortController();
    const bound = AbortSignal.any([timeout.signal, ...(signal ? [signal] : [])]);
    const stop = () => child.kill('SIGKILL');
    bound.addEventListener('abort', stop, { once: true });
    let strict = false;
    let result: { envelope: AgyResponse; usage: AgyResult['usage'] } | undefined;
    let nativeConversation: string | undefined;
    let index = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sendPart = () => {
      bound.throwIfAborted();
      clearTimeout(timer);
      timer = setTimeout(
        () => timeout.abort(new Error('Antigravity CLI 响应超时，请重试。')),
        610_000
      );
      timer.unref();
      const line =
        JSON.stringify({ event: 'user', message: { content: parts[index]!.text } }) + '\n';
      if (index === parts.length - 1) child.stdin.end(line);
      else child.stdin.write(line);
    };
    try {
      sendPart();
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.event === 'init') {
          strict = event.init?.permission_mode === 'strict';
          if (!strict)
            throw new Error('当前 agy 未启用逐次工具审批，请更新 Antigravity CLI 后重试。');
        }
        if (
          event.event === 'step_update' &&
          // A paged response becomes visible only after its final receipt is verified.
          parts.length === 1 &&
          event.step_update?.step_type === 'agent_response' &&
          typeof event.step_update.text_delta === 'string'
        )
          onText(event.step_update.text_delta);
        if (event.event === 'result') {
          const next: AgyResult | undefined = event.result;
          // agy can exit 0 with SUCCESS and even a parseable partial reply on its print deadline.
          if (next?.finished_reason === 'print_timeout')
            throw new Error('Antigravity CLI 生成超时，已停止本次请求。已完成的操作已保留，可从当前进度继续。');
          if (next?.status !== 'SUCCESS') throw new Error(failure(String(next?.error ?? stderr)));
          if (!strict) throw new Error('未收到 Antigravity CLI 的权限回执，请更新 agy 后重试。');
          const envelope = responseEnvelope(next, structured);
          const expected = parts[index]!.receipt;
          const final = index === parts.length - 1;
          if (expected) {
            if (
              !next.conversation_id ||
              (nativeConversation && next.conversation_id !== nativeConversation)
            )
              throw new Error(
                'Antigravity CLI 未能在同一会话中收齐对话，本次请求已停止。请在原会话重试。'
              );
            nativeConversation = next.conversation_id;
            if (envelope.receipt !== expected || (!final && envelope.action !== 'reply'))
              throw new Error(
                `Antigravity CLI 未确认完整收到第 ${index + 1}/${parts.length} 段对话，本次请求已停止。请在原会话重试。`
              );
          }
          if (final) result = { envelope, usage: next.usage };
          else {
            index++;
            sendPart();
          }
        }
      }
      const exit = await closed;
      bound.throwIfAborted();
      if (exit === 0 && !result && parts.length > 1)
        throw new Error('Antigravity CLI 在收齐对话前已退出。请在原会话重试。');
      if (exit !== 0 || !result) throw new Error(failure(stderr));
      return result;
    } finally {
      clearTimeout(timer);
      bound.removeEventListener('abort', stop);
      if (child.exitCode === null && child.signalCode === null) stop();
      await closed.catch(() => {});
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function agyProvider(config: AgyCliConfig, windowFor: (id: string) => number) {
  const models: Model<string>[] = config.models.map((id) => ({
    provider,
    id,
    name: id === 'default' ? 'Antigravity 默认模型' : id,
    api: provider,
    baseUrl: '',
    reasoning: false,
    input: ['text'],
    cost,
    contextWindow: windowFor(id),
    maxTokens: 16_384,
  }));
  const stream: StreamFunction = (model, context, options) => {
    const events = createAssistantMessageEventStream();
    const out: AssistantMessage = {
      role: 'assistant',
      provider,
      model: model.id,
      api: provider,
      content: [],
      stopReason: 'stop',
      usage: cliUsage(),
      timestamp: Date.now(),
    };
    void (async () => {
      try {
        const { parts, tools } = buildAgyPrompt(context, model.id);
        const structured = tools.length > 0 || parts.length > 1;
        events.push({ type: 'start', partial: out });
        let raw = '',
          shown = '';
        const append = (value: string) => {
          if (!value.startsWith(shown) || value.length === shown.length) return;
          if (!shown) {
            out.content.push({ type: 'text', text: '' });
            events.push({ type: 'text_start', contentIndex: 0, partial: out });
          }
          const delta = value.slice(shown.length);
          shown = value;
          out.content[0] = { type: 'text', text: shown };
          events.push({ type: 'text_delta', contentIndex: 0, delta, partial: out });
        };
        const result = await runCli(
          config.executable,
          model.id,
          parts,
          structured,
          options?.signal,
          (delta) => {
            raw += delta;
            if (!structured) return append(raw);
            const partial = parseStreamingJson<{ action?: string; text?: string }>(raw);
            if (partial.action === 'reply' && typeof partial.text === 'string')
              append(partial.text);
          }
        );
        out.usage = cliUsage(result.usage);
        const { envelope } = result;
        if (envelope.action === 'reply') {
          if (typeof envelope.text !== 'string' || !envelope.text.trim())
            throw new Error('Antigravity CLI 未返回正文。');
          append(envelope.text);
          out.content[0] = { type: 'text', text: envelope.text };
          events.push({ type: 'text_end', contentIndex: 0, content: envelope.text, partial: out });
        } else {
          if (shown || !tools.some((t) => t.name === envelope.action))
            throw new Error('Antigravity CLI 返回了本回合未提供的工具。');
          if (typeof envelope.arguments !== 'string')
            throw new Error('Antigravity CLI 返回的工具参数无效。');
          const args: unknown = JSON.parse(envelope.arguments);
          if (!args || typeof args !== 'object' || Array.isArray(args))
            throw new Error('Antigravity CLI 返回的工具参数无效。');
          const call = {
            type: 'toolCall' as const,
            id: randomUUID(),
            name: envelope.action,
            arguments: args as JsonObject,
          };
          out.content.push(call);
          out.stopReason = 'toolUse';
          events.push({ type: 'toolcall_start', contentIndex: 0, partial: out });
          events.push({
            type: 'toolcall_delta',
            contentIndex: 0,
            delta: envelope.arguments,
            partial: out,
          });
          events.push({ type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: out });
        }
        events.push({
          type: 'done',
          reason: out.stopReason === 'toolUse' ? 'toolUse' : 'stop',
          message: out,
        });
      } catch (err) {
        out.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
        out.errorMessage =
          out.stopReason === 'aborted'
            ? '已停止 Antigravity CLI。'
            : err instanceof SyntaxError
              ? 'Antigravity CLI 返回的内容格式不完整，请重试。'
              : err instanceof Error
                ? err.message
                : 'Antigravity CLI 生成失败。';
        events.push({ type: 'error', reason: out.stopReason, error: out });
      } finally {
        events.end();
      }
    })();
    return events;
  };
  return createProvider({
    id: provider,
    name: 'Antigravity CLI',
    auth: { apiKey: { name: 'Antigravity CLI', resolve: async () => ({ auth: {} }) } },
    models,
    api: { stream, streamSimple: stream },
  });
}
