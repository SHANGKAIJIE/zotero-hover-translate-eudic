/**
 * page-bundle.ts —— 页面数据模型（重构核心，单流构建）。
 *
 * 只基于官方 getPageData chars 构建：
 *  - pageText：官方 getTextFromChars 语义（跳过 ignorable，空格由标志展开）
 *  - normalizedText + normalizedToOriginal：匹配用（-\n 连字符特判）
 *  - anchors：非 ignorable 字符渲染锚点（inlineRect 优先）
 *  - words：官方 wordBreakAfter 切词的预分词表（坐标→词 O(W)）
 *
 * 彻底废除旧版 textLayer↔chars 两流计数对齐（seqToPage/alignSafeUntil 等）。
 */

import type {
  CharAnchor,
  PageBundle,
  PdfRect,
  WordChar,
  WordSpan,
} from "./types";
import { fetchPageDataCompact, rawCharToWordChar } from "./pdf-access";
import type { RawChar } from "./pdf-access";

/**
 * 每 reader × 每窗口 × 每页缓存（v0.3.5 加固）：
 *   reader → innerWin → { pageIndex → PageBundleCacheEntry }
 * 双层 key 防御「同 reader 换文档」：文档替换若重建 viewer iframe，
 * innerWin 变化 → 自动落到新缓存；配合 hoverTranslate 的 documentinit
 * 事件清理，双保险覆盖窗口不变的场景。
 */
export async function prewarmPageBundles(
  indexes: number[],
  isCurrent: () => boolean,
  load: (pageIndex: number) => Promise<unknown>,
): Promise<void> {
  for (const pageIndex of indexes) {
    if (!isCurrent()) return;
    try {
      await load(pageIndex);
    } catch {
      // A transient page failure is governed by getPageBundle's own backoff.
    }
  }
}

interface PageBundleCacheEntry {
  promise: Promise<PageBundle | null>;
  settled: boolean;
  /** Failed lookups remain shared until this deadline, then become retryable. */
  retryAfter: number;
}

export const PAGE_BUNDLE_FAILURE_RETRY_MS = 500;
export const PAGE_BUNDLE_CACHE_LIMIT = 12;

/** Current page first, then immediate neighbors for idle prewarming. */
export function pagePrewarmIndexes(
  pageIndex: number,
  pageCount: number,
): number[] {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
    return [];
  }
  return [pageIndex, pageIndex - 1, pageIndex + 1].filter(
    (index) => index >= 0 && index < pageCount,
  );
}

const PAGE_MODEL_WORK_QUANTUM = 256;
const PAGE_MODEL_DEFAULT_QUANTUM_BUDGET = 4;

