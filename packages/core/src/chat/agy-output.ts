import type { JsonObject } from '@earendil-works/pi-ai';

type Layer = '事件行' | '结构化回复' | '最终回复' | '工具参数';

export function invalidOutput(part: string, reason: string) {
  return new Error('Antigravity CLI 返回格式异常（' + part + reason + '）。本次操作已停止。');
}

// JSON.parse keeps the last duplicate key. Only scan after a successful parse,
// when quote boundaries and escapes are known to be syntactically valid.
function hasDuplicateKey(json: string) {
  const objects: Set<string>[] = [];
  for (const token of json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/gu)) {
    if (token[0] === '{') objects.push(new Set());
    else if (token[0] === '}') objects.pop();
    else if (token[1]) {
      const key = JSON.parse(token[0].slice(0, -token[1].length)) as string;
      const keys = objects.at(-1)!;
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

function parse(json: string, layer: Layer, part: string): unknown {
  if (!json) throw invalidOutput(part, layer + '为空');
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // A parser exception can quote arbitrary manuscript or account data.
    throw invalidOutput(part, layer + '无法完整解析');
  }
  if (hasDuplicateKey(json)) throw invalidOutput(part, layer + '存在重复字段');
  return value;
}

// Accept only a whole object. A model response may be a single JSON code
// block or a JSON-encoded string. Never extract a substring or repair a prefix.
export function agyObject(value: unknown, layer: Layer, part: string): JsonObject {
  if (typeof value === 'string') {
    const source = value.trim();
    const fenced =
      layer === '事件行' ? null : /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(source);
    value = parse(fenced?.[1] ?? source, layer, part);
    if (layer !== '事件行' && typeof value === 'string') value = parse(value.trim(), layer, part);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw invalidOutput(part, layer + (value == null ? '缺失' : '不是单一对象'));
  return value as JsonObject;
}
