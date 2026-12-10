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

/** 粗筛明显嵌套量词（如 (a+)+ / (.*)* / (.+){2,}），防止服务端恶意或错误规则冻死主线程。 */
function isUnsafeNestedQuantifier(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return true;
  // 检测括号组内含重复量词且紧跟外层重复量词的典型灾难回溯形态
  return /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern);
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
    if (!getCompiledRegex(value.pattern)) continue;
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