function drainGenerator<T>(steps: Generator<void, T, void>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

interface PageModelAsyncOptions {
  /** Number of 256-operation quanta between event-loop yields. */
  quantumBudget?: number;
  yieldControl?: () => Promise<void>;
}

async function drainGeneratorAsync<T>(
  steps: Generator<void, T, void>,
  options: PageModelAsyncOptions = {},
): Promise<T> {
  const quantumBudget = Math.max(
    1,
    Math.floor(options.quantumBudget || PAGE_MODEL_DEFAULT_QUANTUM_BUDGET),
  );
  const yieldControl =
    options.yieldControl ??
    (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  let quanta = 0;
  while (true) {
    const step = steps.next();
    if (step.done) return step.value;
    quanta++;
    if (quanta % quantumBudget === 0) await yieldControl();
  }
}

const pageBundleCache = new WeakMap<
  object,
  Map<Window, Map<number, PageBundleCacheEntry>>
>();

/**
 * 页面几何空间索引。字符/锚点按 rect 覆盖的 64px 网格登记，最近邻按网格
 * 逐圈扩张；只有证明圈外对象不可能更近时才停止。相比每次 mousemove 扫描
 * 整页，密集文本页通常只访问命中点附近 1–2 圈。索引随 PageBundle 一起 GC。
 */
interface SpatialEntry<T> {
  value: T;
  rect: PdfRect;
  order: number;
  visitMark: number;
}
interface SpatialIndex<T> {
  cellSize: number;
  cells: Map<string, SpatialEntry<T>[]>;
  overflow: SpatialEntry<T>[];
  minCellX: number;
  maxCellX: number;
  minCellY: number;
  maxCellY: number;
  queryMark: number;
}

const SPATIAL_CELL = 64;
function buildSpatialIndex<T>(
  values: T[],
  getRect: (value: T) => PdfRect | null,
): SpatialIndex<T> {
  return drainGenerator(buildSpatialIndexGenerator(values, getRect));
}

function* buildSpatialIndexGenerator<T>(
  values: T[],
  getRect: (value: T) => PdfRect | null,
): Generator<void, SpatialIndex<T>, void> {
  const index: SpatialIndex<T> = {
    cellSize: SPATIAL_CELL,
    cells: new Map(),
    overflow: [],
    minCellX: Infinity,
    maxCellX: -Infinity,
    minCellY: Infinity,
    maxCellY: -Infinity,
    queryMark: 0,
  };
  for (let order = 0; order < values.length; order++) {
    const value = values[order];
    const rect = getRect(value);
    if (!rect || !rect.every(Number.isFinite)) continue;
    const x0 = Math.floor(Math.min(rect[0], rect[2]) / SPATIAL_CELL);
    const x1 = Math.floor(Math.max(rect[0], rect[2]) / SPATIAL_CELL);
    const y0 = Math.floor(Math.min(rect[1], rect[3]) / SPATIAL_CELL);
    const y1 = Math.floor(Math.max(rect[1], rect[3]) / SPATIAL_CELL);
    const entry: SpatialEntry<T> = { value, rect, order, visitMark: -1 };
    // 异常超大 rect 不展开成数万网格，统一放 overflow，结果仍精确。
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 256) {
      index.overflow.push(entry);
      continue;
    }
    index.minCellX = Math.min(index.minCellX, x0);
    index.maxCellX = Math.max(index.maxCellX, x1);
    index.minCellY = Math.min(index.minCellY, y0);
    index.maxCellY = Math.max(index.maxCellY, y1);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = `${x},${y}`;
        const bucket = index.cells.get(key);
        if (bucket) bucket.push(entry);
        else index.cells.set(key, [entry]);
      }
    }
    if (order > 0 && order % PAGE_MODEL_WORK_QUANTUM === 0) yield;
  }
  return index;
}

function nearestSpatial<T>(
  index: SpatialIndex<T>,
  point: { x: number; y: number },
): T | null {
  const mark = ++index.queryMark;
  let best: SpatialEntry<T> | null = null;
  let bestDist = Infinity;
  const consider = (entry: SpatialEntry<T>) => {
    if (entry.visitMark === mark) return;
    entry.visitMark = mark;
    const d = rectsDist(entry.rect, [point.x, point.y, point.x, point.y]);
    if (d < bestDist || (d === bestDist && best && entry.order < best.order)) {
      best = entry;
      bestDist = d;
    }
  };
  for (const entry of index.overflow) consider(entry);
  if (!index.cells.size) return (best as SpatialEntry<T> | null)?.value ?? null;

  const size = index.cellSize;
  const cx = Math.floor(point.x / size);
  const cy = Math.floor(point.y / size);
  const maxRing =
    Math.max(
      Math.abs(index.minCellX - cx),
      Math.abs(index.maxCellX - cx),
      Math.abs(index.minCellY - cy),
      Math.abs(index.maxCellY - cy),
    ) + 1;
  for (let ring = 0; ring <= maxRing; ring++) {
    for (let x = cx - ring; x <= cx + ring; x++) {
      for (let y = cy - ring; y <= cy + ring; y++) {
        if (ring > 0 && Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== ring)
          continue;
        const bucket = index.cells.get(`${x},${y}`);
        if (bucket) for (const entry of bucket) consider(entry);
      }
    }
    // ring=0 时下界为 0，不会误停；第 r 圈结束后，圈外 rect 的距离
    // 至少为 r*cellSize。达到该下界即可保证最近邻精确。
    if (best && bestDist <= ring * size) {
      return (best as SpatialEntry<T> | null)?.value ?? null;
    }
  }
  return (best as SpatialEntry<T> | null)?.value ?? null;
}

