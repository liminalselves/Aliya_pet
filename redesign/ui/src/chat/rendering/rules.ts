/**
 * 正则显示规则：移植 misskey agent-session.message.vue 的 displayContent 行为
 * 与后端 AgentService.normalizeRegexRules 的清洗逻辑。
 * 规则来自 agents/characters/show；只有 targets 命中消息角色且 effects 含 hide
 * 的规则参与展示过滤，aiInvisible 只影响 LLM 上下文。
 */
import type { AgentRegexRule, ChatRole, MskApiCaller } from './types';

/** 编译后正则缓存：避免每条消息重编多达 64 条 RegExp，并过滤明显会导致灾难性回溯的嵌套量词。 */
const MAX_PATTERN_LENGTH = 512;
const REGEX_CACHE_LIMIT = 256;
const compiledRegexCache = new Map<string, RegExp | null>();

function readQuantifier(pattern: string, start: number): { end: number; repeating: boolean; variable: boolean } | null {
  const ch = pattern[start];
  if (ch === '+' || ch === '*') {
    return { end: start + (pattern[start + 1] === '?' ? 2 : 1), repeating: true, variable: true };
  }
  if (ch === '?') {
    return { end: start + (pattern[start + 1] === '?' ? 2 : 1), repeating: false, variable: false };
  }
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(start));
    if (match) {
      const min = Number(match[1]);
      const hasComma = match[0].includes(',');
      const max = hasComma ? (match[2] === '' ? Infinity : Number(match[2])) : min;
      let end = start + match[0].length;
      if (pattern[end] === '?') end++;
      return { end, repeating: max > 1, variable: hasComma && max > min };
    }
  }
  return null;
}

/** 词法扫描检测嵌套重复量词（跳过转义、Unicode 花括号转义与 [...] 字符类，区分定长与变长量词），防止灾难性回溯。 */
function isUnsafeNestedQuantifier(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return true;
  const groupHasRepeat: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const esc = pattern[i + 1];
      if ((esc === 'u' || esc === 'p' || esc === 'P') && pattern[i + 2] === '{') {
        const close = pattern.indexOf('}', i + 3);
        if (close !== -1) {
          i = close;
          continue;
        }
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      groupHasRepeat.push(false);
      if (pattern[i + 1] === '?') {
        const next = pattern[i + 2];
        if (next === ':' || next === '=' || next === '!') {
          i += 2;
        } else if (next === '<') {
          if (pattern[i + 3] === '=' || pattern[i + 3] === '!') {
            i += 3;
          } else {
            const close = pattern.indexOf('>', i + 3);
            if (close !== -1) i = close;
          }
        }
      }
      continue;
    }
    if (ch === ')') {
      const innerHasRepeat = groupHasRepeat.pop() ?? false;
      const quant = readQuantifier(pattern, i + 1);
      if (quant) {
        if (quant.repeating && innerHasRepeat) return true;
        if (groupHasRepeat.length > 0 && (innerHasRepeat || quant.variable)) {
          groupHasRepeat[groupHasRepeat.length - 1] = true;
        }
        i = quant.end - 1;
      } else if (groupHasRepeat.length > 0 && innerHasRepeat) {
        groupHasRepeat[groupHasRepeat.length - 1] = true;
      }
      continue;
    }
    const quant = readQuantifier(pattern, i);
    if (quant) {
      if (quant.variable && groupHasRepeat.length > 0) {
        groupHasRepeat[groupHasRepeat.length - 1] = true;
      }
      i = quant.end - 1;
    }
  }
  return false;
}

function getCompiledRegex(pattern: string): RegExp | null {
  if (compiledRegexCache.has(pattern)) {
    return compiledRegexCache.get(pattern) ?? null;
  }
  let compiled: RegExp | null = null;
  if (!isUnsafeNestedQuantifier(pattern)) {
    try {
      compiled = new RegExp(pattern, 'gu');
    } catch {
      compiled = null;
    }
  }
  if (compiledRegexCache.size >= REGEX_CACHE_LIMIT) {
    const oldest = compiledRegexCache.keys().next().value;
    if (oldest !== undefined) compiledRegexCache.delete(oldest);
  }
  compiledRegexCache.set(pattern, compiled);
  return compiled;
}

/** 与权威端一致：按数组顺序串行替换，flags 固定 'gu'，非法或高危 pattern 静默跳过。 */
export function applyDisplayRules(content: string, rules: ReadonlyArray<AgentRegexRule> | undefined, role: ChatRole): string {
  let result = content ?? '';
  if (!result) return result;
  for (const rule of rules ?? []) {
    if (!rule || typeof rule.pattern !== 'string' || rule.pattern === '') continue;
    if (!rule.targets?.includes(role) || !rule.effects?.includes('hide')) continue;
    const re = getCompiledRegex(rule.pattern);
    if (!re) continue;
    re.lastIndex = 0;
    result = result.replace(re, '');
  }
  return result;
}

function pickStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** 与后端 normalizeRegexRules 一致：缺字段、targets/effects 为空、pattern 编译失败的规则丢弃，最多 64 条。 */
export function normalizeRegexRules(raw: unknown): AgentRegexRule[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentRegexRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const value = item as Record<string, unknown>;
    if (typeof value.id !== 'string' || typeof value.pattern !== 'string' || value.pattern === '') continue;
    const targets = pickStrings(value.targets).filter(v => v === 'user' || v === 'assistant');
    const effects = pickStrings(value.effects).filter(v => v === 'hide' || v === 'aiInvisible');
    if (targets.length === 0 || effects.length === 0) continue;
    if (effects.includes('hide')) {
      if (!getCompiledRegex(value.pattern)) continue;
    } else {
      // 仅作用于 LLM 上下文的 aiInvisible 规则不在客户端执行，只校验语法合法性，避免误过滤。
      try {
        new RegExp(value.pattern, 'gu');
      } catch {
        continue;
      }
    }
    out.push({ id: value.id, pattern: value.pattern, targets, effects });
    if (out.length >= 64) break;
  }
  return out;
}

/** 拉取角色的正则规则（agents/characters/show 始终下发规则内容，与提示词隐私无关）。 */
export async function fetchRegexRules(api: MskApiCaller, characterId: string, signal?: AbortSignal): Promise<AgentRegexRule[]> {
  const data = await api<{ regexRules?: unknown }>('agents/characters/show', { characterId }, signal);
  return normalizeRegexRules(data?.regexRules);
}
