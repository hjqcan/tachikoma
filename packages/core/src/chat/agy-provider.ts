import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { buildAgyPrompt, MAX_AGY_READS, type AgyPromptPart } from './agy-prompt.ts';
import { agyObject, invalidOutput } from './agy-output.ts';
import type { ChatModelProgressEvent } from './types.ts';
import {
  createAssistantMessageEventStream,
  createProvider,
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
const START_TIMEOUT = 60_000;
const PART_TIMEOUT = 610_000;
const EXIT_TIMEOUT = 15_000;

// Only these locally constructed observations may cross the turn boundary.
// Never forward a CLI payload or the unverified fields inside a step_update.
class AgyProgress {
  constructor(
    readonly phase: ChatModelProgressEvent['phase'],
    readonly part: number,
    readonly parts: number,
    readonly characters?: number
  ) {}
}

export function withAgyProgress(stream: StreamFn, emit: (progress: AgyProgress) => void): StreamFn {
  return (model, context, options) => {
    if (model.provider !== provider) return stream(model, context, options);
    return stream(model, context, {
      ...options,
      onProviderStreamEvent(data, source) {
        if (data instanceof AgyProgress) emit(data);
        return options?.onProviderStreamEvent?.(data, source);
      },
    });
  };
}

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
    // agy can sort properties alphabetically. "ack" precedes even "action".
    // The expected value stays at the end of stdin so a clipped input cannot
    // recover it from a schema enum.
    ack: {
      type: 'string',
      description:
        'First field. Copy the last line of this input verbatim before generating any other field.',
    },
    ...responseSchema.properties,
  },
  required: ['ack', ...responseSchema.required],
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

interface AgyEvent {
  event?: string;
  init?: { permission_mode?: string };
  step_update?: { step_type?: string; text_delta?: string };
  result?: AgyResult;
}