const anchorSpatialCache = new WeakMap<PageBundle, SpatialIndex<number>>();
const charSpatialCache = new WeakMap<PageBundle, SpatialIndex<WordChar>>();

function charHitRect(ch: WordChar): PdfRect | null {
  const r = ch.rect;
  if (!r) return null;
  const fontSize = Math.max(1, ch.fontSize || r[3] - r[1]);
  const tol = Math.max(1, fontSize) * 0.15;
  return [r[0] - tol, r[1] - tol, r[2] + tol, r[3] + tol];
}

/** 与旧 isInGap 完全相同的逐字符容差规则，但以空间索引代替全页扫描。 */
export function hasCharAtPoint(
  bundle: PageBundle,
  px: number,
  py: number,
): boolean {
  let index = charSpatialCache.get(bundle);
  if (!index) {
    index = buildSpatialIndex(bundle.chars, charHitRect);
    charSpatialCache.set(bundle, index);
  }
  const hit = nearestSpatial(index, { x: px, y: py });
  if (!hit) return false;
  // 按含容差的命中矩形求最近项；否则不同字号相邻时可能漏掉实际命中的字。
  const hitRect = charHitRect(hit);
  return !!hitRect && rectsDist(hitRect, [px, py, px, py]) === 0;
}

/** 拉取一页单流数据（官方 getPageData，惰性 + 每 reader 每窗口每页缓存）。 */
export function getPageBundle(
  reader: object,
  innerWin: Window,
  pageIndex: number,
): Promise<PageBundle | null> {
  let winMap = pageBundleCache.get(reader);
  if (!winMap) {
    winMap = new Map();
    pageBundleCache.set(reader, winMap);
  }
  let pageMap = winMap.get(innerWin);
  if (!pageMap) {
    pageMap = new Map();
    winMap.set(innerWin, pageMap);
  }
  const cached = pageMap.get(pageIndex);
  if (
    cached &&
    (!cached.settled ||
      cached.retryAfter === 0 ||
      Date.now() < cached.retryAfter)
  ) {
    // Map insertion order is the per-window LRU order.
    pageMap.delete(pageIndex);
    pageMap.set(pageIndex, cached);
    return cached.promise;
  }

  const promise = (async (): Promise<PageBundle | null> => {
    try {
      const compact = await fetchPageDataCompact(innerWin, pageIndex);
      if (!compact || !compact.chars?.length) return null;
      return drainGeneratorAsync(
        buildRawPageBundleGenerator(
          pageIndex,
          compact.chars,
          compact.viewBox && compact.viewBox.length >= 4
            ? [
                compact.viewBox[0],
                compact.viewBox[1],
                compact.viewBox[2],
                compact.viewBox[3],
              ]
            : null,
        ),
      );
    } catch (e) {
      logBundle(`getPageBundle error: ${String((e as any)?.message || e)}`);
      return null;
    }
  })();

  const entry: PageBundleCacheEntry = {
    promise,
    settled: false,
    retryAfter: 0,
  };
  pageMap.delete(pageIndex);
  pageMap.set(pageIndex, entry);
  trimPageBundleCache(pageMap);
  void promise.then((bundle) => {
    entry.settled = true;
    if (!bundle && pageMap.get(pageIndex) === entry) {
      // Do not turn a not-ready/failed page into a permanent null, but also do
      // not let continuous pointer movement restart the same failed request
      // on every frame. All callers share the settled failure during backoff.
      entry.retryAfter = Date.now() + PAGE_BUNDLE_FAILURE_RETRY_MS;
    }
  });
  return promise;
}

function trimPageBundleCache(pageMap: Map<number, PageBundleCacheEntry>): void {
  while (pageMap.size > PAGE_BUNDLE_CACHE_LIMIT) {
    // Prefer evicting settled pages. If every page is in flight, evict the
    // oldest key without cancelling its shared promise or its existing caller.
    let key = pageMap.keys().next().value as number | undefined;
    for (const [candidate, entry] of pageMap) {
      if (entry.settled) {
        key = candidate;
        break;
      }
    }
    if (key === undefined) break;
    pageMap.delete(key);
  }
}

