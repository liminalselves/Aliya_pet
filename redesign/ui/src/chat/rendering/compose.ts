/**
 * 纯字符串组合：规则过滤 → 心率/表演指令剥离 → 展示分段 → token 扫描 → HTML。
 * 正文走 ../render 的先转义 MFM+Markdown 管线；结构化标签全部经 esc.ts 转义与
 * http(s) 地址白名单校验。生图卡片正文用 \u0000 占位符留给渲染器按状态填充；
 * 表演指令段（整段恰为一个 [[agent_cue]]）在分段播放下渲染为隐藏 cue 页，
 * 由 view 翻页时派发表演，其余路径一律剥离不展示。
 */
import { renderMarkdown } from '../render';
import { escapeAttr, escapeHtml, safeHttpUrl } from './esc';
import { attachmentImageUrl, stickerImageUrl } from './emoji';
import { parseCueSegment, stripCueTokens } from '../performance-manifest';
import { applyDisplayRules } from './rules';
import { splitAgentMessageIntoSegments } from './segments';
import { scanAgentTokens, type DrawSize } from './tokens';
import type { AgentRegexRule, ChatRole, DriveFileLike, CustomEmojiInfo } from './types';

/** 与 Aliya_web 一致：[[heart_rate:min,max]] 是展示指令，不允许泄漏到正文。 */
const HEART_RATE_RE = /\[\[heart_rate:\s*(\d+)\s*,\s*(\d+)\s*\]\]/g;
const HEART_RATE_MAX = 300;

export interface DrawPartInfo {
  index: number;
  size: DrawSize;
  tag: string;
}

export interface ComposedMessage {
  /** 当前快照 HTML（生图卡片正文为 \u0000index\u0000 占位符）。 */
  html: string;
  /** 按出现顺序的生图占位符（index 已跨 segment 连续编号）。 */
  draws: DrawPartInfo[];
  /** 心率指令的最终区间（多次出现时以最后一次为准）。 */
  heartRate?: { min: number; max: number };
  /** 用户消息附图地址（无可展示附图时缺省）。 */
  attachmentUrl?: string;
}

export interface ComposeOptions {
  role: ChatRole;
  stickersEnabled: boolean;
  /** false 时剥离生图标记，不创建卡片或空白分页。 */
  showGeneratedImages?: boolean;
  resolveSticker?: (key: string) => DriveFileLike | undefined;
  resolveEmoji?: (name: string) => CustomEmojiInfo | undefined;
  segmented?: boolean;
  regexRules?: ReadonlyArray<AgentRegexRule>;
  file?: DriveFileLike | null;
}

function clampHeartRate(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(value, HEART_RATE_MAX);
}

function extractHeartRate(text: string): { text: string; range?: { min: number; max: number } } {
  let clean = text;
  let range: { min: number; max: number } | undefined;
  clean = clean.replace(HEART_RATE_RE, (_, a: string, b: string) => {
    let min = clampHeartRate(Number.parseInt(a, 10));
    let max = clampHeartRate(Number.parseInt(b, 10));
    if (min > max) { const t = min; min = max; max = t; }
    range = { min, max };
    return '';
  });
  return { text: clean.trim(), range };
}

function stickerHtml(key: string, file: DriveFileLike | undefined): string {
  const url = stickerImageUrl(file);
  if (!url) return `<span class="msk-sticker-missing">表情包 ${escapeHtml(key)} 不可用</span>`;
  return `<img class="msk-sticker msk-zoom" src="${escapeAttr(safeHttpUrl(url))}" alt="表情包 ${escapeAttr(key)}" title="${escapeAttr(key)}" loading="lazy">`;
}

function emojiHtml(name: string, emoji: CustomEmojiInfo): string {
  return `<img class="msk-emoji-img msk-zoom" src="${escapeAttr(safeHttpUrl(emoji.url))}" alt=":${escapeAttr(name)}:" title=":${escapeAttr(name)}:" loading="lazy">`;
}

function drawCardHtml(info: DrawPartInfo): string {
  const tag = info.tag ? ` <span class="msk-draw-tag">${escapeHtml(info.tag)}</span>` : '';
  return `<div class="msk-draw-card" data-msk-draw="${info.index}">`
    + `<div class="msk-draw-head"><span class="msk-draw-title">配图</span>${tag}</div>`
    + `<div class="msk-draw-body" data-msk-draw-body="${info.index}">\u0000${info.index}\u0000</div>`
    + `</div>`;
}