interface AgyResponse {
  action: string;
  text?: unknown;
  arguments?: unknown;
  ack?: unknown;
}

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// These names are reserved for workspace tools. Only expand their transport
// envelopes after normal exit. Pi validates, guards and records each native call.
function toolInputs(
  { action, arguments: encoded, text }: AgyResponse,
  writeText: boolean,
  part: string
): JsonObject[] {
  const args = agyObject(encoded, '工具参数', part);
  if (action === 'write' && (writeText || Object.hasOwn(args, 'contentFrom'))) {
    const fromText = Object.hasOwn(args, 'contentFrom');
    const content = fromText ? text : args.content;
    if (
      Object.keys(args).length !== 2 ||
      typeof args.path !== 'string' ||
      !args.path.trim() ||
      /[\uD800-\uDFFF]/u.test(args.path) ||
      (fromText ? !writeText || args.contentFrom !== 'text' : text !== '') ||
      typeof content !== 'string' ||
      !content.trim() ||
      /[\uD800-\uDFFF]/u.test(content)
    )
      throw invalidOutput(part, '写入路径或正文缺失，或存在冲突字段');
    return [{ path: args.path, content }];
  }
  if (text !== '') throw invalidOutput(part, '工具请求混入了回复正文');
  if (action !== 'read' || !Object.hasOwn(args, 'reads')) return [args];
  const { reads } = args;
  if (
    Object.keys(args).length !== 1 ||
    !Array.isArray(reads) ||
    reads.length < 2 ||
    reads.length > MAX_AGY_READS ||
    !reads.every(
      (input) =>
        isObject(input) &&
        typeof input.path === 'string' &&
        input.path.trim() &&
        Object.keys(input).every((key) => key === 'path' || key === 'offset' || key === 'limit') &&
        [input.offset, input.limit].every(
          (n) => n === undefined || (typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
        )
    )
  )
    throw new Error('Antigravity CLI 返回的批量读取参数无效。');
  return reads;
}

function responseEnvelope(result: AgyResult, structured: boolean, part: string): AgyResponse {
  if (!structured) return { action: 'reply', text: result.response };
  // The raw display response need not mirror the schema result. Never fall
  // back to it to rescue a damaged structured response.
  const value =
    result.structured_output == null
      ? agyObject(result.response, '最终回复', part)
      : agyObject(result.structured_output, '结构化回复', part);
  const fields = part ? receiptSchema.required : responseSchema.required;
  if (
    typeof value.action !== 'string' ||
    !value.action ||
    !Object.hasOwn(value, 'arguments') ||
    typeof value.text !== 'string' ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    throw invalidOutput(part, '回复字段缺失或冲突');
  return { action: value.action, text: value.text, arguments: value.arguments, ack: value.ack };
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
  writeText: boolean,
  signal: AbortSignal | undefined,
  report: (progress: AgyProgress) => void | Promise<void>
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
    if (structured) {
      const schema = parts.length > 1 ? receiptSchema : responseSchema;
      args.push(
        '--json-schema',
        JSON.stringify(
          writeText
            ? {
                ...schema,
                properties: {
                  ...schema.properties,
                  text: {
                    type: 'string',
                    description:
                      'Answer for reply, entire file for write with contentFrom="text", empty for other tools.',
                  },
                },
              }
            : schema
        )
      );
    }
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
    const segment = () => (parts.length > 1 ? `第 ${index + 1}/${parts.length} 段，` : '');
    let characters = 0;
    let nextReport = 1;
    let deadline = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const progress = (phase: AgyProgress['phase']) =>
      report(
        new AgyProgress(
          phase,
          index + 1,
          parts.length,
          phase === 'receiving' ? characters : undefined
        )
      );
    function timeoutMessage(cli: boolean) {
      const stage = !strict
        ? '未收到启动回执'
        : result
          ? '已收到结果，进程未退出'
          : index < parts.length - 1
            ? '未收到完整的分段确认'
            : characters
              ? '已收到部分回复，未收到完整结果'
              : '尚未收到回复';
      const cause = cli ? 'Antigravity CLI 生成超时' : '等待 Antigravity CLI 超时';
      return `${cause}（${segment()}${stage}）。本次请求已停止，已完成的操作保留。`;
    }
    function arm(limit: number) {
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(new Error(timeoutMessage(false))), limit);
      timer.unref();
    }
    const sendPart = () => {
      bound.throwIfAborted();
      characters = 0;
      nextReport = 1;
      deadline = Date.now() + PART_TIMEOUT;
      arm(strict ? PART_TIMEOUT : START_TIMEOUT);
      const line =
        JSON.stringify({ event: 'user', message: { content: parts[index]!.text } }) + '\n';
      if (index === parts.length - 1) child.stdin.end(line);
      else child.stdin.write(line);
      return progress(strict ? 'waiting' : 'starting');
    };
    try {
      await sendPart();
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        bound.throwIfAborted();
        if (!line.trim()) continue;
        const event: AgyEvent = agyObject(line, '事件行', segment());
        if (typeof event.event !== 'string') throw invalidOutput(segment(), '事件类型缺失');
        if (event.event === 'init') {
          if (event.init?.permission_mode !== 'strict')
            throw new Error('当前 agy 未启用逐次工具审批，请更新 Antigravity CLI 后重试。');
          if (!strict) {
            strict = true;
            arm(deadline - Date.now());
            await progress('waiting');
          }
        }
        if (
          strict &&
          !result &&
          event.event === 'step_update' &&
          event.step_update?.step_type === 'agent_response' &&
          typeof event.step_update.text_delta === 'string'
        ) {
          characters += event.step_update.text_delta.length;
          if (characters >= nextReport) {
            await progress('receiving');
            nextReport = Math.max(256, characters * 2);
          }
        }
        if (event.event === 'result') {
          if (result)
            throw new Error('Antigravity CLI 重复返回了末段结果，本次请求已停止。请在原会话重试。');
          const next: AgyResult | undefined = event.result;
          if (typeof next?.status !== 'string') throw invalidOutput(segment(), '结果状态缺失');
          // agy can exit 0 with SUCCESS and even a parseable partial reply on its print deadline.
          if (next.finished_reason === 'print_timeout') throw new Error(timeoutMessage(true));
          if (next.status !== 'SUCCESS') throw new Error(failure(String(next.error ?? stderr)));
          if (
            /^(?:length|max_tokens|output_limit|aborted|cancelled|canceled)$/i.test(
              next.finished_reason ?? ''
            )
          )
            throw invalidOutput(segment(), '搭档报告输出提前结束');
          if (!strict) throw new Error('未收到 Antigravity CLI 的权限回执，请更新 agy 后重试。');
          const envelope = responseEnvelope(next, structured, segment());
          const expected = parts[index]!.receipt;
          const final = index === parts.length - 1;
          if (expected) {
            if (
              typeof next.conversation_id !== 'string' ||
              !next.conversation_id.trim() ||
              (nativeConversation && next.conversation_id !== nativeConversation)
            )
              throw new Error(
                'Antigravity CLI 未能在同一会话中收齐对话，本次请求已停止。请在原会话重试。'
              );
            nativeConversation = next.conversation_id;
            if (envelope.ack !== expected || (!final && envelope.action !== 'reply')) {
              const receipt = envelope.ack;
              const detail =
                receipt === expected
                  ? '中间段提前请求了操作'
                  : receipt == null || (typeof receipt === 'string' && !receipt.trim())
                    ? '回执为空'
                    : parts[index - 1]?.receipt === receipt
                      ? '沿用了前一段的回执'
                      : '回执与本段不符';
              throw new Error(
                `Antigravity CLI 未确认完整收到第 ${index + 1}/${parts.length} 段对话（${detail}），本次请求已停止。请在原会话重试。`
              );
            }
          }
          if (
            structured &&
            envelope.action === 'reply' &&
            envelope.arguments !== '' &&
            Object.keys(agyObject(envelope.arguments, '工具参数', segment())).length
          )
            throw invalidOutput(segment(), '普通回复含有工具参数');
          if (final) {
            result = { envelope, usage: next.usage };
            arm(Math.min(EXIT_TIMEOUT, deadline - Date.now()));
            await progress('closing');
          } else {
            index++;
            await sendPart();
          }
        }
      }
      const exit = await closed;
      bound.throwIfAborted();
      if (exit === 0 && !result && parts.length > 1)
        throw new Error('Antigravity CLI 在收齐对话前已退出。请在原会话重试。');
      if (exit !== 0 || !result) throw new Error(failure(stderr));
      return { ...result, part: segment() };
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
        const { parts, tools, writeText } = buildAgyPrompt(context, model.id);
        const structured = tools.length > 0 || parts.length > 1;
        events.push({ type: 'start', partial: out });
        const result = await runCli(
          config.executable,
          model.id,
          parts,
          structured,
          writeText,
          options?.signal,
          (progress) => options?.onProviderStreamEvent?.(progress, model)
        );
        out.usage = cliUsage(result.usage);
        const { envelope } = result;
        if (envelope.action === 'reply') {
          if (typeof envelope.text !== 'string' || !envelope.text.trim())
            throw new Error('Antigravity CLI 未返回正文。');
          // A valid-looking reply delta can be followed by print_timeout or a nonzero exit.
          events.push({ type: 'text_start', contentIndex: 0, partial: out });
          out.content[0] = { type: 'text', text: envelope.text };
          events.push({ type: 'text_delta', contentIndex: 0, delta: envelope.text, partial: out });
          events.push({ type: 'text_end', contentIndex: 0, content: envelope.text, partial: out });
        } else {
          if (!tools.some((t) => t.name === envelope.action))
            throw new Error('Antigravity CLI 返回了本回合未提供的工具。');
          const inputs = toolInputs(envelope, writeText, result.part);
          out.stopReason = 'toolUse';
          for (const [contentIndex, input] of inputs.entries()) {
            const call = {
              type: 'toolCall' as const,
              id: randomUUID(),
              name: envelope.action,
              arguments: input,
            };
            out.content.push(call);
            events.push({ type: 'toolcall_start', contentIndex, partial: out });
            events.push({
              type: 'toolcall_delta',
              contentIndex,
              delta: JSON.stringify(input),
              partial: out,
            });
            events.push({ type: 'toolcall_end', contentIndex, toolCall: call, partial: out });
          }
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