/** 清除某 reader 的页缓存（文档切换/重建/关闭时调用）。 */
export function clearPageBundleCache(reader: object): void {
  pageBundleCache.delete(reader);
}

function logBundle(msg: string): void {
  try {
    (globalThis as any).Zotero?.debug?.(`[hte-loc] ${msg}`);
  } catch {
    /* ignore */
  }
}

/** 常见拉丁连字（textLayer 与 chars 流可能以单码位输出）。 */
const LIGATURES: Record<string, string> = {
  "\ufb00": "ff",
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
  "\ufb05": "st",
  "\ufb06": "st",
};

/** 归一化 + 偏移回映（移植自 sentence-translator pdf-locator.normalizeWithMap）。 */
export function normalizeWithMap(input: string): {
  text: string;
  map: number[];
} {
  return drainGenerator(normalizeWithMapGenerator(input));
}

function* normalizeWithMapGenerator(
  input: string,
): Generator<void, { text: string; map: number[] }, void> {
  const chars: string[] = [];
  const map: number[] = [];
  let pendingSpaceOffset: number | null = null;
  let index = 0;
  let operations = 0;

  const pushSpace = () => {
    if (pendingSpaceOffset == null) return;
    if (chars.length > 0 && chars[chars.length - 1] !== " ") {
      chars.push(" ");
      map.push(pendingSpaceOffset);
    }
    pendingSpaceOffset = null;
  };

  while (index < input.length) {
    operations++;
    if (operations % PAGE_MODEL_WORK_QUANTUM === 0) yield;
    const hyphenBreakEnd = hyphenBreakEndAt(input, index);
    if (hyphenBreakEnd > index) {
      index = hyphenBreakEnd;
      continue;
    }

    const codePoint = input.codePointAt(index);
    if (codePoint == null) break;
    const rawChar = String.fromCodePoint(codePoint);
    const charLength = rawChar.length;

    if (isZeroWidth(rawChar)) {
      index += charLength;
      continue;
    }

    if (/\s/u.test(rawChar)) {
      if (pendingSpaceOffset == null) pendingSpaceOffset = index;
      index += charLength;
      continue;
    }

    pushSpace();
    for (const char of expandNormalizedChar(rawChar)) {
      if (/\s/u.test(char)) {
        if (pendingSpaceOffset == null) pendingSpaceOffset = index;
      } else {
        chars.push(char);
        map.push(index);
      }
    }
    index += charLength;
  }

  if (chars[chars.length - 1] === " ") {
    chars.pop();
    map.pop();
  }

  return { text: chars.join(""), map };
}

function hyphenBreakEndAt(input: string, index: number): number {
  if (input[index] !== "-") return -1;
  let cursor = index + 1;
  while (cursor < input.length && isHorizontalSpace(input[cursor])) cursor++;
  const newlineEnd = newlineEndAt(input, cursor);
  if (newlineEnd < 0) return -1;
  cursor = newlineEnd;
  while (cursor < input.length && /\s/u.test(input[cursor])) cursor++;
  return cursor;
}

function newlineEndAt(input: string, index: number): number {
  if (input[index] === "\r" && input[index + 1] === "\n") return index + 2;
  if (input[index] === "\r" || input[index] === "\n") return index + 1;
  return -1;
}

function isHorizontalSpace(char: string): boolean {
  return char === " " || char === "\t" || char === "\f" || char === "\v";
}

function expandNormalizedChar(char: string): string[] {
  const expanded = LIGATURES[char] ?? char.normalize("NFKC");
  const lower = expanded.toLowerCase();
  const output: string[] = [];
  for (const normalizedChar of Array.from(lower)) {
    output.push(...Array.from(LIGATURES[normalizedChar] ?? normalizedChar));
  }
  return output;
}

function isZeroWidth(char: string): boolean {
  return (
    char === "\u200b" ||
    char === "\u200c" ||
    char === "\u200d" ||
    char === "\ufeff"
  );
}

/** 页内单词的规范化文本（用于与 A 通道取词比较）。 */
export function normalizeWord(word: string): string {
  return expandNormalizedChar(word).join("").toLowerCase();
}