/** 组合一条消息的展示 HTML；生图状态由渲染器填充占位符。 */
export function composeMessage(text: string, options: ComposeOptions): ComposedMessage {
  const role = options.role;
  // 1. 正则显示规则（只应用 hide）
  let content = applyDisplayRules(text, options.regexRules, role);
  // 2. 心率指令剥离
  const hr = extractHeartRate(content);
  content = hr.text;
  // 3. 展示分段（仅 assistant 且会话开启分段输出）；表情名须真实存在才切分，避免 12:30:45 被拆散；
  //    角色表情包不渲染时也不切分，记号随原文留在行内
  const segments = role === 'assistant' && options.segmented === true
    ? splitAgentMessageIntoSegments(content, name => options.resolveEmoji?.(name) !== undefined, () => options.stickersEnabled)
    : [content];

  const draws: DrawPartInfo[] = [];
  let drawOffset = 0;
  const segmentHtml: string[] = [];
  /** 段产物与是否为表演指令页：首条指令若不在最前，播放前提前到页首（见下方归一说明）。 */
  const produced: { html: string; isCue: boolean }[] = [];
  for (const segment of segments) {
    // 整段恰为一个表演指令 → 隐藏 cue 页（仅分段播放；view 翻到该页时派发表演）
    const cue = role === 'assistant' && options.segmented === true ? parseCueSegment(segment) : null;
    if (cue) {
      const attrs = `${cue.expression ? ` data-express="${escapeAttr(cue.expression)}"` : ''}${cue.action ? ` data-play="${escapeAttr(cue.action)}"` : ''}`;
      produced.push({ html: `<div class="msk-segment msk-cue"${attrs}></div>`, isCue: true });
      continue;
    }
    // 行内残留指令剥离（AI 偶尔不守「独占一行」；记录屏整条也走这里清掉全部指令）
    const clean = stripCueTokens(segment);
    if (clean === '') continue;
    const parts = scanAgentTokens(clean, {
      role,
      stickersEnabled: options.stickersEnabled && role === 'assistant',
      resolveEmoji: options.resolveEmoji,
      drawEnabled: role === 'assistant',
      drawIndexOffset: drawOffset,
    });
    let html = '';
    let hasDraw = false;
    for (const part of parts) {
      if (part.type === 'text') {
        html += renderMarkdown(clean.slice(part.start, part.end));
      } else if (part.type === 'sticker') {
        html += stickerHtml(part.key, options.resolveSticker?.(part.key));
      } else if (part.type === 'emoji') {
        const emoji = options.resolveEmoji?.(part.name);
        if (emoji?.url) html += emojiHtml(part.name, emoji);
        else html += renderMarkdown(clean.slice(part.start, part.end));
      } else if (options.showGeneratedImages !== false) {
        hasDraw = true;
        draws.push({ index: part.index, size: part.size, tag: part.tag });
        html += drawCardHtml({ index: part.index, size: part.size, tag: part.tag });
      }
    }
    drawOffset = draws.length;
    const mediaPage = options.segmented === true && parts.length === 1 && (parts[0]!.type === 'sticker' || parts[0]!.type === 'emoji');
    const pageClass = mediaPage ? ' msk-segment-media' : hasDraw && parts.length === 1 ? ' msk-segment-draw' : '';
    if (html !== '') produced.push({ html: `<div class="msk-segment${pageClass}">${html}</div>`, isCue: false });
  }
  // 开场归一：模型常让第一条指令落在开场白之后（开口时角色素颜）。只把首条指令
  // 提前到页首——表情是持续语义，提前只是让它多覆盖开场白，其原配对段落依然被
  // 覆盖到下一条指令为止，不产生错位；也不做链式交换（模型两种输出格式摇摆，
  // 链式交换会把已正确的「指令→段落」整体错开一段）。
  const firstCue = produced.findIndex(p => p.isCue);
  if (firstCue > 0) {
    const [cue] = produced.splice(firstCue, 1);
    produced.unshift(cue);
  }
  segmentHtml.push(...produced.map(p => p.html));

  const attachmentUrl = role === 'user' ? attachmentImageUrl(options.file) : null;
  const attachment = attachmentUrl
    ? `<div class="msk-attachment"><img class="msk-attachment-img msk-zoom" src="${escapeAttr(safeHttpUrl(attachmentUrl))}" alt="附图" loading="lazy"></div>`
    : '';

  return {
    html: attachment + segmentHtml.join(''),
    draws,
    heartRate: hr.range,
    attachmentUrl: attachmentUrl ?? undefined,
  };
}