/**
 * 从 RawChar 数组构建单流 PageBundle。
 * 失败（无 chars / 无有效 anchor）返回 null。
 */
export function buildPageBundle(
  pageIndex: number,
  rawChars: WordChar[],
  viewBox: PdfRect | null,
): PageBundle | null {
  return drainGenerator(buildPageBundleGenerator(pageIndex, rawChars, viewBox));
}

export function buildPageBundleAsync(
  pageIndex: number,
  rawChars: WordChar[],
  viewBox: PdfRect | null,
  options: PageModelAsyncOptions = {},
): Promise<PageBundle | null> {
  return drainGeneratorAsync(
    buildPageBundleGenerator(pageIndex, rawChars, viewBox),
    options,
  );
}

function* buildRawPageBundleGenerator(
  pageIndex: number,
  rawChars: RawChar[],
  viewBox: PdfRect | null,
): Generator<void, PageBundle | null, void> {
  const wordChars: WordChar[] = [];
  for (let i = 0; i < rawChars.length; i++) {
    const ch = rawCharToWordChar(rawChars[i], i);
    if (ch) wordChars.push(ch);
    if (i > 0 && i % PAGE_MODEL_WORK_QUANTUM === 0) yield;
  }
  return yield* buildPageBundleGenerator(pageIndex, wordChars, viewBox);
}

function* buildPageBundleGenerator(
  pageIndex: number,
  rawChars: WordChar[],
  viewBox: PdfRect | null,
): Generator<void, PageBundle | null, void> {
  if (!rawChars.length) return null;

  // 官方字符流通常已有序。分片检测后仅在真正乱序时排序，避免每页
  // 都付出一次 O(N log N) 的防御性排序；过滤无效字符也在同一构建器内分片。
  const ordered = rawChars.slice();
  let needsSort = false;
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i - 1].offset > ordered[i].offset) needsSort = true;
    if (i > 0 && i % PAGE_MODEL_WORK_QUANTUM === 0) yield;
  }
  if (needsSort) ordered.sort((a, b) => a.offset - b.offset);
  const chars: WordChar[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const ch = ordered[i];
    if (typeof ch.c === "string" && ch.c.length > 0) chars.push(ch);
    if (i > 0 && i % PAGE_MODEL_WORK_QUANTUM === 0) yield;
  }

  if (!chars.length) return null;

  let pageText = "";
  const anchors: CharAnchor[] = [];

  for (let charIndex = 0; charIndex < chars.length; charIndex++) {
    const char = chars[charIndex];
    if (!char.ignorable) {
      const start = pageText.length;
      pageText += char.c;
      const end = start + char.c.length;
      const rect = char.inlineRect ?? char.rect;
      anchors.push({
        charIndex: char.offset,
        startOffset: start,
        endOffset: end,
        x: rect[0],
        y: rect[1],
        width: Math.max(0, rect[2] - rect[0]),
        height: Math.max(0, rect[3] - rect[1]),
        lineBreakAfter: !!char.lineBreakAfter,
        paragraphBreakAfter: !!char.paragraphBreakAfter,
        wordBreakAfter: !!char.wordBreakAfter,
      });
      if (char.spaceAfter || char.lineBreakAfter || char.paragraphBreakAfter) {
        pageText += " ";
      }
    }
    if (charIndex > 0 && charIndex % PAGE_MODEL_WORK_QUANTUM === 0) yield;
  }

  if (!pageText || anchors.length === 0) return null;

  const normalized = yield* normalizeWithMapGenerator(pageText);
  const words = yield* buildWordSpansGenerator(anchors, pageText);

  const bundle: PageBundle = {
    pageIndex,
    chars,
    viewBox,
    pageText,
    normalizedText: normalized.text,
    normalizedToOriginal: normalized.map,
    anchors,
    words,
    wordRows: words
      .map((w) => ({
        wordIndex: w.wordIndex,
        cy: (w.rect[1] + w.rect[3]) / 2,
        height: Math.max(1, w.rect[3] - w.rect[1]),
      }))
      .sort((a, b) => a.cy - b.cy || a.wordIndex - b.wordIndex),
  };
  // Precompute both hover-critical indexes during cooperative page loading.
  // WeakMap keys keep their lifetime identical to the bounded PageBundle.
  anchorSpatialCache.set(
    bundle,
    yield* buildSpatialIndexGenerator(
      bundle.anchors.map((_, i) => i),
      (i) => fullAnchorRect(bundle.anchors[i]),
    ),
  );
  charSpatialCache.set(
    bundle,
    yield* buildSpatialIndexGenerator(bundle.chars, charHitRect),
  );
  return bundle;
}

/** 按官方 wordBreakAfter 切词（getClosestWord 的词表）。 */
function* buildWordSpansGenerator(
  anchors: CharAnchor[],
  pageText: string,
): Generator<void, WordSpan[], void> {
  const words: WordSpan[] = [];
  let start = 0;
  const pushWord = (end: number) => {
    const wordAnchors = anchors.slice(start, end + 1);
    if (wordAnchors.length) {
      words.push({
        wordIndex: words.length,
        startAnchor: start,
        endAnchor: end,
        text: wordAnchors
          .map((a) => pageText.slice(a.startOffset, a.endOffset))
          .join(""),
        rect: unionRects(wordAnchors.map(fullAnchorRect)),
      });
    }
    start = end + 1;
  };
  for (let i = 0; i < anchors.length; i++) {
    if (anchors[i].wordBreakAfter) pushWord(i);
    if (i > 0 && i % PAGE_MODEL_WORK_QUANTUM === 0) yield;
  }
  if (start < anchors.length) pushWord(anchors.length - 1);
  return words;
}

/**
 * 官方 getClosestWord 语义复刻（reader.js）：以 wordBreakAfter 切词，
 * 取与 rect（PDF 坐标）距离最近的词。
 */
export function getClosestWord(
  bundle: PageBundle,
  rect: PdfRect,
  pool?: WordSpan[],
): WordSpan | null {
  let best: WordSpan | null = null;
  let bestDistance = Infinity;
  const words = pool ?? bundle.words;
  for (const word of words) {
    const distance = rectsDist(rect, word.rect);
    if (distance < bestDistance) {
      best = word;
      bestDistance = distance;
    }
  }
  return best;
}

/** 取 anchorIndex 所在词（wordBreakAfter 边界）。 */
export function wordContainingAnchor(
  bundle: PageBundle,
  anchorIndex: number,
): WordSpan | null {
  const words = bundle.words;
  if (!Number.isInteger(anchorIndex) || !words.length) return null;
  // words 按 anchor 闭区间连续且有序；找最后一个 startAnchor <= anchorIndex。
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (words[mid].startAnchor <= anchorIndex) lo = mid + 1;
    else hi = mid;
  }
  const word = lo > 0 ? words[lo - 1] : null;
  return word && anchorIndex >= word.startAnchor && anchorIndex <= word.endAnchor
    ? word
    : null;
}

/** 前后 n 词的上下文文本（不含当前词）。返回 [prevN..prev1, next1..nextN] 拼合。 */
export function contextAroundWord(
  bundle: PageBundle,
  word: WordSpan,
  n: number,
): { before: string; after: string } {
  const before: string[] = [];
  const after: string[] = [];
  const indexed = word.wordIndex;
  const idx =
    bundle.words[indexed] === word ? indexed : bundle.words.indexOf(word);
  if (idx >= 0) {
    for (let i = 1; i <= n; i++) {
      const prev = bundle.words[idx - i];
      if (prev) before.unshift(prev.text);
      else break;
    }
    for (let i = 1; i <= n; i++) {
      const next = bundle.words[idx + i];
      if (next) after.push(next.text);
      else break;
    }
  }
  return {
    before: before.join(" ").toLowerCase(),
    after: after.join(" ").toLowerCase(),
  };
}

/** 按 PDF 坐标取最近 anchor（空间索引，结果与全页线性扫描一致）。 */
export function closestAnchorIndex(
  bundle: PageBundle,
  point: { x: number; y: number },
): number | null {
  let index = anchorSpatialCache.get(bundle);
  if (!index) {
    index = buildSpatialIndex(
      bundle.anchors.map((_, i) => i),
      (i) => fullAnchorRect(bundle.anchors[i]),
    );
    anchorSpatialCache.set(bundle, index);
  }
  return nearestSpatial(index, point);
}

/** anchor 完整 rect（inlineRect 已含行高）。 */
export function fullAnchorRect(anchor: CharAnchor): PdfRect {
  return [
    anchor.x,
    anchor.y,
    anchor.x + anchor.width,
    anchor.y + anchor.height,
  ];
}

/** 合并 anchor 范围为多块 PDF rect（按行分组 + 行内合并）。 */
export function rectsForAnchors(
  bundle: PageBundle,
  startAnchor: number,
  endAnchor: number,
): PdfRect[] {
  const parts: Array<{ rect: PdfRect; index: number }> = [];
  for (let i = startAnchor; i <= endAnchor; i++) {
    const anchor = bundle.anchors[i];
    if (anchor) parts.push({ rect: fullAnchorRect(anchor), index: i });
  }
  if (!parts.length) return [];
  return mergeRectParts(parts);
}

interface RectPart {
  rect: PdfRect;
  index: number;
}

function mergeRectParts(parts: RectPart[]): PdfRect[] {
  const LINE_Y_TOLERANCE = 2;
  const rows: Array<{ y: number; parts: RectPart[] }> = [];
  const sorted = parts
    .slice()
    .sort(
      (a, b) =>
        rectMidY(b.rect) - rectMidY(a.rect) ||
        a.rect[0] - b.rect[0] ||
        a.index - b.index,
    );
  for (const part of sorted) {
    const y = rectMidY(part.rect);
    const row = rows.find(
      (candidate) => Math.abs(candidate.y - y) <= LINE_Y_TOLERANCE,
    );
    if (row) row.parts.push(part);
    else rows.push({ y, parts: [part] });
  }

  const rects: PdfRect[] = [];
  for (const row of rows) {
    const rowParts = row.parts
      .slice()
      .sort((a, b) => a.rect[0] - b.rect[0] || a.index - b.index);
    let current: PdfRect | null = null;
    for (const part of rowParts) {
      if (current && shouldMergeInline(current, part.rect)) {
        current = unionRect(current, part.rect);
        continue;
      }
      if (current) rects.push(roundRect(current));
      current = part.rect;
    }
    if (current) rects.push(roundRect(current));
  }
  return rects;
}

function shouldMergeInline(left: PdfRect, right: PdfRect): boolean {
  const gap = right[0] - left[2];
  const height = Math.max(rectHeight(left), rectHeight(right), 1);
  return gap <= Math.max(2, height * 1.5);
}

function unionRects(rects: PdfRect[]): PdfRect {
  return [
    Math.min(...rects.map((r) => r[0])),
    Math.min(...rects.map((r) => r[1])),
    Math.max(...rects.map((r) => r[2])),
    Math.max(...rects.map((r) => r[3])),
  ];
}

function unionRect(a: PdfRect, b: PdfRect): PdfRect {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}

function rectMidY(rect: PdfRect): number {
  return (rect[1] + rect[3]) / 2;
}

function rectHeight(rect: PdfRect): number {
  return Math.abs(rect[3] - rect[1]);
}

function roundRect(rect: PdfRect): PdfRect {
  return rect.map((value) => Number(value.toFixed(3))) as PdfRect;
}

/** 两 rect 欧氏距离（分离时）。 */
export function rectsDist(a: PdfRect, b: PdfRect): number {
  const left = b[2] < a[0];
  const right = a[2] < b[0];
  const bottom = b[3] < a[1];
  const top = a[3] < b[1];

  if (top && left) return Math.hypot(a[0] - b[2], b[1] - a[3]);
  if (left && bottom) return Math.hypot(a[0] - b[2], a[1] - b[3]);
  if (bottom && right) return Math.hypot(a[2] - b[0], a[1] - b[3]);
  if (right && top) return Math.hypot(b[0] - a[2], b[1] - a[3]);
  if (left) return a[0] - b[2];
  if (right) return b[0] - a[2];
  if (bottom) return a[1] - b[3];
  if (top) return b[1] - a[3];
  return 0;
}
