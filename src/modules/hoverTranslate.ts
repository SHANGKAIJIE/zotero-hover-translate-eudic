/**
 * Hover translate module.
 *
 * Responsibilities:
 *  - Attach mousemove listeners to each PDF reader's inner (pdf.js) window.
 *  - After the configured delay, extract the English word under the cursor.
 *  - Reuse `Zotero.PDFTranslate.api.translate` for translation (engine + keys).
 *  - Show a lightweight popup styled to follow Translate for Zotero.
 *  - Optionally highlight the matched word (non-destructive overlay).
 *  - Inject a "+生词本" button when the source is a single English word.
 *
 * Conflict handling:
 *  - If text is selected in the reader (disableOnSelection), hover is paused
 *    and any open hover popup + highlight is cleared. This naturally yields
 *    to Translate for Zotero's native selection popup.
 */
import { config } from "../../package.json";
import { getPref } from "../utils/prefs";
import { getString } from "../utils/locale";
import { waitFor } from "../utils/wait";
import {
  getAllReaders,
  getReaderByTabID,
  getReaderInnerWindow,
  getSDTViewWindows,
} from "../utils/window";
import {
  wordRangeAtOffset,
  snapWordAtOffset,
  isSingleEnglishWord,
  expandLigatures,
  isWordChar,
} from "./util";
import { toLemma } from "./lemmatize";
import { createEudicClientFromPrefs } from "./eudic";
import { createMaimemoClientFromPrefs } from "./maimemo";
import { createShanbayClientFromPrefs } from "./shanbay";
import { addWord as addWordToLocal } from "./localWordbook";
import {
  addWordToNote as addWordToZoteroNote,
  getNoteTitle,
} from "./zoteroNote";
import { setActiveAddBtn, installAddWordShortcut } from "./addWordShortcut";
import { hasWordbookStorage } from "./wordbookStorage";
import {
  setActivePron,
  installPronunciationShortcut,
  playAudio,
  stopAudio,
  buildTtsFallbackUrls,
  setPronPlaying,
} from "./pronunciation";
import {
  locateWord,
  findPageIndexFromRange,
  pdfRectsToViewport,
  wordAnchorFromLocated,
  isInGap,
  rangeViewportRects,
  isLocateCancelled,
  type LocatedWord,
  type ViewportRect,
} from "../locate/word-locator";
import {
  beginHighlightSession,
  invalidateHighlightSession,
} from "./highlightSession";
import {
  clearTrackedHighlightElements,
  finishHighlightFallbackSweep,
  trackHighlightElement,
} from "./highlightElements";
import { getPdfViewerApp } from "../locate/pdf-access";
import {
  clearPageBundleCache,
  getPageBundle,
  pagePrewarmIndexes,
  prewarmPageBundles,
} from "../locate/page-bundle";
import { finishPopupRequest } from "./popupRequestState";
import {
  hasExternalHighlightMutation,
  mutationsContainIframe,
} from "./domMutations";
import { clearWordMiss, readWordMiss, writeWordMiss } from "./wordMissCache";

const HIGHLIGHT_OVERLAY_ID = `${config.addonRef}-highlight-overlay`;
const HIGHLIGHT_CLASS = `${config.addonRef}-highlight`;
const POPUP_ID = `${config.addonRef}-hover-popup`;
// 双弹窗(2026-08-23):完整模式的字典释义独立弹窗
const DICT_POPUP_ID = `${config.addonRef}-hover-dict-popup`;
const STYLE_INJECTED_FLAG = `${config.addonRef}-style-injected`;

/**
 * v0.3.5:「+生词本」按钮图标（用户提供 SVG 加号，v0.3.5 加粗——条宽
 * 由 85 加大到 128，圆角 64，与发音图标线条感一致；fill=currentColor
 * 跟随按钮颜色 --hte-raw，16px + pointer-events:none）。
 */
const PLUS_ICON_SVG = `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" style="width:16px;height:16px;fill:currentColor;pointer-events:none"><path d="M128 512a64 64 0 0 1 64-64h640a64 64 0 0 1 64 64 64 64 0 0 1-64 64H192a64 64 0 0 1-64-64zM512 128a64 64 0 0 1 64 64v640a64 64 0 0 1-64 64 64 64 0 0 1-64-64V192a64 64 0 0 1 64-64z" /></svg>`;

// 加载中动画（处理中状态，Sam Herbert spinner，描边跟随按钮 currentColor 灰色）
const LOADING_ICON_SVG = `<!--By Sam Herbert (@sherb), for everyone. More @ http://goo.gl/7AJzbL--><svg viewBox="0 0 44 44" xmlns="http://www.w3.org/2000/svg" style="width:20px;height:20px" stroke="currentColor"><g fill="none" fill-rule="evenodd" stroke-width="2"><circle cx="22" cy="22" r="1"><animate attributeName="r" begin="0s" dur="1.8s" values="1; 20" calcMode="spline" keyTimes="0; 1" keySplines="0.165, 0.84, 0.44, 1" repeatCount="indefinite"/><animate attributeName="stroke-opacity" begin="0s" dur="1.8s" values="1; 0" calcMode="spline" keyTimes="0; 1" keySplines="0.3, 0.61, 0.355, 1" repeatCount="indefinite"/></circle><circle cx="22" cy="22" r="1"><animate attributeName="r" begin="-0.9s" dur="1.8s" values="1; 20" calcMode="spline" keyTimes="0; 1" keySplines="0.165, 0.84, 0.44, 1" repeatCount="indefinite"/><animate attributeName="stroke-opacity" begin="-0.9s" dur="1.8s" values="1; 0" calcMode="spline" keyTimes="0; 1" keySplines="0.3, 0.61, 0.355, 1" repeatCount="indefinite"/></circle></g></svg>`;

// Track attached readers so we can detach cleanly.
const attached: Map<
  _ZoteroTypes.ReaderInstance,
  { innerWin: Window; cleanup: () => void }
> = new Map();

// v0.4.x P4:attach 进行中集合——attachToReader 是 async（先 await
// _initPromise + waitFor iframe 最长 20s），attached.set 在函数末尾。若无此
// 集合，2s 轮询会在 await 期间重入，同一 reader 并发跑两个 attach → 同一
// 窗口装 2 份 keydown 监听（发音快捷键双播根因之一）。入口占位、完成清除。
const attaching = new Set<object>();
// Reader 在异步 attach 尚未完成时也可能被关闭；记录这类实例，防止等待
// 结束后把监听器重新挂到已销毁的窗口上。
const closedReaders = new WeakSet<object>();

// v0.4.x P4:插件已禁用标志——进行中的 attach 完成后不再记录 attached
// （防 cleanupAll 之后残留监听引用）。
let disposed = false;

// --- D2: promise-based translation cache ---
// key = word|service|langfrom|langto; value = pending or resolved promise
const translateCache: Map<
  string,
  Promise<{ ok: boolean; result: string; error?: string; task?: any }>
> = new Map();

// Dict result cache (for dict engine mode, keyed by word|dictSource|langto)
type DictResult = {
  result: string;
  audio: { text: string; url: string }[];
  service: string;
};
const dictCache: Map<string, Promise<DictResult | null>> = new Map();

// 长时间阅读会接触大量不同单词；缓存必须有上限，否则 Promise 的完整响应、
// 音标和音频字段会一直驻留。LRU 保留最近使用的词条，同时继续合并并发请求。
const LOOKUP_CACHE_LIMIT = 256;

function readLookupCache<T>(
  cache: Map<string, Promise<T>>,
  key: string,
): Promise<T> | undefined {
  const cached = cache.get(key);
  if (cached) {
    // Map#set 不会刷新已有 key 的插入顺序，先删后写才是 LRU touch。
    cache.delete(key);
    cache.set(key, cached);
  }
  return cached;
}

function writeLookupCache<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  promise: Promise<T>,
): void {
  cache.delete(key);
  cache.set(key, promise);
  while (cache.size > LOOKUP_CACHE_LIMIT) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function deleteLookupCacheIfCurrent<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  promise: Promise<T>,
): void {
  // 被淘汰的旧请求失败后，不能误删同 key 的新一轮重试。
  if (cache.get(key) === promise) cache.delete(key);
}

function makeCacheKey(
  word: string,
  service: string,
  langfrom: string,
  langto: string,
): string {
  return `${word}|${service}|${langfrom}|${langto}`;
}

// --- D4: explicit language helpers ---
function getPdfTranslateSource(): string {
  try {
    return (
      (Zotero.Prefs.get(
        "extensions.zotero.ZoteroPDFTranslate.translateSource",
        true,
      ) as string) || ""
    );
  } catch {
    return "";
  }
}

function getPdfTranslateTargetLang(): string {
  try {
    return (
      (Zotero.Prefs.get(
        "extensions.zotero.ZoteroPDFTranslate.targetLanguage",
        true,
      ) as string) || "zh-CN"
    );
  } catch {
    return "zh-CN";
  }
}

// --- D5: cached dark-mode detection ---
let _cachedDark: boolean | null = null;
let _themeObserver: MutationObserver | null = null;
let _themeMedia: MediaQueryList | null = null;
let _themeMediaHandler: (() => void) | null = null;
let _themePollTimer: number | null = null;
let _lastThemeSig = "";

/** 计算当前主题指纹（用于轮询兜底对比，避免依赖具体属性/事件）。 */
function computeThemeSig(): string {
  try {
    const mainWin = Zotero.getMainWindow();
    const docEl = mainWin.document.documentElement;
    if (!docEl) return "";
    const theme =
      docEl.getAttribute("theme") ||
      docEl.getAttribute("data-theme") ||
      docEl.getAttribute("data-bs-theme") ||
      "";
    const cs = mainWin.getComputedStyle(docEl);
    if (!cs) return "";
    const bgVar =
      cs.getPropertyValue("--material-background") ||
      cs.getPropertyValue("--fill-primary") ||
      cs.backgroundColor ||
      "";
    return `${theme}|${bgVar}`;
  } catch {
    return "";
  }
}

function initThemeWatcher() {
  try {
    const mainWin = Zotero.getMainWindow();
    // 系统级兜底：OS 主题变化时清缓存
    const mql = mainWin.matchMedia("(prefers-color-scheme: dark)");
    if (mql) {
      _themeMedia = mql;
      _themeMediaHandler = () => {
        _cachedDark = null;
        refreshAllPopupThemes();
      };
      mql.addEventListener("change", _themeMediaHandler);
    }
    // Zotero 级（zotero-style 约定）：主窗口根元素上的 theme="dark"/"light"
    // 属性是用户切换日间/夜间的权威信号。用 MutationObserver 监听该属性变化，
    // 实时清缓存 + 重绘已打开弹窗。
    // Zotero 9 / zotero-style 6 可能改用 data-theme / data-bs-theme / body class，
    // 因此同时监听根元素与 body 的全部属性变化（attributeFilter 不设限）。
    const root = mainWin.document.documentElement;
    if (root && typeof MutationObserver !== "undefined") {
      _themeObserver = new MutationObserver(() => {
        _cachedDark = null;
        refreshAllPopupThemes();
      });
      _themeObserver.observe(root, { attributes: true, subtree: false });
      try {
        const body = mainWin.document.body;
        if (body && body !== root) {
          _themeObserver.observe(body, { attributes: true, subtree: false });
        }
      } catch {
        /* ignore */
      }
    }
    // 轮询兜底：某些主题机制（zotero-style 6 / Zotero 9）可能不触发上述事件，
    // 每 3 秒对比主题指纹，变化则刷新（与既有 2s 读者轮询互不干扰）。
    _lastThemeSig = computeThemeSig();
    try {
      const win = mainWin;
      _themePollTimer = win.setInterval(() => {
        try {
          const sig = computeThemeSig();
          if (sig && sig !== _lastThemeSig) {
            _lastThemeSig = sig;
            _cachedDark = null;
            refreshAllPopupThemes();
          }
        } catch {
          /* ignore */
        }
      }, 3000);
    } catch {
      /* ignore */
    }
  } catch {
    /* ignore */
  }
}

function stopThemeWatcher() {
  if (_themeMedia && _themeMediaHandler) {
    try {
      _themeMedia.removeEventListener("change", _themeMediaHandler);
    } catch {
      /* ignore */
    }
  }
  _themeMedia = null;
  _themeMediaHandler = null;
  try {
    _themeObserver?.disconnect();
  } catch {
    /* ignore */
  }
  _themeObserver = null;
  try {
    if (_themePollTimer != null) {
      const win = Zotero.getMainWindow();
      win.clearInterval(_themePollTimer);
    }
  } catch {
    /* ignore */
  }
  _themePollTimer = null;
}

/**
 * 主题切换后重绘所有已打开的 hover 弹窗与悬停高亮
 * （跟随 zotero-style：window[theme="dark"] 变化 → 实时更新，无需重新翻译）。
 */
function refreshAllPopupThemes() {
  for (const { innerWin } of attached.values()) {
    try {
      // 弹窗换肤：更新根元素 CSS 变量
      const popup = innerWin.document.getElementById(
        POPUP_ID,
      ) as HTMLElement | null;
      if (popup) applyThemeVars(popup, getThemeColors(innerWin));
      // 双弹窗:释义弹窗同步换肤(否则主题切换后两窗一深一浅)
      const dictPopup = innerWin.document.getElementById(
        DICT_POPUP_ID,
      ) as HTMLElement | null;
      if (dictPopup) applyThemeVars(dictPopup, getThemeColors(innerWin));
      // 悬停高亮换色：夜间 normal+半透明（白字可读），日间 multiply+原色
      const dark = isDarkMode(innerWin);
      const blend = dark ? "normal" : "multiply";
      const baseColor = getPref("highlightColor") || "rgba(255,233,79,1.0)";
      const bg = dark ? toTranslucent(baseColor, 0.4) : baseColor;
      // 跨文档(2026-08-12 修复)：高亮可能挂在 viewer iframe 的 pageEl,
      // 与 refreshAllPopupThemes 的 innerWin 不同文档 → 按实际挂载文档换色。
      const docs = new Set<Document>();
      try {
        docs.add(innerWin.document);
      } catch {
        /* ignore */
      }
      const last = lastHighlightDoc(innerWin);
      if (last) {
        try {
          docs.add(last);
        } catch {
          /* ignore */
        }
      }
      for (const d of docs) {
        try {
          const hl = d.querySelectorAll(
            `.${HIGHLIGHT_CLASS}, #${HIGHLIGHT_OVERLAY_ID}`,
          );
          for (const el of hl) {
            (el as HTMLElement).style.mixBlendMode = blend;
            (el as HTMLElement).style.background = bg;
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore detached reader */
    }
  }
}

let pollTimer: number | null = null;

/* ----------------------------- public API ----------------------------- */

export function initHoverTranslate() {
  dbg("initHoverTranslate called");
  disposed = false; // v0.4.x P4:重新启用时重置禁用标志
  initThemeWatcher();
  // Attach to any readers already open at startup.
  attachToAllReaders();
  // Poll every 2s for newly opened readers (reliable fallback that does not
  // depend on notifier timing, which can miss restored tabs on startup).
  try {
    pollTimer = Zotero.getMainWindow().setInterval(attachToAllReaders, 2000);
    dbg("poll timer started");
  } catch (e) {
    dbg(`poll timer failed: ${e}`);
  }
}

function attachToAllReaders() {
  const readers = getAllReaders();
  if (readers.length > 0) {
    dbg(
      `attachToAllReaders: ${readers.length} reader(s), attached=${attached.size}`,
    );
  }
  for (const reader of readers) {
    // v0.4.x P4:已附加或 attach 进行中 → 跳过。attaching 防止 async
    // attachToReader 在 await 期间被 2s 轮询重入（根除双份 keydown 监听）。
    if (attached.has(reader) || attaching.has(reader)) continue;
    attaching.add(reader);
    attachToReader(reader)
      .catch((e) => dbg(`attach failed: ${e}`))
      .finally(() => attaching.delete(reader));
  }
}

export function onTabNotify(
  event: string,
  type: string,
  ids: Array<string | number>,
  extraData: { [key: string]: any },
) {
  if (type !== "tab") return;
  if (event === "close") {
    const closedTabs = new Set(ids.map((id) => String(id)));
    for (const reader of attaching) {
      const r = reader as any;
      const tabID = r.tabID ?? r._tabID;
      if (tabID != null && closedTabs.has(String(tabID))) {
        closedReaders.add(reader);
      }
    }
    // close 通知到达时 Reader 可能已从 Zotero.Reader 列表移除，因此优先
    // 直接核对已附加实例的 tabID，再用 getByTabID 兼容旧版本。
    for (const [reader, info] of [...attached]) {
      const r = reader as any;
      const tabID = r.tabID ?? r._tabID;
      if (tabID != null && closedTabs.has(String(tabID))) {
        closedReaders.add(reader);
        try {
          info.cleanup();
        } catch {
          /* ignore detached reader */
        }
        attached.delete(reader);
        attaching.delete(reader);
      }
    }
    for (const id of ids) {
      const reader = getReaderByTabID(id);
      if (!reader) continue;
      closedReaders.add(reader);
      const info = attached.get(reader);
      if (!info) continue;
      try {
        info.cleanup();
      } catch {
        /* ignore detached reader */
      }
      attached.delete(reader);
      attaching.delete(reader);
    }
    return;
  }
  if (event !== "select" && event !== "add") return;
  for (const id of ids) {
    const reader = getReaderByTabID(id);
    if (reader) closedReaders.delete(reader);
  }
  // Immediate attempt (the poll will also catch it as a fallback).
  attachToAllReaders();
}

export function cleanupAll() {
  disposed = true; // v0.4.x P4:禁用期间完成 attach 的任务不再记录
  if (pollTimer != null) {
    try {
      Zotero.getMainWindow().clearInterval(pollTimer);
    } catch {
      /* ignore */
    }
    pollTimer = null;
  }
  stopThemeWatcher();
  setActiveAddBtn(null); // 清除快捷键活跃按钮引用
  for (const [, info] of attached) {
    try {
      info.cleanup();
    } catch (e) {
      /* ignore */
    }
  }
  attached.clear();
  translateCache.clear();
  dictCache.clear();
}

/* ----------------------------- attach logic ----------------------------- */

async function attachToReader(reader: _ZoteroTypes.ReaderInstance) {
  const r = reader as any;
  if (disposed || closedReaders.has(reader)) return;
  if (r._initPromise) {
    try {
      await r._initPromise;
    } catch {
      /* ignore */
    }
  }
  if (disposed || closedReaders.has(reader)) return;
  // Wait for the inner window + document body to be ready.
  const innerWin = await waitFor<Window>(
    () => {
      const w = getReaderInnerWindow(reader);
      return w && w.document && w.document.body ? w : false;
    },
    20000,
    200,
  );

  if (disposed || closedReaders.has(reader)) return;
  // Collect the reader inner window AND any nested iframes (pdf.js viewer
  // may live in a nested iframe, whose events won't bubble across the
  // iframe boundary to the outer window).
  const targets = collectWindows(innerWin);
  dbg(
    `attached reader tabID=${r.tabID}, windows=${targets.length}, urls=` +
      targets.map((t) => safeHref(t)).join(" | "),
  );

  // --- D3: dual-timer decoupling ---
  let hoverTimer: number | null = null; // popup gate (hoverDelay ms)
  let preheatTimer: number | null = null; // preheat request (shorter debounce)
  let sweepPreheatTimer: number | null = null; // shared click/modifier preheat
  let lastWord = "";
  const lastWordRef = {
    get: () => lastWord,
    set: (v: string) => (lastWord = v),
  };
  // Track the last hit (word + range) so the keydown handler can trigger
  // translation when the user presses modifier keys while hovering.
  let lastHit: { word: string; range: Range } | null = null;
  const lastHitRef = {
    get: () => lastHit,
    set: (v: { word: string; range: Range } | null) => (lastHit = v),
  };
  /** Track the sentence context (surrounding text) of the most recent hovered word. */
  let lastContextLine = "";
  const contextLineRef = {
    get: () => lastContextLine,
    set: (v: string) => (lastContextLine = v),
  };
  let moveCount = 0;
  // Track the window the mouse is currently over. The popup/highlight MUST
  // be created in THIS window (not the outer reader window), otherwise an
  // inner pdf.js iframe would render the popup invisible/occluded.
  const activeWinRef = { win: innerWin };
  const cancelHoverDelay = () => {
    if (hoverTimer != null) {
      try {
        activeWinRef.win.clearTimeout(hoverTimer);
      } catch {
        /* ignore */
      }
      hoverTimer = null;
    }
  };

  // D3 preheat: shorter debounce starts a background translation that
  // writes into D2 cache. The popup gate (hoverDelay) fires later and
  // reads from cache — so the popup shows the translation immediately.
  const PREHEAT_DELAY = 200; // ms, enough to filter quick sweeps
  const schedule = (word: string) => {
    const win = activeWinRef.win;

    // Cancel both timers on every new word / re-schedule.
    if (hoverTimer) win.clearTimeout(hoverTimer);
    if (preheatTimer) win.clearTimeout(preheatTimer);

    // Short-debounce background preheat (D3: no popup, just cache fill).
    preheatTimer = win.setTimeout(() => {
      preheatTimer = null;
      translateWord(word, reader)
        .then(() => {
          dbg(`preheat done for "${word}"`);
        })
        .catch(() => {
          /* ignore */
        });
    }, PREHEAT_DELAY);

    // Popup gate — the user's familiar hoverDelay (default 900 ms).
    // doTranslate will first check D2 cache; if preheat already finished,
    // the popup shows the translation instantly.
    hoverTimer = win.setTimeout(
      () => {
        hoverTimer = null;
        const hitRange = lastHitRef.get()?.range;
        doTranslate(
          activeWinRef.win,
          reader,
          word,
          lastWordRef,
          contextLineRef,
          hitRange,
        );
      },
      Math.max(0, getPref("hoverDelay") | 0),
    );
  };

  // Shared preheat for click & modifier modes: debounce so sweeping past
  // many words only fires one background translation on the last word.
  const sweepPreheat = (word: string) => {
    const win = activeWinRef.win;
    if (sweepPreheatTimer) win.clearTimeout(sweepPreheatTimer);
    sweepPreheatTimer = win.setTimeout(() => {
      sweepPreheatTimer = null;
      void translateWord(word, reader).catch(() => {
        /* ignore */
      });
    }, PREHEAT_DELAY);
  };

  const onMouseMove = (ev: MouseEvent) => {
    // The window that actually generated the event (may be a nested iframe).
    const win = (ev.view as Window) || activeWinRef.win;
    activeWinRef.win = win;
    // D6: update last pointer pos here (merged from injectPopupStyle's
    // extra mousemove listener — one listener instead of two per window).
    (win as any).__hoverLastPos = { x: ev.clientX, y: ev.clientY };
    // 仅对 PDF / SDT 阅读模式渲染窗口处理取词:鼠标移到左侧注释/笔记面板
    // 等非内容区域时,不取词,并清除所有已监控窗口的高亮——避免注释面板
    // 文本被误取词后在 PDF/阅读模式上反查到词导致高亮莫名出现、位置混乱。
    if (!isContentViewerWindow(win)) {
      for (const w of targets) {
        try {
          invalidateHighlightSession(w);
          clearHighlight(w);
        } catch {
          /* ignore */
        }
      }
      lastHitRef.set(null);
      return;
    }
    // While the user is actively selecting text (mouse down + dragging),
    // suppress hover so it does not fight the selection gesture. Annotation
    // ranges kept live by Zotero in the textLayer selection are NOT treated
    // as "selecting" (no mouse button pressed), so annotated text stays
    // hoverable — no click needed to recover.
    if (getPref("disableOnSelection")) {
      try {
        if (isSelectingText(ev, activeWinRef.win)) {
          cancelHoverDelay();
          clearHover(activeWinRef.win);
          return;
        }
      } catch {
        /* cross-origin iframe — ignore */
      }
    }
    // 高频事件只保存最新坐标，每个动画帧最多执行一次取词/定位/渲染。
    // 直接处理每个 mousemove 会在快速移动时堆积整页消歧和高亮重建任务。
    const w = win as any;
    w.__hteLatestMouseEvent = {
      clientX: ev.clientX,
      clientY: ev.clientY,
      buttons: ev.buttons,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      shiftKey: ev.shiftKey,
      metaKey: ev.metaKey,
      target: ev.target,
      view: win,
    };
    if (!w.__hteMouseRaf) {
      w.__hteMouseRaf = win.requestAnimationFrame(() => {
        w.__hteMouseRaf = null;
        const latest = w.__hteLatestMouseEvent as MouseEvent | undefined;
        if (!latest) return;
        onReaderMouseMove(
          latest,
          win,
          reader,
          lastWordRef,
          lastHitRef,
          contextLineRef,
          schedule,
          sweepPreheat,
          cancelHoverDelay,
        );
        if (++moveCount % 50 === 0) {
          dbg(`mousemove-frame#${moveCount} on ${safeHref(win)}`);
        }
      });
    }
  };
  const onMouseDown = (ev: MouseEvent) => {
    cancelHoverDelay();
    // Capture-phase listener: MUST NOT throw or it breaks reader selection.
    try {
      // If the click lands inside our popup, keep the popup (let the button
      // click proceed). Otherwise clear hover so selection can start fresh.
      const target = ev.target as HTMLElement | null;
      const popup = activeWinRef.win.document.getElementById(POPUP_ID);
      const dictPopup = activeWinRef.win.document.getElementById(DICT_POPUP_ID);
      // 双弹窗:点在主弹窗或释义弹窗内都保留弹窗(释义文字可选中复制)
      if (
        (popup && target && popup.contains(target)) ||
        (dictPopup && target && dictPopup.contains(target))
      ) {
        return;
      }
      // Clear hover in ALL monitored windows so no stale popup survives
      // into a selection gesture.
      for (const win of targets) {
        try {
          clearHover(win);
        } catch {
          /* ignore */
        }
      }
      lastWord = "";

      // mousedown preheat for click mode: start the translation request
      // immediately on mouse press, before mouseup fires, so the network
      // request is already in flight by the time doTranslate runs.
      // The 50-200ms between mousedown and mouseup is free time — use it.
      if (ev.button !== 0) return;
      if (!getPref("enableHoverTranslate")) return;
      if (getPref("triggerMode") !== "click") return;
      const win = (ev.view as Window) || activeWinRef.win;
      // 仅 PDF/阅读模式渲染窗口取词(注释面板点击不触发 preheat)
      if (!isContentViewerWindow(win)) return;
      const hit = getWordAtPoint(win.document, ev.clientX, ev.clientY);
      if (hit) {
        // Bug B: click 模式同样展开连字——textLayer 里的 ﬁ→fi,否则翻译
        // API 收到 "classiﬁcation" 查不到结果(与 hover 路径一致)。
        // translateWord checks D2 cache internally; if already running or
        // completed (from sweepPreheat), this returns the same promise.
        void translateWord(expandLigatures(hit.word), reader);
      }
    } catch {
      /* suppress */
    }
  };
  // click trigger mode: translate the word under the pointer on left-click.
  const onMouseUp = (ev: MouseEvent) => {
    try {
      if (ev.button !== 0) return; // left button only
      if (!getPref("enableHoverTranslate")) return;
      if (getPref("triggerMode") !== "click") return;
      // If the click lands inside our popup, keep the popup (let the button
      // click proceed). This prevents the +生词本 button from dismissing
      // the popup before its click handler can fire.
      const target = ev.target as HTMLElement | null;
      const popup = activeWinRef.win.document.getElementById(POPUP_ID);
      const dictPopupUp =
        activeWinRef.win.document.getElementById(DICT_POPUP_ID);
      if (
        (popup && target && popup.contains(target)) ||
        (dictPopupUp && target && dictPopupUp.contains(target))
      ) {
        return;
      }
      // Yield to Zotero's selection toolbar / Translate's selection popup
      // while visible (let its buttons handle the click); annotated text
      // without a popup remains click-to-translate as usual.
      if (getPref("disableOnSelection")) {
        // Translate 也复用 .selection-popup；一次可见性查询同时覆盖两者。
        if (isSelectionPopupActive(activeWinRef.win)) return;
      }
      const win = (ev.view as Window) || activeWinRef.win;
      activeWinRef.win = win;
      // 仅 PDF/阅读模式渲染窗口取词(点击注释面板不触发翻译/高亮)
      if (!isContentViewerWindow(win)) {
        clearHover(win);
        return;
      }
      const hit = getWordAtPoint(win.document, ev.clientX, ev.clientY);
      if (!hit) {
        clearHover(win);
        return;
      }
      // Bug B: 翻译统一用连字展开后的词(ﬁ→fi),与 hover 路径一致。
      const clickWord = expandLigatures(hit.word);
      lastWord = clickWord;
      if (getPref("enableHighlight")) {
        void highlightHit(win, reader, hit, ev.clientX, ev.clientY);
      }
      // Translate immediately (no debounce for click mode).
      void doTranslate(
        win,
        reader,
        clickWord,
        lastWordRef,
        contextLineRef,
        hit.range,
      );
    } catch {
      /* suppress */
    }
  };
  // modifier mode: allow pressing modifier keys AFTER hovering to trigger
  // translation (not just while holding them during hover).
  const onKeyDown = (ev: KeyboardEvent) => {
    try {
      if (ev.key === "Escape") {
        const hasPopup =
          !!innerWin.document.getElementById(POPUP_ID) ||
          !!innerWin.document.getElementById(DICT_POPUP_ID);
        if (hasPopup) {
          ev.preventDefault();
          ev.stopPropagation();
          cancelHoverDelay();
          clearHover(innerWin);
          clearHighlight(innerWin);
          lastHitRef.set(null);
        }
        return;
      }
      if (!getPref("enableHoverTranslate")) return;
      if (getPref("triggerMode") !== "modifier") return;
      // 仅修饰键自身的 keydown 触发；Ctrl+C / Alt+Tab 等组合键不得查词。
      if (!["Control", "Alt", "Shift", "Meta"].includes(ev.key)) return;
      const needCtrl = getPref("modifierCtrl");
      const needAlt = getPref("modifierAlt");
      const needShift = getPref("modifierShift");
      // Check if all required modifiers are now pressed.
      if (
        (needCtrl && !ev.ctrlKey) ||
        (needAlt && !ev.altKey) ||
        (needShift && !ev.shiftKey)
      ) {
        return;
      }
      // At least one modifier must be required; if none are checked, skip.
      if (!needCtrl && !needAlt && !needShift) return;
      // Check if a word is currently being hovered.
      const hit = lastHitRef.get();
      if (!hit || !hit.word) return;
      // If popup is already shown for this word, don't re-trigger.
      if (popupShown(activeWinRef.win, hit.word)) return;
      // Bug B: 翻译统一用连字展开后的词(ﬁ→fi),与 hover 路径一致。
      const modWord = expandLigatures(hit.word);
      lastWordRef.set(modWord);
      if (getPref("enableHighlight")) {
        void highlightHit(activeWinRef.win, reader, hit);
      }
      void doTranslate(
        activeWinRef.win,
        reader,
        modWord,
        lastWordRef,
        contextLineRef,
        hit.range,
      );
    } catch {
      /* suppress */
    }
  };
  const onMouseLeave = (ev?: MouseEvent) => {
    try {
      // relatedTarget 过滤(2026-08-23):滚轮滚动时鼠标指针未动,但其下方
      // 的内容节点在变,浏览器会对这种「被动 hover 变化」派发 mouseout
      // (relatedTarget=新元素,仍在本文档内)。此前一律当作离开处理:取消
      // 定时器 + seq 递增 + clearHighlight —— 与滚动同步(rAF 重画高亮/
      // 重定位弹窗)互相打架,表现为「滚轮滚动时跟随时好时坏」:滚动中高亮
      // 反复被清/重画,滚动结束后最后一次 mouseout 清掉高亮且不再有 scroll
      // 事件来恢复它。现在仅在指针真正离开内容文档(relatedTarget 为空或不
      // 在 document 内)时才清理;进入弹窗的 mouseout 同理不清底层高亮。
      const rt = (ev as any)?.relatedTarget as Node | null | undefined;
      if (rt) {
        const doc = (activeWinRef.win as Window | undefined)?.document;
        if (
          doc &&
          (rt === doc || rt === doc.documentElement || doc.contains(rt))
        ) {
          return;
        }
      }
      // Only cancel a pending translation; do NOT close the popup here —
      // otherwise moving the pointer off the word instantly hides it and the
      // user cannot click "+生词本". The popup auto-closes via timer or on
      // the next word / selection.
      cancelHoverDelay();
      if (preheatTimer) {
        activeWinRef.win.clearTimeout(preheatTimer);
        preheatTimer = null;
      }
      if (sweepPreheatTimer) {
        activeWinRef.win.clearTimeout(sweepPreheatTimer);
        sweepPreheatTimer = null;
      }
      // 递增序号使飞行中的 highlightHit 失效,避免其完成后复活已清除的高亮
      invalidateHighlightSession(activeWinRef.win);
      clearHighlight(activeWinRef.win);
    } catch {
      /* suppress */
    }
  };
  const onSelectionChange = () => {
    cancelHoverDelay();
    try {
      // Check all monitored windows — selection may occur in a nested
      // iframe that is not activeWinRef.win.
      for (const win of targets) {
        try {
          const sel = win.getSelection();
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
            clearHover(win);
            lastWord = "";
            return;
          }
        } catch {
          /* cross-origin iframe */
        }
      }
    } catch {
      /* suppress */
    }
  };

  // ── v0.4.0 动态窗口管理(Zotero 10 阅读模式适配) ──
  // Zotero 10 的阅读模式(SDT)iframe 在切换时动态创建/销毁,附加完成后
  // 必须持续跟踪 iframe 增删:新窗口注册监听,移除窗口注销监听。
  const registeredWins = new Set<Window>();
  const winCleanups = new Map<Window, Array<() => void>>();
  let sdtAttrTimer: number | null = null;

  /**
   * 把活动悬停(range)同步到当前位置:重画 SDT 高亮 + 重定位弹窗。
   * 滚动同步与缩放属性观察共用此入口,保证两条恢复路径行为一致。
   */
  const syncHoverToRange = (
    win: Window,
    range: Range,
    opts?: { preferLiveRange?: boolean },
  ) => {
    const isSdt = isSDTViewerWindow(win);
    if (isSdt) applySdtHighlight(win, range);
    const popup = win.document.getElementById(POPUP_ID) as HTMLElement | null;
    if (popup) {
      try {
        repositionHoverPopup(win, popup, range, opts);
      } catch {
        /* ignore */
      }
    }
  };

  /**
   * 滚动同步(2026-08-23 重构):弹窗与 SDT 高亮均为 position:fixed(锚定
   * iframe 视口),内容滚动后若不重新落位,就会与单词脱节 —— 阅读模式下
   * 表现为「高亮/弹窗随滚轮漂移」(PDF 高亮挂 pageEl absolute 天然跟随,
   * 故 PDF 仅弹窗需要重定位)。参考 zotero-sentence-translator overlay.ts
   * (scroll capture + requestAnimationFrame 每帧一次重定位):本实现用
   * rAF 替代旧的 50ms setTimeout 去抖 —— 消除滚轮连续滚动下可感知的
   * 跳动滞后,视觉上弹窗/高亮始终锚定在单词上方或下方。
   *
   * 同时修复旧实现的过滤缺陷:旧代码从 ev.target 取 Document.defaultView,
   * 当滚动发生在内部容器元素(Element)上时 defaultView 为 undefined 被
   * 直接跳过,元素级滚动路径完全不触发重定位(高亮漂移的主因之一)。新
   * 实现由 registerWin 以闭包绑定 win,任何 target 的滚动都会调度同步。
   *
   * 锚定词完全滚出视口(留 24px 缓冲防边缘抖动)时 clearHover 关闭弹窗并
   * 清高亮,不留悬空浮层干等 auto-close。弹窗重定位强制用 range 活几何作
   * 锚(preferLiveRange)——located 快照记录的是定位时刻的视口坐标,滚动/
   * 缩放后已过期,不能作为滚动场景的锚。
   *
   * v0.3.7 弹窗跟随解耦:锚定 range 优先取弹窗私有锁定的 __hteRange
   * (doTranslate 创建时写入,mousemove 的离词清除/换词调度不会碰它)。
   * 滚动中鼠标移动触发「离词清除」时,__hteLastRange 被清 → 高亮照常消失
   * (取词/高亮行为与现状完全一致),但已显示的弹窗继续贴着自己的词跟随,
   * 不再冻结悬空。__hteLastRange 仍负责 SDT 高亮重画(在才重画,不复活)
   * 与无弹窗场景兜底;弹窗的三条去路不变:滚出视口整组清 / auto-close /
   * 停留新词换词重建。
   */
  const scheduleScrollSync = (win: Window) => {
    try {
      const w = win as any;
      if (w.__hteScrollRaf) return; // 本帧已有待执行任务,合并
      w.__hteScrollRaf = win.requestAnimationFrame(() => {
        w.__hteScrollRaf = null;
        try {
          const popup = win.document.getElementById(
            POPUP_ID,
          ) as HTMLElement | null;
          const popupRange =
            ((popup as any)?.__hteRange as Range | undefined | null) || null;
          const wordRange =
            (w.__hteLastRange as Range | null | undefined) || null;
          const range = popupRange || wordRange;
          if (!range) return; // 无弹窗且取词状态已断,不复活
          let rect: DOMRect | null = null;
          try {
            rect = range.getBoundingClientRect();
          } catch {
            rect = null;
          }
          const vh = win.innerHeight || 0;
          const vw = win.innerWidth || 0;
          if (
            !rect ||
            rect.bottom < -24 ||
            rect.top > vh + 24 ||
            rect.right < -24 ||
            rect.left > vw + 24
          ) {
            clearHover(win); // 锚定词滚出视口:与纯滚动行为一致,整组清除
            return;
          }
          // SDT 高亮重画:仅当取词状态未断(__hteLastRange 在)。离词清除后
          // 不复活高亮 —— 与现状行为一致。
          if (wordRange && isSDTViewerWindow(win)) {
            applySdtHighlight(win, wordRange);
          }
          // 弹窗重定位:用弹窗私有锁定的 range 活几何。popupRange 失效
          // (textLayer 重建)时 reposition 内部保位返回,下一帧 rAF 重试。
          if (popup && popupRange) {
            try {
              repositionHoverPopup(win, popup, popupRange, {
                preferLiveRange: true,
              });
            } catch {
              /* ignore */
            }
          }
          // 问题2(2026-08-23):取词状态已断但联动高亮在显示(鼠标悬停弹窗)
          // → 滚动后重渲染 fixed 覆盖层(PDF 模式高亮挂 pageEl absolute
          // 天然跟随,仅 SDT 需要重建)。
          if (!wordRange && isSDTViewerWindow(win)) {
            remountAnchorHighlight(win);
          }
        } catch {
          /* ignore */
        }
      });
    } catch {
      /* ignore */
    }
  };

  /**
   * SDT 阅读模式 documentElement 属性变化监听(2026-08-22 新增)。
   *
   * Zotero 10 阅读模式的两个动态量都写在 <html> 上:
   *  - 缩放:_setScale → style.setProperty("--scale", ...) → CSS
   *    zoom:var(--scale) 改变 body 子元素布局 → fixed 高亮错位(用户报告:
   *    阅读模式下缩放时取词高亮出问题);
   *  - 亮暗:_updateColorScheme → dataset.colorScheme / style.colorScheme。
   *
   * MutationObserver(attributeFilter: style/class/data-color-scheme)捕获后:
   *  - 缩放(style/class):按 __hteLastRange 重渲染高亮 + 弹窗重定位
   *    (与滚动同步 scheduleScrollSync 同一套恢复逻辑;PDF eventBus 的 scalechanging 在
   *    阅读模式不触发,这是唯一可靠信号);
   *  - data-color-scheme:清主题缓存 + 全局换肤(弹窗颜色实时跟随,
   *    高亮重渲染自动采用新 blend/bg)。
   */
  const makeSdtAttrObserver = (w: Window): MutationObserver => {
    const obs = new (w as any).MutationObserver((mutations: any[]) => {
      try {
        let themeChanged = false;
        let layoutChanged = false;
        for (const m of mutations || []) {
          if (m?.attributeName === "data-color-scheme") {
            // 仅当值真的变了才换肤(初始化期可能重复 set 相同值)
            const cur =
              w.document?.documentElement?.getAttribute("data-color-scheme");
            if (cur && cur !== (w as any).__hteLastColorScheme) {
              (w as any).__hteLastColorScheme = cur;
              themeChanged = true;
            }
          } else if (
            m?.attributeName === "style" ||
            m?.attributeName === "class"
          ) {
            layoutChanged = true;
          }
        }
        if (themeChanged) {
          _cachedDark = null;
          refreshAllPopupThemes();
        }
        if (layoutChanged || themeChanged) {
          if (sdtAttrTimer != null) w.clearTimeout(sdtAttrTimer);
          sdtAttrTimer = w.setTimeout(() => {
            sdtAttrTimer = null;
            const range = (w as any).__hteLastRange as Range | null | undefined;
            if (range) {
              // 缩放改变布局几何,located 快照同样过期 → preferLiveRange
              syncHoverToRange(w, range, { preferLiveRange: true });
              return;
            }
            // 问题2(2026-08-23):取词状态已断但联动高亮在显示(鼠标悬停
            // 弹窗中)→ 缩放后重渲染,否则 fixed 覆盖层停留旧坐标。
            remountAnchorHighlight(w);
          }, 80);
        }
      } catch {
        /* ignore */
      }
    });
    try {
      obs.observe(w.document.documentElement, {
        attributes: true,
        attributeFilter: ["style", "class", "data-color-scheme"],
      });
    } catch {
      /* ignore */
    }
    return obs;
  };

  /** 注册单个窗口(capture 阶段监听 + 样式注入 + 快捷键)。幂等。 */
  const registerWin = (win: Window) => {
    if (registeredWins.has(win)) return;
    try {
      injectPopupStyle(win);
    } catch {
      /* ignore */
    }
    const offs: Array<() => void> = [];
    // 滚动同步:闭包绑定本窗口(修复旧 ev.target→defaultView 在元素级滚动
    // 时取不到窗口的缺陷),capture 同时覆盖 document 与内部容器两级滚动。
    const onWinScroll = () => {
      scheduleScrollSync(win);
    };
    try {
      win.addEventListener("mousemove", onMouseMove as any, true);
      win.addEventListener("mousedown", onMouseDown as any, true);
      win.addEventListener("mouseup", onMouseUp as any, true);
      win.addEventListener("keydown", onKeyDown as any, true);
      win.addEventListener("mouseout", onMouseLeave as any, true);
      win.addEventListener("scroll", onWinScroll, true);
      win.document.addEventListener(
        "selectionchange",
        onSelectionChange as any,
      );
    } catch (e) {
      dbg(`register failed on ${safeHref(win)}: ${e}`);
      return;
    }
    offs.push(() => {
      try {
        win.removeEventListener("mousemove", onMouseMove as any, true);
      } catch {
        /* ignore */
      }
      try {
        win.removeEventListener("mousedown", onMouseDown as any, true);
      } catch {
        /* ignore */
      }
      try {
        win.removeEventListener("mouseup", onMouseUp as any, true);
      } catch {
        /* ignore */
      }
      try {
        win.removeEventListener("keydown", onKeyDown as any, true);
      } catch {
        /* ignore */
      }
      try {
        win.removeEventListener("mouseout", onMouseLeave as any, true);
      } catch {
        /* ignore */
      }
      try {
        win.removeEventListener("scroll", onWinScroll, true);
      } catch {
        /* ignore */
      }
      // 取消挂起的 rAF 滚动同步任务,防注销后回调访问已卸载状态
      try {
        if ((win as any).__hteScrollRaf) {
          win.cancelAnimationFrame((win as any).__hteScrollRaf);
          delete (win as any).__hteScrollRaf;
        }
      } catch {
        /* ignore */
      }
      try {
        if ((win as any).__hteMouseRaf) {
          win.cancelAnimationFrame((win as any).__hteMouseRaf);
          delete (win as any).__hteMouseRaf;
        }
        delete (win as any).__hteLatestMouseEvent;
      } catch {
        /* ignore */
      }
      try {
        win.document.removeEventListener(
          "selectionchange",
          onSelectionChange as any,
        );
      } catch {
        /* ignore */
      }
    });
    // 加词/发音快捷键：独立 capture 监听（命中后 activeBtn.click()，不干扰现有 onKeyDown）。
    try {
      offs.push(installAddWordShortcut(win, innerWin));
    } catch {
      /* ignore */
    }
    try {
      offs.push(installPronunciationShortcut(win));
    } catch {
      /* ignore */
    }
    // Zotero 10 阅读模式(SDT)：观察 <html> 的 style/class/data-color-scheme
    // 变化 → 缩放重渲染高亮 + 亮暗切换实时换肤(问题1/2/3 修复)。
    if (isSDTViewerWindow(win)) {
      try {
        const obs = makeSdtAttrObserver(win);
        try {
          (win as any).__hteLastColorScheme =
            win.document?.documentElement?.getAttribute("data-color-scheme") ||
            "";
        } catch {
          /* ignore */
        }
        offs.push(() => {
          try {
            obs.disconnect();
          } catch {
            /* ignore */
          }
        });
      } catch {
        /* ignore */
      }
    }
    registeredWins.add(win);
    winCleanups.set(win, offs);
  };

  /** 注销单个窗口(移除监听 + 清残留高亮/弹窗)。幂等。 */
  const unregisterWin = (win: Window) => {
    if (!registeredWins.has(win)) return;
    registeredWins.delete(win);
    const offs = winCleanups.get(win);
    if (offs) {
      for (const off of offs) {
        try {
          off();
        } catch {
          /* ignore */
        }
      }
    }
    winCleanups.delete(win);
    try {
      clearHover(win);
      disconnectHighlightObserver(win);
    } catch {
      /* ignore */
    }
  };

  /** 重新收集窗口并增量注册/注销(阅读模式 iframe 动态增删时调用)。 */
  const refreshTargets = () => {
    let next: Window[];
    try {
      next = collectWindows(innerWin);
    } catch {
      return;
    }
    const nextSet = new Set<Window>(next);
    let changed = next.length !== targets.length;
    if (!changed) {
      for (const w of targets) {
        if (!nextSet.has(w)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return; // 窗口集合无变化,零开销
    for (const w of targets) {
      if (!nextSet.has(w)) unregisterWin(w);
    }
    for (const w of next) registerWin(w);
    targets.length = 0;
    targets.push(...next);
    if (!nextSet.has(activeWinRef.win)) {
      activeWinRef.win = next[0] ?? innerWin;
    }
  };

  // 初始注册所有窗口。
  for (const win of targets) registerWin(win);

  // ── [v0.4.x P5] 阅读模式(SDT)健壮注册路径 ──
  // collectWindows + MutationObserver 依赖「reader.html 顶层 document 能
  // 枚举到 SDT iframe」。若该链路在 Zotero 10 某场景下失效,SDT 窗口收不到
  // 任何监听 → 悬停取词/高亮/弹窗全部不生效。这里直接从 Reader 实例的
  // SDTView 私有属性取 iframeWindow 注册(不经过 DOM 枚举),并每 500ms
  // 轮询补注册(阅读模式切换无事件可订阅,轮询最可靠)。
  const tryRegisterSdtViews = (): boolean => {
    try {
      let added = false;
      for (const w of getSDTViewWindows(reader)) {
        try {
          if (w.document && isSDTViewerWindow(w) && !registeredWins.has(w)) {
            registerWin(w);
            added = true;
          }
        } catch {
          /* ignore */
        }
      }
      return added;
    } catch {
      /* ignore */
    }
    return false;
  };
  try {
    if (tryRegisterSdtViews()) refreshTargets();
  } catch {
    /* ignore */
  }
  let sdtPollTimer: number | null = null;
  try {
    sdtPollTimer =
      (innerWin as any).setInterval?.(() => {
        try {
          if (tryRegisterSdtViews()) refreshTargets();
        } catch {
          /* ignore */
        }
      }, 500) ?? null;
  } catch {
    /* ignore */
  }

  // 观察 reader.html 的 iframe 增删(阅读模式切换 / 文档重建)。
  // 400ms 去抖;refreshTargets 内部做集合对比,窗口无变化时零开销。
  let winObserver: MutationObserver | null = null;
  let winObserverTimer: number | null = null;
  try {
    const body = innerWin.document.body;
    if (body && typeof MutationObserver !== "undefined") {
      winObserver = new MutationObserver((mutations) => {
        if (!mutationsContainIframe(mutations)) return;
        if (winObserverTimer != null) innerWin.clearTimeout(winObserverTimer);
        winObserverTimer = innerWin.setTimeout(() => {
          winObserverTimer = null;
          refreshTargets();
        }, 400);
      });
      winObserver.observe(body, { childList: true, subtree: true });
    }
  } catch {
    /* ignore */
  }

  // ── scalechange reflow:缩放变化时用 C 字符 rect 重算高亮 + 重定位弹窗 ──
  // 参考 sentence-translator 的 reflow 机制,消除缩放后高亮/弹窗漂移。
  const onScaleChange = () => {
    try {
      const win = activeWinRef.win;
      const located = (win as any).__hteLastLocated as
        LocatedWord | null | undefined;
      const range = (win as any).__hteLastRange as Range | null | undefined;
      if (!located || !range) {
        // 问题2(2026-08-23):取词状态已断但联动高亮在显示(鼠标悬停弹窗)
        // → 缩放后重渲染(textLayer 重建会清掉挂载的高亮)。
        remountAnchorHighlight(win);
        return;
      }
      // 先清空旧高亮,再按当前 viewport 重算(位置跟随新缩放)
      applyHighlight(win, range, located);
      const popup = win.document.getElementById(POPUP_ID) as HTMLElement | null;
      if (popup) {
        try {
          repositionHoverPopup(win, popup, range);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  };
  let scaleEventBus: any = null;
  let scaleRetryTimer: number | null = null;
  // v0.4.x 缩放兜底(2026-08-23 问题1-A):PDF 模式缩放时 textLayer 重建
  // (replaceChildren)会销毁弹窗锚定 Range,而 scalechanging 派发时重建尚未
  // 完成、scalechanged 只由工具栏下拉派发(Ctrl+滚轮不触发)——重建完成后
  // 无任何事件,所有重定位都被"range 失效保位"挡住 → 弹窗停留旧坐标。
  // 监听 pdf.js 的 textlayerrendered(viewer.mjs 每页文本层渲染完成时派发),
  // 去抖后用 C 快照(live viewport)终态重定位一次。高亮不受影响(自愈
  // observer 负责),此处只管弹窗。
  let tlrDebounceTimer: number | null = null;
  let pagePrewarmTimer: number | null = null;
  let pagePrewarmIdle: number | null = null;
  let pagePrewarmVersion = 0;
  const cancelPagePrewarm = () => {
    pagePrewarmVersion++;
    const win = activeWinRef.win;
    if (pagePrewarmTimer != null) {
      win.clearTimeout(pagePrewarmTimer);
      pagePrewarmTimer = null;
    }
    if (pagePrewarmIdle != null) {
      try {
        (win as any).cancelIdleCallback?.(pagePrewarmIdle);
      } catch {
        /* ignore */
      }
      pagePrewarmIdle = null;
    }
  };
  const schedulePagePrewarm = (pageNumber?: number) => {
    cancelPagePrewarm();
    const version = pagePrewarmVersion;
    const win = activeWinRef.win;
    const viewer = getPdfViewerApp(win)?.pdfViewer;
    const currentPage = Number.isInteger(pageNumber)
      ? (pageNumber as number) - 1
      : (viewer?.currentPageNumber ?? 1) - 1;
    const pageCount = viewer?.pagesCount ?? 0;
    const indexes = pagePrewarmIndexes(currentPage, pageCount);
    if (!indexes.length) return;
    const run = () => {
      pagePrewarmTimer = null;
      pagePrewarmIdle = null;
      if (version !== pagePrewarmVersion) return;
      void prewarmPageBundles(
        indexes,
        () => version === pagePrewarmVersion,
        // A hover may await this same in-flight promise; never cancel it here.
        (pageIndex) => getPageBundle(reader, win, pageIndex),
      );
    };
    pagePrewarmTimer = win.setTimeout(() => {
      pagePrewarmTimer = null;
      if (version !== pagePrewarmVersion) return;
      if (typeof (win as any).requestIdleCallback === "function") {
        pagePrewarmIdle = (win as any).requestIdleCallback(run, {
          timeout: 800,
        });
      } else {
        pagePrewarmTimer = win.setTimeout(run, 120);
      }
    }, 100);
  };
  const onTextLayerRendered = (event?: { pageNumber?: number }) => {
    try {
      const win = activeWinRef.win;
      clearWordMiss(win);
      schedulePagePrewarm(event?.pageNumber);
      if (!win.document.getElementById(POPUP_ID)) return;
      if (tlrDebounceTimer != null) win.clearTimeout(tlrDebounceTimer);
      tlrDebounceTimer = win.setTimeout(() => {
        tlrDebounceTimer = null;
        try {
          const popup = win.document.getElementById(
            POPUP_ID,
          ) as HTMLElement | null;
          if (!popup) return;
          repositionHoverPopup(
            win,
            popup,
            (popup as any).__hteRange as Range | undefined,
          );
          // 问题2配套:textLayer 重建完成后联动高亮若在显示也需重挂
          // (旧高亮已被 replaceChildren 清掉)。
          remountAnchorHighlight(win);
        } catch {
          /* ignore */
        }
      }, 60);
    } catch {
      /* ignore */
    }
  };
  // v0.3.5 加固:documentinit(文档初始化/替换)时清空本 reader 的页缓存,
  // 防御「同 reader 换文档」的旧缓存残留(双层 key 已防 iframe 重建场景,
  // 此事件兜底窗口不变的场景)。
  const onDocInit = () => {
    try {
      cancelPagePrewarm();
      clearWordMiss(activeWinRef.win);
      clearPageBundleCache(reader);
    } catch {
      /* ignore */
    }
  };
  const tryRegisterScale = () => {
    try {
      const app = getPdfViewerApp(innerWin);
      const eb = app?.eventBus ?? null;
      if (eb?.on) {
        eb.on("scalechanging", onScaleChange);
        eb.on("scalechanged", onScaleChange);
        eb.on("textlayerrendered", onTextLayerRendered);
        eb.on("documentinit", onDocInit);
        scaleEventBus = eb;
        dbg(`scalechange reflow registered`);
      } else {
        // viewer iframe 可能尚未就绪,延迟重试(attach 时 iframe 常未加载完)
        dbg(`scalechange register retry: no eventBus yet (app=${!!app})`);
        scaleRetryTimer =
          (innerWin as any).setTimeout?.(tryRegisterScale, 1000) ?? null;
      }
    } catch (e) {
      dbg(`scalechange register error: ${e}`);
      scaleRetryTimer =
        (innerWin as any).setTimeout?.(tryRegisterScale, 1000) ?? null;
    }
  };
  tryRegisterScale();

  const cleanup = () => {
    cancelPagePrewarm();
    clearWordMiss(activeWinRef.win);
    try {
      if (scaleRetryTimer != null) {
        (innerWin as any).clearTimeout?.(scaleRetryTimer);
        scaleRetryTimer = null;
      }
      try {
        if (tlrDebounceTimer != null) {
          (innerWin as any).clearTimeout?.(tlrDebounceTimer);
          tlrDebounceTimer = null;
        }
      } catch {
        /* ignore */
      }
    } catch {
      /* ignore */
    }
    try {
      if (scaleEventBus?.off) {
        scaleEventBus.off("scalechanging", onScaleChange);
        scaleEventBus.off("scalechanged", onScaleChange);
        scaleEventBus.off("textlayerrendered", onTextLayerRendered);
        scaleEventBus.off("documentinit", onDocInit);
      }
    } catch {
      /* ignore */
    }
    try {
      clearPageBundleCache(reader);
    } catch {
      /* ignore */
    }
    cancelHoverDelay();
    try {
      if (preheatTimer) activeWinRef.win.clearTimeout(preheatTimer);
    } catch {
      /* ignore */
    }
    try {
      if (sweepPreheatTimer) activeWinRef.win.clearTimeout(sweepPreheatTimer);
    } catch {
      /* ignore */
    }
    try {
      if (sdtAttrTimer) activeWinRef.win.clearTimeout(sdtAttrTimer);
    } catch {
      /* ignore */
    }
    sweepPreheatTimer = null;
    sdtAttrTimer = null;
    hoverTimer = null;
    preheatTimer = null;
    // 断开阅读模式窗口观察器(防泄漏)
    try {
      if (winObserver) {
        winObserver.disconnect();
        winObserver = null;
      }
    } catch {
      /* ignore */
    }
    try {
      if (winObserverTimer != null) {
        innerWin.clearTimeout(winObserverTimer);
        winObserverTimer = null;
      }
    } catch {
      /* ignore */
    }
    // (旧 sdtScrollTimer 清理已移除:滚动同步改为 per-window rAF,
    //  由上方 unregisterWin → offs 统一取消,见 registerWin 内清理分支)
    // 清理阅读模式 SDT 轮询注册定时器
    try {
      if (sdtPollTimer != null) {
        (innerWin as any).clearInterval?.(sdtPollTimer);
        sdtPollTimer = null;
      }
    } catch {
      /* ignore */
    }
    // 注销全部已注册窗口(移除监听 + 清残留高亮/弹窗)
    for (const win of [...registeredWins]) {
      try {
        unregisterWin(win);
      } catch {
        /* ignore */
      }
    }
    registeredWins.clear();
    winCleanups.clear();
    // 各窗口已在 unregisterWin 中分别断开；不能在这里清空全局 Map，
    // 否则关闭一个 Reader 会移除其他 Reader 的高亮自愈观察器。
    try {
      delete (innerWin as any).__hteLastLocated;
      delete (innerWin as any).__hteLastRange;
    } catch {
      /* ignore */
    }
  };

  attached.set(reader, { innerWin, cleanup });
  if (disposed) {
    // 插件已禁用（cleanupAll 已执行）→ 立即清理本次附加的监听并放弃记录
    try {
      cleanup();
    } catch {
      /* ignore */
    }
    attached.delete(reader);
  }
}

/** Recursively collect a window and all its nested iframe contentWindows. */
function collectWindows(rootWin: Window): Window[] {
  const seen = new Set<Window>();
  const out: Window[] = [];
  const walk = (win: Window) => {
    if (!win || seen.has(win)) return;
    seen.add(win);
    out.push(win);
    try {
      const iframes = win.document.querySelectorAll("iframe");
      for (const iframe of Array.from(iframes)) {
        try {
          const cw = (iframe as HTMLIFrameElement).contentWindow;
          if (cw && cw.document) walk(cw);
        } catch {
          /* cross-origin or detached */
        }
      }
    } catch {
      /* ignore */
    }
  };
  walk(rootWin);
  return out;
}

function safeHref(win: any): string {
  try {
    return win?.document?.location?.href || win?.location?.href || "?";
  } catch {
    return "?";
  }
}

/**
 * 是否为 PDF 渲染窗口(reader 的 viewer iframe:含 .textLayer / .page,
 * 或暴露 PDFViewerApplication)。左侧注释/笔记面板、reader 顶层窗口等
 * 非 PDF 区域一律返回 false —— 取词高亮仅针对 PDF 界面。
 */
function isPdfViewerWindow(win: Window): boolean {
  try {
    if (!win?.document) return false;
    if ((win as any).PDFViewerApplication) return true;
    const doc = win.document;
    return (
      !!doc.querySelector(".textLayer") ||
      !!doc.querySelector(".page[data-page-number]")
    );
  } catch {
    return false;
  }
}

/**
 * 是否为 Zotero 10 阅读模式(Reading Mode / SDT)渲染窗口。
 * SDTView 把文档结构渲染为可重排 HTML(article#sdt-content)到独立 iframe,
 * 文本是真实 DOM 文本 —— 取词用 caretPositionFromPoint、高亮用 range
 * getClientRects() 即浏览器权威几何,无需 pdf.js 坐标换算。
 */
function isSDTViewerWindow(win: Window): boolean {
  try {
    if (!win?.document) return false;
    return !!win.document.querySelector("#sdt-content");
  } catch {
    return false;
  }
}

/** 内容渲染窗口(PDF viewer iframe 或 SDT 阅读模式 iframe)——取词/高亮目标。 */
function isContentViewerWindow(win: Window): boolean {
  try {
    // 内容 iframe 一旦初始化完成，其类型在生命周期内保持稳定。仅缓存
    // true，加载早期的 false 不缓存，避免永远错过后插入的 textLayer。
    if ((win as any).__hteIsContentViewer === true) return true;
    const result = isPdfViewerWindow(win) || isSDTViewerWindow(win);
    if (result) (win as any).__hteIsContentViewer = true;
    return result;
  } catch {
    return false;
  }
}

/** Diagnostic logger that bypasses ztoolkit's production console disable. */
function dbg(msg: string) {
  try {
    Zotero.debug(`[hover-translate-eudic] ${msg}`);
  } catch {
    /* ignore */
  }
}

/* ----------------------------- mouse handling ----------------------------- */

function onReaderMouseMove(
  ev: MouseEvent,
  innerWin: Window,
  reader: _ZoteroTypes.ReaderInstance,
  lastWordRef: { get: () => string; set: (v: string) => void },
  lastHitRef: {
    get: () => { word: string; range: Range } | null;
    set: (v: { word: string; range: Range } | null) => void;
  },
  contextLineRef: { get: () => string; set: (v: string) => void },
  schedule: (word: string) => void,
  sweepPreheat: ((word: string) => void) | null,
  cancelPendingHover: () => void,
) {
  // Never let an error in hover handling propagate to the reader's event
  // pipeline (could affect other listeners / pdf.js internals).
  try {
    const hoverEnabled = getPref("enableHoverTranslate");
    const highlightEnabled = getPref("enableHighlight");
    // Both disabled → nothing to do.
    if (!hoverEnabled && !highlightEnabled) {
      cancelPendingHover();
      clearHover(innerWin);
      return;
    }

    // While the user is actively selecting text (mouse down + dragging),
    // suppress the whole hover (highlight + popup) so it does not fight the
    // selection gesture. Annotation ranges kept live by Zotero in the textLayer
    // selection are NOT "selecting" (no button pressed) → annotated text stays
    // hoverable.
    if (getPref("disableOnSelection") && isSelectingText(ev, innerWin)) {
      cancelPendingHover();
      clearHover(innerWin);
      return;
    }
    // Zotero's selection toolbar / Translate's selection popup visible
    // (user just finished selecting) → keep word highlighting but skip the
    // hover translate popup (avoid popup overlap). The toolbar check covers
    // the gap before Translate sets translate-task-id.
    const selectionPopupVisible =
      getPref("disableOnSelection") && isSelectionPopupActive(innerWin);

    let inPopupZone = false;
    try {
      inPopupZone = !!(ev.target as Element)?.closest?.(
        `#${POPUP_ID}, #${DICT_POPUP_ID}`,
      );
    } catch {
      /* ignore */
    }
    // 指针在插件弹窗内时无需执行 caret 取词及 annotation layer 的临时
    // pointer-events 改写；这本是纯 UI 悬停，不应支付 PDF 定位成本。
    const hit = inPopupZone
      ? null
      : getWordAtPoint(innerWin.document, ev.clientX, ev.clientY);
    // v0.4.x(2026-08-23 问题2配套):指针在翻译弹窗内时按"锚定区"处理 ——
    // 弹窗 z-index 最大,caretPositionFromPoint 要么命中弹窗自身文本
    // (英文原词行),要么落在 padding/空白处返回 null;两种情况都不应触发
    // 离词清除,否则联动高亮(bindPopupAnchorHighlight 挂载后)会被后续
    // mousemove 立即清掉(诊断日志实证:+150ms alive=0)。视觉由联动高亮接管。
    const hitInPopup =
      !!hit &&
      !inPopupZone &&
      (() => {
        try {
          return !!hit.range.startContainer?.parentElement?.closest?.(
            `#${POPUP_ID}, #${DICT_POPUP_ID}`,
          );
        } catch {
          return false;
        }
      })();
    if (!hit || hitInPopup || inPopupZone) {
      // v0.4.1 跨行连字符词防闪烁:行尾断词(ob- / scurer)之间的行间空隙
      // 处 caret 取不到词 → hit=null。若上一帧 C 定位有效且鼠标仍在该词
      // 的高亮区域(两块 rect 的外包矩形)内,保留高亮,避免跨行词移动时
      // 高亮闪烁/消失(点击翻译走独立路径,不受影响)。
      if (
        !inPopupZone &&
        !hitInPopup &&
        !shouldKeepHighlightInGap(innerWin, ev.clientX, ev.clientY)
      ) {
        cancelPendingHover();
        // Moved off a word — clear highlight but keep popup (timer closes it).
        // 递增序号使飞行中的 highlightHit 失效,避免其完成后复活已清除的高亮。
        invalidateHighlightSession(innerWin);
        // 问题2配套:指针在弹窗锚定区内时不清高亮 —— 视觉由联动高亮接管
        // (覆盖 hit=null 空白区与命中弹窗内文本两种情况)。
        if (!inPopupZone && !hitInPopup) {
          clearHighlight(innerWin);
        }
        (innerWin as any).__hteLastRange = null; // 自愈:移出词不复活高亮
        (innerWin as any).__hteCachedC = null; // C 锁定:移出词释放
      }
      // Clear last hit so keydown doesn't trigger on empty space.
      lastHitRef.set(null);
      return;
    }

    // Always track the last hit for keydown-based triggering. Context is
    // immutable within one DOM word instance, so do not rescan it every frame.
    const sameContextHit = isSameWordInstance(hit, lastHitRef.get());
    lastHitRef.set(hit);

    // Bug B fix: expand ligatures (ﬁ→fi, ﬂ→fl, …) for translation / dedup /
    // popup purposes. The raw hit.word (with ligatures) is retained for
    // highlight + range operations — C-channel normalizeWord() expands
    // ligatures too, so matching still works; range.toString() must match
    // the raw word for the consistency check in getWordAtPoint.
    const expandedWord = expandLigatures(hit.word);

    // Extract sentence context only when the DOM word instance changes.
    if (!sameContextHit) {
      try {
        const container = hit.range.startContainer;
        if (container && container.nodeType === 3) {
          const fullText = (container as Text).data || "";
          const wStart = hit.range.startOffset;
          const wEnd = wStart + hit.word.length;
          // Find start of sentence — walk back from word to delimiter
          let sStart = 0;
          for (let i = wStart - 1; i >= 0; i--) {
            if (".!?\n".includes(fullText[i])) {
              sStart = i + 1;
              break;
            }
          }
          // Find end of sentence — walk forward from word to delimiter
          let sEnd = fullText.length;
          for (let i = wEnd; i < fullText.length; i++) {
            if (".!?\n".includes(fullText[i])) {
              sEnd = i + 1;
              break;
            }
          }
          contextLineRef.set(fullText.slice(sStart, sEnd).trim());
        }
      } catch {
        contextLineRef.set("");
      }
    }

    // Highlight is INDEPENDENT of the hover-translate master switch.
    if (highlightEnabled) {
      const w = innerWin as any;
      const applied = w.__hteLastAppliedHit as
        { word: string; range: Range } | null | undefined;
      const pending = w.__htePendingHighlightHit as
        { word: string; range: Range } | null | undefined;
      const reuseApplied = !!(
        applied &&
        isSameWordInstance(hit, applied) &&
        (isSDTViewerWindow(innerWin)
          ? w.__hteLastRange
          : w.__hteCachedC?.located)
      );
      const samePending = !!(
        pending &&
        isSameWordInstance(hit, pending) &&
        w.__htePendingHighlightSeq === w.__hteHighlightSeq
      );
      // 同一 DOM 词实例内移动不需要再次执行整页匹配；定位中的同一词也只
      // 合并仍有效的任务。离词会使 seq 过期，重新进入同词必须允许新任务。
      if (!reuseApplied && !samePending) {
        w.__htePendingHighlightHit = hit;
        const highlightPromise = highlightHit(
          innerWin,
          reader,
          hit,
          ev.clientX,
          ev.clientY,
        );
        // highlightHit 在首个 await 前同步分配 seq；记录它供后续同词事件判断。
        w.__htePendingHighlightSeq = w.__hteHighlightSeq;
        void highlightPromise
          .then((located) => {
            if (located?.word && lastWordRef.get() === expandedWord) {
              const corrected = expandLigatures(located.word);
              if (corrected && corrected !== expandedWord) {
                lastWordRef.set(corrected);
                schedule(corrected);
              }
            }
          })
          .catch(() => {
            /* 高亮失败不影响 Reader 事件链 */
          })
          .finally(() => {
            if (w.__htePendingHighlightHit === hit) {
              w.__htePendingHighlightHit = null;
              w.__htePendingHighlightSeq = null;
            }
          });
      }
    } else {
      clearHighlight(innerWin);
    }

    // Translate's selection popup is visible → show the word highlight but
    // NOT the hover translate popup (the two popups would overlap).
    if (selectionPopupVisible) {
      clearPopup(innerWin);
      return;
    }

    // Translation requires the master switch + trigger mode.
    if (!hoverEnabled) {
      // Only highlighting; ensure no stale popup.
      clearPopup(innerWin);
      return;
    }
    const mode = getPref("triggerMode");
    // click mode: do not translate on hover — wait for a click instead.
    // IMPORTANT: do NOT clear popup here; click-mode popups should survive
    // mouse movement. The popup is cleared on next click or via auto-close.
    // D3 preheat for click mode: shared debounce — sweeping past many words
    // only fires one preheat on the last paused word.
    if (mode === "click") {
      sweepPreheat?.(expandedWord);
      return;
    }
    if (mode === "modifier") {
      const needCtrl = getPref("modifierCtrl");
      const needAlt = getPref("modifierAlt");
      const needShift = getPref("modifierShift");
      if (
        (needCtrl && !ev.ctrlKey) ||
        (needAlt && !ev.altKey) ||
        (needShift && !ev.shiftKey)
      ) {
        // Modifiers not pressed — start a D3 background preheat with shared
        // debounce. When the user presses the modifier later, the result is
        // already in cache.
        sweepPreheat?.(expandedWord);
        return;
      }
    }

    // If still on the same word and popup is already shown, do nothing.
    if (
      expandedWord === lastWordRef.get() &&
      popupShown(innerWin, expandedWord)
    ) {
      return;
    }
    lastWordRef.set(expandedWord);

    schedule(expandedWord);
  } catch (e) {
    ztoolkit.log("hover: mousemove handler error (suppressed)", e);
  }
}

function popupShown(innerWin: Window, word: string): boolean {
  const existing = innerWin.document.getElementById(
    POPUP_ID,
  ) as HTMLElement | null;
  return !!existing && existing.dataset.word === word;
}

/* ----------------------------- word extraction ----------------------------- */

/**
 * 是否正在划词（用户按住鼠标左键）。
 *
 * 以「左键按下」为判据（ev.buttons & 1）：覆盖按下未拖动、拖动中、暂停
 * 等全部划词阶段，不要求选区已形成。注释常驻选区悬停时无按键（buttons=0），
 * 不会被误判——已高亮的句子可以正常悬停取词。
 */
function isSelectingText(ev: MouseEvent, _fallbackWin?: Window): boolean {
  try {
    return !!ev && (ev.buttons & 1) !== 0;
  } catch {
    return false;
  }
}

/**
 * 沿窗口链查找选区工具栏/Translate 弹窗元素（.selection-popup）。
 *
 * Zotero 9 的选区工具栏（SelectionPopup）渲染在 reader iframe 的
 * #annotation-overlay 的 shadow DOM 中（annotationOverlay.attachShadow
 * ({mode:"open"})），document.querySelector 无法穿透 shadow DOM，必须通过
 * shadowRoot 查询；同时保留普通 DOM 查询（不同版本/视图渲染位置可能不同，
 * 例如 Translate 弹窗容器）。事件窗口（textLayer 嵌套 iframe）没有
 * #annotation-overlay，需沿 window.parent 链向上找。
 */
function findSelectionPopupEl(win: Window): HTMLElement | null {
  let w: Window | null = win;
  for (let depth = 0; w && depth < 6; depth++, w = w.parent as Window | null) {
    try {
      const doc = w.document;
      if (!doc) continue;
      // 1) 普通 DOM
      const direct = doc.querySelector(
        ".selection-popup",
      ) as HTMLElement | null;
      if (direct) return direct;
      // 2) #annotation-overlay 的 shadow DOM
      const overlay = doc.getElementById("annotation-overlay");
      const shadow = overlay ? (overlay as any).shadowRoot : null;
      if (shadow) {
        const popup = shadow.querySelector(
          ".selection-popup",
        ) as HTMLElement | null;
        if (popup) return popup;
      }
    } catch {
      /* cross-origin — try parent */
    }
  }
  return null;
}

/**
 * 划词后 Zotero 的选区工具栏（.selection-popup）是否可见。
 *
 * Zotero 在用户划词（创建新选区）后立即显示浮动选区工具栏（高亮/划线按钮），
 * 点击其他位置才消失；而注释常驻选区（悬停时）不会唤出该工具栏。
 * 用它覆盖「划词完成但 Translate 翻译尚未返回」的空白期——此时
 * translate-task-id 属性尚未设置，仅靠 Translate 弹窗检测会漏掉。
 * Translate 完成后的弹窗也复用同一容器，因此这一次查询同样覆盖它。
 */
function isSelectionPopupActive(win: Window): boolean {
  try {
    const popup = findSelectionPopupEl(win);
    if (!popup || popup.hidden) return false;
    const doc = popup.ownerDocument;
    const style = doc?.defaultView?.getComputedStyle(popup);
    if (!style) return false;
    if (style.display === "none" || style.visibility === "hidden") return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the given viewport point lies inside the current text selection.
 *
 * Zotero keeps the annotation selection (highlight/underline/strikeout created
 * by dragging) as a live DOM selection in the PDF textLayer (setTextLayerSelection).
 * We must only yield to the native selection popup while the pointer is actually
 * over the selected text — otherwise hover lookup would be suppressed forever
 * after any annotation is created (until the user clicks to collapse the range).
 */
function isPointInSelection(win: Window, x: number, y: number): boolean {
  try {
    const sel = win.getSelection();
    if (!sel || sel.isCollapsed) return false;
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      const rects = range.getClientRects() ?? [];
      for (let j = 0; j < rects.length; j++) {
        const r = rects[j];
        if (r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          return true;
        }
      }
    }
  } catch {
    /* cross-origin or detached — ignore */
  }
  return false;
}

function getWordAtPoint(
  doc: Document,
  x: number,
  y: number,
): { word: string; range: Range; rangeRects: ViewportRect[] } | null {
  // 先在未修改任何样式的情况下命中正文。普通文字占绝大多数，直接得到文本
  // 节点时无需查询 annotation layer，更无需反复写 pointer-events 触发样式失效。
  // 只有覆盖层确实遮挡 caret 时，才走下面的禁用/恢复兼容路径。
  if (typeof (doc as any).caretPositionFromPoint !== "function") return null;
  const readCaretPosition = () => {
    try {
      return (doc as any).caretPositionFromPoint(x, y);
    } catch {
      return null;
    }
  };
  let cp: any = readCaretPosition();
  const directNode = cp?.offsetNode;
  const directText =
    directNode?.nodeType === 3 &&
    !directNode.parentElement?.closest(".annotationLayer, #annotation-overlay");

  if (!directText) {
    // ".annotationLayer" 是 pdf.js 原生注解层；"#annotation-overlay" 是
    // Zotero 10 DOMView/SDT 的 shadow-root 宿主。这些覆盖层都是绝对定位的
    // 浮层，整体 display:none 即可移除命中目标，且不影响正文排版——
    // 不必逐后代写 pointer-events（shadow root 有上万节点，逐帧两次全量
    // 样式写入 + 强制布局会阻塞主线程）。同一同步块内恢复，无可见闪烁。
    const layers = doc.querySelectorAll(
      ".annotationLayer, #annotation-overlay",
    ) as NodeListOf<HTMLElement>;
    const prevDisplay: string[] = [];
    layers.forEach((el: HTMLElement) => {
      prevDisplay.push(el.style.display);
      el.style.display = "none";
    });
    try {
      cp = readCaretPosition();
    } finally {
      for (let i = layers.length - 1; i >= 0; i--) {
        try {
          layers[i].style.display = prevDisplay[i];
        } catch {
          /* ignore */
        }
      }
    }
  }
  if (!cp || !cp.offsetNode) return null;
  const node = cp.offsetNode;
  if (node.nodeType !== 3 /* TEXT_NODE */) return null;
  const text = node.data;
  if (!text) return null;
  // 借鉴 Zotero reader.js _getTouchAnnotationStartPosition：用 Intl.Segmenter
  // （UAX#29）精确判断 caret offset 所在 segment 是否为词。词边缘/行间距
  // 场景 caret 落在空格/标点 segment → snapWordAtOffset 返回 null（不误取
  // 相邻词），从源头解决问题A的词边缘误取。Intl.Segmenter 不可用时降级
  // 到正则 wordRangeAtOffset。
  // v0.4.1: caret 落在行尾连字符 '-' 上时（如 "ob-" 的 '-'），正则
  // 匹配不到字母段 → 向前取前一段字母（"ob"），后续跨行重组补全为完整词。
  const segLang = node.parentElement?.lang || undefined;
  let wr = snapWordAtOffset(text, cp.offset, segLang);
  if (!wr && text[cp.offset] === "-") {
    let cs = Math.min(cp.offset, text.length);
    while (cs > 0 && isWordChar(text[cs - 1])) cs--;
    if (cs < cp.offset) {
      const w = text.slice(cs, cp.offset);
      if (w) wr = { word: w, start: cs, end: cp.offset };
    }
  }
  if (!wr) return null;
  let crossLine = false; // 标记:已做跨行连字符重组(consistency check 放宽 '-' )
  try {
    const range = doc.createRange();
    range.setStart(node, wr.start);
    range.setEnd(node, wr.end);
    let word = wr.word;

    // PDF text layer sometimes splits a word across multiple <span> elements
    // when characters have different font sizes (e.g. a large drop capital
    // "S" in "SPECIFICATIONS" → "S" in one span, "PECIFICATIONS" in the next).
    // When our word starts at offset 0 of this text node, check if the
    // previous sibling span's text forms a continuous alpha word.
    if (wr.start === 0) {
      const span = node.parentElement;
      if (span) {
        const prevSpan = span.previousElementSibling;
        if (prevSpan) {
          const prevText = (prevSpan.textContent || "").replace(/\s+$/, "");
          if (prevText && isWordChar(prevText[prevText.length - 1])) {
            const prevWr = wordRangeAtOffset(prevText, prevText.length - 1);
            if (prevWr && prevWr.end === prevText.length) {
              word = prevWr.word + word;
              const prevNode = prevSpan.firstChild;
              if (prevNode && prevNode.nodeType === 3) {
                range.setStart(prevNode, prevWr.start);
              }
            }
          }
        }
      }
    }
    // 2026-08-12 修复:词尾跨 span 拆分(wr.end === text.length 时检查下一个
    // 兄弟 span 是否以字母延续,如 "SPECIFICATION" 中字重变化把词拆在两个
    // span)。与词首合并对称,避免取词只取到半词导致高亮错位。
    if (wr.end === text.length) {
      const span = node.parentElement;
      if (span) {
        const nextSpan = span.nextElementSibling;
        if (nextSpan) {
          const rawNext = nextSpan.textContent || "";
          const trimmed = rawNext.replace(/^\s+/, "");
          const leadSpaces = rawNext.length - trimmed.length; // 前导空白数
          if (trimmed && isWordChar(trimmed[0])) {
            const nextWr = wordRangeAtOffset(trimmed, 0);
            if (nextWr && nextWr.start === 0) {
              word = word + nextWr.word;
              const nextNode = nextSpan.firstChild;
              if (nextNode && nextNode.nodeType === 3) {
                // 偏移需加回前导空白数(trimmed 是去空白后的,节点偏移是原始的)
                range.setEnd(
                  nextNode,
                  Math.min(rawNext.length, nextWr.end + leadSpaces),
                );
              }
            }
          }
        }
      }
    }
    // v0.4.1 跨行连字符断词重组（dehyphenation）：
    // PDF 行尾断词形如 "ob-" <br> "scurer"（textLayer 中 '-' 与前一行的
    // 词尾同 span，<br> 由 pdf.js hasEOL 追加）。鼠标落在任意一半时都应
    // 取到完整词 "obscurer"，否则翻译/加词只拿到半截。
    // ① 词尾紧邻 '-' + 后续 <br> + 下一行字母开头 → 向后重组
    // v0.3.5 修复:必须限定「连字符是该 span 的最后一个字符」(行尾断词)。
    // 此前条件 text[wr.end]==="-" 过宽——词内连字符词(state-of-the-art)
    // 恰好位于行尾时,caret 在前半段会误触发重组,把前半段与下一行首词
    // 拼接 → consistency check 失败 → 整个 hit 被丢弃 → 不高亮不翻译。
    if (!crossLine && wr.end === text.length - 1 && text[wr.end] === "-") {
      const span = node.parentElement;
      const nextEl = span?.nextElementSibling;
      const nextNext = nextEl?.nextElementSibling;
      if (nextEl && (nextEl as HTMLElement).tagName === "BR" && nextNext) {
        const trimmed = (nextNext.textContent || "").replace(/^\s+/, "");
        if (trimmed && isWordChar(trimmed[0])) {
          const nextWr = wordRangeAtOffset(trimmed, 0);
          if (nextWr && nextWr.start === 0) {
            word = word + nextWr.word; // "ob" + "scurer"
            const nextNode = nextNext.firstChild;
            if (nextNode && nextNode.nodeType === 3) {
              range.setEnd(nextNode, nextWr.end);
            }
            crossLine = true;
          }
        }
      }
    }
    // ② 词首是行首（前一兄弟 <br>）+ 上一行 span 以 '-' 结尾 → 向前重组
    else if (!crossLine && wr.start === 0) {
      const span = node.parentElement;
      const prevEl = span?.previousElementSibling;
      const prevPrev = prevEl?.previousElementSibling;
      if (prevEl && (prevEl as HTMLElement).tagName === "BR" && prevPrev) {
        const prevText = (prevPrev.textContent || "").replace(/\s+$/, "");
        if (prevText.endsWith("-")) {
          const prevWr = wordRangeAtOffset(
            prevText,
            Math.max(0, prevText.length - 2),
          );
          if (prevWr && prevWr.end === prevText.length - 1) {
            word = prevWr.word + word; // "ob" + "scurer"
            const prevNode = prevPrev.firstChild;
            if (prevNode && prevNode.nodeType === 3) {
              range.setStart(prevNode, prevWr.start);
            }
            crossLine = true;
          }
        }
      }
    }
    // 一致性校验(2026-08-12):合并后 word 必须与 range.toString() 完全一致
    // (去空白后比较——span 行尾/拼接处的空格不影响词文本)。不一致(跨
    // span 边界取到半词 / 词中拆开未合并)时丢弃,防止基于错误 range 的
    // 高亮(宁可不高亮也不高亮错误词)。
    // v0.4.1:跨行重组时 range 内含 '-' 与 <br> 换行,去空白后还差连字符,
    // 校验对 crossLine 放宽为「再去 '-' 后相等」(重组只发生在词尾 '-' 场景,
    // 不会掩盖正常词的错误)。
    try {
      const rangeText = range.toString().replace(/\s+/g, "");
      const checkText = crossLine ? rangeText.replace(/-/g, "") : rangeText;
      if (word !== checkText) {
        return null;
      }
    } catch {
      return null;
    }

    // 问题A修复（v0.4.x P3）：checkXYInElement 二次校验——扩展后的
    // wordRange 的 bounding rect 必须真正包含鼠标点，否则丢弃。
    // 参考 MouseTooltipTranslator mouseover.js:373-386 的 checkXYInElement：
    // 词边缘/行间距处 caretPositionFromPoint 可能命中相邻词（WebKit bug
    // #30034/#30689 在 zoom/scroll 时 caretRangeFromPoint 返回错误结果），
    // 此校验从源头丢弃"鼠标不在该词 bounding box 内"的误取（报告 §3.5、
    // §6.2 修复点3）。跨行重组词（两段 rect）取任一 rect 包含鼠标即通过。
    let rangeRects: ViewportRect[] = [];
    try {
      const rects = range.getClientRects();
      if (rects && rects.length > 0) {
        rangeRects = Array.from(rects).map((r) => ({
          top: r.top,
          left: r.left,
          width: r.width,
          height: r.height,
        }));
        const hitOk = rangeRects.some(
          (r) =>
            x >= r.left &&
            x <= r.left + r.width &&
            y >= r.top &&
            y <= r.top + r.height,
        );
        if (!hitOk) return null;
      }
    } catch {
      /* 浏览器不支持 getClientRects 时跳过（罕见） */
    }

    return { word, range, rangeRects };
  } catch {
    return null;
  }
}

/* ----------------------------- highlight ----------------------------- */

/** Find the closest pdf.js .page ancestor element. */
function findPageElement(node: Node | null): HTMLElement | null {
  let el: HTMLElement | null = null;
  if (node && node.nodeType === 3) {
    el = (node as Text).parentElement as HTMLElement | null;
  } else if (node) {
    el = node as HTMLElement;
  }
  if (!el) return null;
  while (el) {
    if (el.matches?.(".page[data-page-number]")) return el;
    el = el.parentElement as HTMLElement | null;
  }
  return null;
}

/**
 * 合并同行相邻的视口 rect(2026-08-12 修复)。
 *
 * C 通道 located.rects 是逐字符 rect(每字符一个),若不合并,同一单词
 * N 个字符会渲染 N 个紧挨的高亮 div,配合 border-radius 与 mix-blend
 * 在字符间隙处呈现"多块/双层"视觉(对照 zotero-ai-sidebar 的
 * mergeRectParts)。这里在渲染前把同行(Y 中心接近)且水平相邻
 * (gap ≤ max(2, 行高×0.5))的 rect 合并成整块。
 */
function mergeViewportRects(
  rects: { left: number; top: number; width: number; height: number }[],
): { left: number; top: number; width: number; height: number }[] {
  if (rects.length <= 1) return rects;
  interface Row {
    top: number;
    rects: { left: number; top: number; width: number; height: number }[];
  }
  const rows: Row[] = [];
  for (const r of rects) {
    const midY = r.top + r.height / 2;
    const row = rows.find(
      (x) => Math.abs(x.top - midY) <= Math.max(1, r.height * 0.5),
    );
    if (row) row.rects.push(r);
    else rows.push({ top: midY, rects: [r] });
  }
  const out: { left: number; top: number; width: number; height: number }[] =
    [];
  for (const row of rows) {
    const sorted = row.rects.slice().sort((a, b) => a.left - b.left);
    let cur: {
      left: number;
      top: number;
      width: number;
      height: number;
    } | null = null;
    for (const r of sorted) {
      if (cur) {
        const gap = r.left - (cur.left + cur.width);
        const h = Math.max(cur.height, r.height, 1);
        if (gap <= Math.max(2, h * 0.5)) {
          // union:合并当前块与下一个字符
          const left = Math.min(cur.left, r.left);
          const top = Math.min(cur.top, r.top);
          const right = Math.max(cur.left + cur.width, r.left + r.width);
          const bottom = Math.max(cur.top + cur.height, r.top + r.height);
          cur = { left, top, width: right - left, height: bottom - top };
          continue;
        }
      }
      if (cur) out.push(cur);
      cur = { ...r };
    }
    if (cur) out.push(cur);
  }
  return out;
}

/**
 * C 通道高亮【纯渲染】:只挂载高亮 div(与 applyHighlight located 分支
 * 完全同规则:live viewport 换算 + pageEl absolute / fixed 兜底 + 主题
 * blend),不写 __hteLastLocated、不接自愈 observer —— 供弹窗联动高亮
 * (问题2,2026-08-23)复用,避免污染取词管线全局状态。仅写
 * __hteLastMountDoc/__hteLastMountPageEl(clearHighlight 跨文档清理所需)。
 */
function mountLocatedHighlight(
  innerWin: Window,
  located: LocatedWord,
  style?: { bg: string; blend: string },
) {
  const doc = innerWin.document;
  let blend: string;
  let bg: string;
  if (style) {
    ({ bg, blend } = style);
  } else {
    const color = getPref("highlightColor") || "rgba(255,233,79,1.0)";
    const dark = isDarkMode(innerWin);
    blend = dark ? "normal" : "multiply";
    bg = dark ? toTranslucent(color, 0.4) : color;
  }
  const { rects: vpRaw, pageEl } = pdfRectsToViewport(
    innerWin,
    located.bundle,
    located.rects,
  );
  (innerWin as any).__hteLastMountDoc = pageEl?.ownerDocument ?? doc;
  (innerWin as any).__hteLastMountPageEl = pageEl;
  // 逐字符 rect → 合并同行相邻为整块(2026-08-12 修复,同 applyHighlight)
  const vp = mergeViewportRects(vpRaw);
  for (const r of vp) {
    const el = doc.createElement("div");
    el.className = HIGHLIGHT_CLASS;
    if (pageEl) {
      el.style.cssText = [
        "position:absolute",
        `left:${r.left}px`,
        `top:${r.top}px`,
        `width:${r.width}px`,
        `height:${r.height}px`,
        `background:${bg}`,
        "border-radius:2px",
        "pointer-events:none",
        "z-index:20",
        `mix-blend-mode:${blend}`,
      ].join(";");
      pageEl.appendChild(el);
    } else {
      el.style.cssText = [
        "position:fixed",
        `left:${r.left}px`,
        `top:${r.top}px`,
        `width:${r.width}px`,
        `height:${r.height}px`,
        `background:${bg}`,
        "border-radius:2px",
        "pointer-events:none",
        "z-index:20",
        `mix-blend-mode:${blend}`,
      ].join(";");
      doc.body?.appendChild(el);
    }
    trackHighlightElement(innerWin, el);
  }
}

/**
 * Range 高亮【纯渲染】(问题2 阅读模式回退):用弹窗锁定的 __hteRange 的
 * getClientRects() 渲染 —— PDF 模式有 pageEl 时挂 pageEl absolute(A 通道
 * 同规则);无 pageEl(SDT 阅读模式)时挂事件窗口 body position:fixed。
 * 不写取词管线状态(仅 lastMountDoc/PageEl 清理所需)。返回是否成功渲染。
 */
function mountRangeHighlight(innerWin: Window, range: Range): boolean {
  try {
    const doc = innerWin.document;
    const rects = range.getClientRects();
    if (!rects?.length) return false;
    const color = getPref("highlightColor") || "rgba(255,233,79,1.0)";
    const dark = isDarkMode(innerWin);
    const blend = dark ? "normal" : "multiply";
    const bg = dark ? toTranslucent(color, 0.4) : color;
    const pageEl = findPageElement(range.startContainer);
    if (!pageEl) {
      // SDT/无 pageEl：逐段使用 getClientRects，跨行词不能用 union 外包矩形，
      // 否则会把两行之间的整片空白也涂成高亮。
      let mounted = false;
      for (const rect of Array.from(rects)) {
        if (rect.width === 0 && rect.height === 0) continue;
        const el = doc.createElement("div");
        el.className = HIGHLIGHT_CLASS;
        // getClientRects 已含 SDT zoom，必须抵消 body 的继承缩放。
        el.style.cssText = [
          "position:fixed",
          "zoom:normal",
          `left:${rect.left}px`,
          `top:${rect.top}px`,
          `width:${rect.width}px`,
          `height:${rect.height}px`,
          `background:${bg}`,
          "border-radius:2px",
          "pointer-events:none",
          "z-index:20",
          `mix-blend-mode:${blend}`,
        ].join(";");
        doc.body?.appendChild(el);
        trackHighlightElement(innerWin, el);
        mounted = true;
      }
      if (mounted) {
        (innerWin as any).__hteLastMountDoc = doc;
        (innerWin as any).__hteLastMountPageEl = null;
      }
      return mounted;
    }
    const pageRect = pageEl.getBoundingClientRect();
    let mounted = false;
    for (const r of Array.from(rects)) {
      if (r.width === 0 && r.height === 0) continue;
      const el = doc.createElement("div");
      el.className = HIGHLIGHT_CLASS;
      el.style.cssText = [
        "position:absolute",
        `left:${r.left - pageRect.left}px`,
        `top:${r.top - pageRect.top}px`,
        `width:${r.width}px`,
        `height:${r.height}px`,
        `background:${bg}`,
        "border-radius:2px",
        "pointer-events:none",
        "z-index:20",
        `mix-blend-mode:${blend}`,
      ].join(";");
      pageEl.appendChild(el);
      trackHighlightElement(innerWin, el);
      mounted = true;
    }
    if (mounted) {
      (innerWin as any).__hteLastMountDoc = pageEl.ownerDocument ?? doc;
      (innerWin as any).__hteLastMountPageEl = pageEl;
    }
    return mounted;
  } catch {
    return false;
  }
}

function applyHighlight(
  innerWin: Window,
  range: Range,
  located?: LocatedWord | null,
) {
  clearHighlight(innerWin, true);
  const doc = innerWin.document;
  const color = getPref("highlightColor") || "rgba(255,233,79,1.0)";
  const dark = isDarkMode(innerWin);
  // 混合模式/不透明度跟随主题：
  //  - 日间：multiply + 原色。pdf.js 阅读器文字画在 canvas 上（黑字），
  //    multiply 让黑字保持深色可读、白底被压成黄色。
  //  - 夜间：normal + 半透明。Zotero 反色后文字是白色，任何混合模式
  //    （multiply/screen）都会破坏白字；改用半透明覆盖层，白字透过
  //    半透明黄色依然清晰，黄色块在黑底上也醒目。
  const blend = dark ? "normal" : "multiply";
  const bg = dark ? toTranslucent(color, 0.4) : color;

  // ── C 通道优先：字符 rect 渲染（PDF 数据层，消除浏览器度量偏差）──
  // 坐标基准:convertToViewportPoint 返回【page 元素局部坐标】,
  // 高亮 div 挂 pageEl 内 position:absolute,直接赋值 left/top,
  // 【不要再减 pageEl 位置】——否则双重偏移,高亮完全错位
  // (sentence-translator 的 positionPdfRect 同此逻辑,已验证)。
  if (located) {
    // 纯渲染(不写 __hteLastLocated / 不接自愈 observer —— 那些是取词
    // 管线状态,由调用方按语义决定是否写入)
    mountLocatedHighlight(innerWin, located, { bg, blend });
    // 记录 C 命中结果，供弹窗锚定 / scalechange reflow 复用
    (innerWin as any).__hteLastLocated = located;
    // 高亮自愈：观察高亮挂载的 pageEl（fixed 兜底时不观察）
    observeHighlightPage(
      innerWin,
      (innerWin as any).__hteLastMountPageEl as HTMLElement | null,
    );
    return;
  }
  (innerWin as any).__hteLastLocated = null;

  const pageEl = findPageElement(range.startContainer);

  if (!pageEl) {
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    const overlay = doc.createElement("div");
    overlay.id = HIGHLIGHT_OVERLAY_ID;
    overlay.style.cssText = [
      "position:fixed",
      `left:${rect.left}px`,
      `top:${rect.top}px`,
      `width:${rect.width}px`,
      `height:${rect.height}px`,
      `background:${bg}`,
      "border-radius:2px",
      "pointer-events:none",
      "z-index:20",
      `mix-blend-mode:${blend}`,
    ].join(";");
    doc.body?.appendChild(overlay);
    trackHighlightElement(innerWin, overlay);
    (innerWin as any).__hteLastMountDoc = doc;
    observeHighlightPage(innerWin, null); // fixed 兜底：无 pageEl，不观察
    return;
  }

  const pageRect = pageEl.getBoundingClientRect();
  const rects = range.getClientRects();
  if (!rects?.length) return;

  for (const r of rects) {
    if (r.width === 0 && r.height === 0) continue;
    const el = doc.createElement("div");
    el.className = HIGHLIGHT_CLASS;
    el.style.cssText = [
      "position:absolute",
      `left:${r.left - pageRect.left}px`,
      `top:${r.top - pageRect.top}px`,
      `width:${r.width}px`,
      `height:${r.height}px`,
      `background:${bg}`,
      "border-radius:2px",
      "pointer-events:none",
      "z-index:20",
      `mix-blend-mode:${blend}`,
    ].join(";");
    pageEl.appendChild(el);
    trackHighlightElement(innerWin, el);
  }
  (innerWin as any).__hteLastMountDoc = pageEl.ownerDocument ?? doc;
  // 高亮自愈：观察高亮挂载的 pageEl（A 通道）
  observeHighlightPage(innerWin, pageEl);
}

/**
 * Zotero 10 阅读模式(SDT)高亮:真实 DOM 文本,range.getClientRects() 即
 * 浏览器权威几何(无 pdf.js 坐标换算 / 无 C 通道)。在 SDT iframe 内创建
 * position:fixed 覆盖层(锚定 iframe 视口)。
 *
 * 滚动跟随:fixed 覆盖层不随文本滚动 —— registerWin 的 scroll capture
 * (scheduleScrollSync)以 rAF 每帧按当前 range rects 重渲染,视觉零滞后;
 * 悬停中的 mousemove 也会持续重渲染,双保险。锚定词滚出视口即整组清除。
 */
function applySdtHighlight(innerWin: Window, range: Range) {
  clearHighlight(innerWin, true);
  const doc = innerWin.document;
  const color = getPref("highlightColor") || "rgba(255,233,79,1.0)";
  const dark = isDarkMode(innerWin);
  // 与 applyHighlight 同规则:日间 multiply(黑字可读),夜间 normal+半透明
  const blend = dark ? "normal" : "multiply";
  const bg = dark ? toTranslucent(color, 0.4) : color;
  const rects = range.getClientRects();
  if (!rects?.length) return;
  for (const r of Array.from(rects)) {
    if (r.width === 0 && r.height === 0) continue;
    const el = doc.createElement("div");
    el.className = HIGHLIGHT_CLASS;
    // zoom:normal(2026-08-22):SDT 样式表规则
    // body > :not(#annotation-overlay) { zoom: var(--scale,1) } 会命中本
    // 覆盖层 —— CSS zoom 缩放元素自身的 left/top 偏移与尺寸,而这里写入的
    // r.left/r.top 已是 getClientRects() 的视觉坐标(含缩放),再被放大即
    // 双重缩放错位(缩放字体后高亮漂移,仅重开阅读模式恢复)。inline
    // zoom:normal 优先级高于样式表规则,抵消之。
    el.style.cssText = [
      "position:fixed",
      "zoom:normal",
      `left:${r.left}px`,
      `top:${r.top}px`,
      `width:${r.width}px`,
      `height:${r.height}px`,
      `background:${bg}`,
      "border-radius:2px",
      "pointer-events:none",
      "z-index:20",
      `mix-blend-mode:${blend}`,
    ].join(";");
    doc.body?.appendChild(el);
    trackHighlightElement(innerWin, el);
  }
  (innerWin as any).__hteLastMountDoc = doc;
}

/**
 * C 结果锁定缓存(2026-08-12 修改 2):一旦某词 C 通道定位成功,
 * 缓存结果;后续同一词实例上 locateWordHybrid 失败时沿用缓存 C,
 * 绝不回退 A 通道(range.getClientRects 浏览器度量带偏差)。
 * 同实例判定:word 相同 + range.startContainer 相同 + startOffset 差 ≤ 词长。
 * 换词/换实例/移出词/gap/清除时清空(见 clearHover / 移出分支)。
 */
interface CachedCHit {
  word: string;
  range: Range;
  located: LocatedWord;
}

function isSameWordInstance(
  a: { word: string; range: Range } | null | undefined,
  b: { word: string; range: Range } | null | undefined,
): boolean {
  try {
    if (!a || !b || a.word !== b.word) return false;
    const na = a.range.startContainer;
    const nb = b.range.startContainer;
    if (!na || !nb || na !== nb) return false;
    const oa = a.range.startOffset;
    const ob = b.range.startOffset;
    const wlen = Math.max(1, a.word.length);
    return Math.abs(oa - ob) <= wlen;
  } catch {
    return false;
  }
}

/**
 * 高亮辅助:C 通道(字符 rect)优先,A 通道(range)兜底。
 * 命中时把 C 结果写入 win 供弹窗锚定 / reflow 复用。
 *
 * 2026-08-12 修改 2(C 结果锁定):locateWordHybrid 成功(返回 LocatedWord)
 * → 更新 __hteCachedC 缓存;失败(返回 null / gap 之外)且缓存中存在
 * 同一词实例 → 沿用缓存 C 渲染,不回退 A;仅当无缓存或换词时才走 A。
 */
async function highlightHit(
  innerWin: Window,
  reader: _ZoteroTypes.ReaderInstance,
  hit: { word: string; range: Range; rangeRects?: ViewportRect[] },
  mouseX?: number,
  mouseY?: number,
): Promise<LocatedWord | null> {
  // 竞态防护:C 通道首次构建页定位器耗时较长(注入桥接 + getPageData),
  // 快速移动时多个 highlightHit 并发,后发起的不一定后完成,会乱序覆盖
  // 高亮。用 per-window 递增序号标记:任何新的 mousemove / 主动清除都会
  // 递增序号,使旧任务失效,只有「最新一次」允许落盘(applyHighlight/清除)。
  const session = beginHighlightSession(innerWin);
  (innerWin as any).__hteLastRange = hit.range;

  // ── Zotero 10 阅读模式(SDT)分支 ──
  // SDT 把文档渲染为真实 DOM 文本(article#sdt-content),range 即浏览器
  // 权威几何 —— 无需 pdf.js C 通道(locateWord 的 getPageData/坐标换算
  // 在此完全不可用)。直接按 range rects 渲染高亮,滚动由 scheduleScrollSync 重渲染。
  if (isSDTViewerWindow(innerWin)) {
    (innerWin as any).__hteLastLocated = null;
    (innerWin as any).__hteCachedC = null;
    applySdtHighlight(innerWin, hit.range);
    (innerWin as any).__hteLastAppliedHit = hit;
    return null;
  }

  // 换词同步失效（2026-12-01 高亮粘滞修复）：目标已切换到另一个单词实例时，
  // 在首个 await 之前【同步】撤下旧高亮并清掉上一词的 C 结果，不等新定位完成。
  //  1. 视觉：冷缓存 / 慢定位期间旧词高亮不再继续显示（旧实现要等新定位成功
  //     后才在 applyHighlight 内清除）；
  //  2. 归属：残留的 __hteLastLocated / __hteCachedC 否则会被 gapKeep 与
  //     「锁定缓存沿用」分支当作上一词结果复用给新词；
  //  3. 自愈：此处已同步写入新 __hteLastRange，再清空 located，自愈 observer
  //     不会看到「新 range + 旧 located」的混用状态。
  // 同一实例内重入（离词后回到同词、seq 过期后重新发起）不清理，避免闪烁；
  // 实例判定与下方 reuseApplied 使用同一个 isSameWordInstance，口径一致。
  {
    const w = innerWin as any;
    if (!isSameWordInstance(w.__hteLastAppliedHit, hit)) {
      clearHighlight(innerWin);
      w.__hteLastAppliedHit = null;
      w.__hteLastLocated = null;
      w.__hteCachedC = null;
    }
  }

  let located: LocatedWord | null = null;
  let locateBundle: object | null = null;
  let reusedMiss = false;
  let missRecorded = false;
  try {
    // Reuse the same shared page promise as locateWord. A settled short miss
    // can then skip all geometry/sentence work without cancelling page loading.
    const pageIndex = findPageIndexFromRange(hit.range);
    if (pageIndex >= 0) {
      locateBundle = await getPageBundle(reader, innerWin, pageIndex);
      if (!session.isCurrent()) return null;
      if (locateBundle) {
        const miss = readWordMiss(innerWin, hit, locateBundle, mouseX, mouseY);
        if (miss === "gap") {
          clearHighlight(innerWin);
          (innerWin as any).__hteLastLocated = null;
          (innerWin as any).__hteLastRange = null;
          (innerWin as any).__hteCachedC = null;
          return null;
        }
        if (miss) reusedMiss = true;
      }
    }
    if (!reusedMiss) {
      // 传鼠标坐标:让定位管线用真实鼠标位置(PDF 坐标 + 句内消歧),
      // 而非 A 的 range 中心(range 是浏览器度量,可能带偏差)。
      const result = await locateWord({
        reader,
        innerWin,
        word: hit.word,
        range: hit.range,
        rangeRects: hit.rangeRects ?? rangeViewportRects(hit.range),
        mouseX,
        mouseY,
        allowLocateInGap: true,
        isCurrent: session.isCurrent,
      });
      if (!session.isCurrent()) return null; // 过期,丢弃
      if (isLocateCancelled(result)) return null; // 取消不进入 miss 缓存
      // gap 不高亮但保留弹窗；同实例短时复用，坐标或 bundle 变化立即重试。
      if (result && (result as { gap?: boolean }).gap) {
        if (locateBundle) {
          writeWordMiss(innerWin, hit, locateBundle, "gap", mouseX, mouseY);
          missRecorded = true;
        }
        clearHighlight(innerWin);
        (innerWin as any).__hteLastLocated = null;
        (innerWin as any).__hteLastRange = null;
        (innerWin as any).__hteCachedC = null;
        return null;
      }
      located = result as LocatedWord | null;
    }
  } catch {
    if (!session.isCurrent()) return null; // 过期,丢弃
    if (locateBundle) {
      writeWordMiss(innerWin, hit, locateBundle, "error", mouseX, mouseY);
      missRecorded = true;
    }
    located = null;
  }
  if (!session.isCurrent()) return null; // 过期,丢弃

  if (located) {
    clearWordMiss(innerWin);
    // C 通道成功 → 更新锁定缓存并渲染 C(精确)
    (innerWin as any).__hteCachedC = {
      word: hit.word,
      range: hit.range,
      located,
    };
    applyHighlight(innerWin, hit.range, located);
    (innerWin as any).__hteLastAppliedHit = hit;
    return located;
  }

  // C 通道失败 → 查锁定缓存:同一词实例则沿用上次 C,不回退 A
  try {
    const cached = (innerWin as any).__hteCachedC as
      CachedCHit | null | undefined;
    if (
      cached &&
      cached.range &&
      cached.located &&
      isSameWordInstance(hit, { word: cached.word, range: cached.range })
    ) {
      (innerWin as any).__hteLastLocated = cached.located;
      applyHighlight(innerWin, hit.range, cached.located);
      (innerWin as any).__hteLastAppliedHit = hit;
      return cached.located;
    }
  } catch {
    /* ignore */
  }

  if (locateBundle && !reusedMiss && !missRecorded) {
    writeWordMiss(innerWin, hit, locateBundle, "null", mouseX, mouseY);
  }

  // ── 2026-08-12 隐藏 A 通道高亮 ──
  // 无缓存 / 换词且 C 定位失败 → 【不再渲染 A 通道】(range.getClientRects,
  // textLayer 浏览器度量带字体 fallback 偏差 —— 它与 C 通道高亮视觉不同,
  // 鼠标微移时 A/C 切换、错位到相邻同词,用户体验极差)。
  // C 通道失败时宁可【不高亮】也不显示带偏差的 A 高亮 —— 与用户诉求
  // "C 通道准备好之后只显示 C 通道高亮"一致。
  clearHighlight(innerWin);
  (innerWin as any).__hteLastLocated = null;
  (innerWin as any).__hteLastRange = null; // 不复活 A 高亮
  return null;
}

/**
 * 把颜色转为指定 alpha 的半透明 rgba（支持 #rgb / #rrggbb / rgb() / rgba()）。
 * 解析失败时原样返回。用于夜间模式下高亮改为半透明覆盖层，
 * 保证白色文字透过高亮依然可读。
 */
function toTranslucent(color: string, alpha: number): string {
  const c = color.trim();
  // hex: #rgb / #rrggbb
  const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3)
      h = h
        .split("")
        .map((x) => x + x)
        .join("");
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  // rgb() / rgba()
  const rgb = c.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }
  return color;
}

/** 上次实际挂载高亮的文档(per-window 单值,2026-08-12 修改 A)。
 *  高亮只可能残留在上一次挂载处(事件窗口 document 或 C 通道 pageEl 所属
 *  document),无需全局 Set 记录历史 —— 全局 Set 只增不减会长期占内存,
 *  且每次 clearHighlight 遍历全部历史文档 querySelectorAll 造成浪费。 */
function lastHighlightDoc(innerWin: Window): Document | null {
  try {
    return (
      ((innerWin as any).__hteLastMountDoc as Document | null | undefined) ??
      null
    );
  } catch {
    return null;
  }
}

/**
 * v0.4.1:判断鼠标是否仍在上一次 C 定位词的高亮区域内。
 * 用途:行尾连字符断词(ob- / scurer)的行间空隙处 caret 取词失败 → hit=null,
 * 但鼠标仍在完整词的两块高亮 rect 的外包矩形内 → 保留高亮防闪烁。
 * 实现:__hteLastLocated.rects(PDF 坐标)→ viewport 坐标 → union + 扩展 4px。
 * 无 located 或转换失败 → false(按常规移出词处理)。
 */
function shouldKeepHighlightInGap(
  innerWin: Window,
  clientX: number,
  clientY: number,
): boolean {
  try {
    const located = (innerWin as any).__hteLastLocated as
      LocatedWord | null | undefined;
    if (!located || !located.bundle || !located.rects?.length) return false;
    const { rects: vp, pageEl } = pdfRectsToViewport(
      innerWin,
      located.bundle,
      located.rects,
    );
    if (!vp.length) return false;
    let offX = 0;
    let offY = 0;
    try {
      const pr = pageEl?.getBoundingClientRect?.();
      if (pr) {
        offX = pr.left;
        offY = pr.top;
      }
    } catch {
      /* ignore */
    }
    const PAD = 4;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const r of vp) {
      left = Math.min(left, r.left);
      top = Math.min(top, r.top);
      right = Math.max(right, r.left + r.width);
      bottom = Math.max(bottom, r.top + r.height);
    }
    if (!isFinite(left)) return false;
    // 问题A修复（v0.4.x P3）：防跨行粘附——若鼠标已移到词外包矩形的
    // 垂直范围之外（且距离超过一行），不再保持。旧实现只做矩形外扩
    // 判定，行间距处的鼠标（上一行词下方 / 下一行词上方）会错误保持
    // 上一行高亮（报告 §3.3 根因）。
    const boxH = Math.max(1, bottom - top);
    const midY = (top + bottom) / 2;
    const dy = Math.abs(clientY - midY);
    if (dy > boxH * 1.5) return false; // 垂直超出词盒 1.5 倍行高 → 视为已移行
    return (
      clientX >= left - PAD &&
      clientX <= right + PAD &&
      clientY >= top - PAD &&
      clientY <= bottom + PAD
    );
  } catch {
    return false;
  }
}

/**
 * 清理高亮。⚠️ 跨文档(2026-08-12 修复):
 * C 通道高亮挂载在 pdfRectsToViewport 返回的 pageEl 上,该 pageEl 来自
 * getPdfViewerApp 递归搜索到的 PDFViewerApplication 的 page div —— 事件窗口
 * (reader.html)与 PDF 渲染窗口(viewer iframe)可能跨文档。若只清
 * innerWin.document,旧高亮残留 → 同一单词上出现两层、三层高亮。
 *
 * 2026-08-12 修改 A:只清【上次挂载文档】(__hteLastMountDoc,per-window 单值)
 * + innerWin.document。不递归遍历 iframe 树(高频 mousemove 卡顿主源),
 * 不维护全局历史 Set(内存只增不减)。
 */
function clearHighlight(innerWin: Window, preserveAppliedHit = false) {
  if (!preserveAppliedHit) (innerWin as any).__hteLastAppliedHit = null;
  // 阶段 2：正常清场只遍历本窗口实际挂载的元素；首次调用仍清扫旧版 DOM。
  if (clearTrackedHighlightElements(innerWin)) return;
  const docs = new Set<Document>();
  try {
    docs.add(innerWin.document);
  } catch {
    /* ignore */
  }
  const last = lastHighlightDoc(innerWin);
  if (last && last !== innerWin.document) docs.add(last);
  for (const d of docs) {
    try {
      const els = d.querySelectorAll(`.${HIGHLIGHT_CLASS}`);
      const oldEl = d.getElementById(HIGHLIGHT_OVERLAY_ID);
      for (const el of els) el.remove();
      if (oldEl) oldEl.remove();
    } catch {
      /* ignore */
    }
  }
  finishHighlightFallbackSweep(innerWin);
}

/* ------------------- highlight self-heal (MutationObserver) ------------------- */
/**
 * 高亮自愈：pdf.js 缩放/翻页/重排版时会重建页面 DOM（replaceChildren），
 * 挂载在 page div 下的高亮 div 被一并清掉。MutationObserver 观察高亮所在
 * pageEl 的子节点变化，检测高亮被【外部】移除后用缓存（__hteLastRange /
 * __hteLastLocated）重建。
 *
 * 五点规避设计：
 *  1. 防「高亮复活」：用户移开/划词/点击弹窗外等主动放弃路径都会清空
 *     __hteLastRange（见 clearHover / onMouseMove 移出分支 / gap 分支），
 *     自愈只在 lastRange 仍有效（用户仍在词上）时重建；
 *  2. 防自我触发死循环：_isHealing 重入保护 + 重建后 DOM 有高亮 → 短路；
 *  3. 与缩放 reflow 协同：只做兜底——DOM 中仍有高亮（reflow 已处理）→ 不动作；
 *  4. 事件风暴：回调快速短路（无 lastRange 直接 return）+ 80ms 去抖合并；
 *  5. 生命周期：applyHighlight 挂载时记录 pageEl 并迁移观察目标，
 *     cleanup 统一断开。
 */
interface HighlightObserverState {
  observer: MutationObserver | null;
  page: HTMLElement | null;
  timer: number | null;
  healing: boolean;
}
// 每个 iframe/window 独立持有观察器，避免多个 Reader 互相断开或误清理。
const highlightObservers = new Map<Window, HighlightObserverState>();

/** 断开高亮自愈观察器（cleanup / 观察目标迁移时调用）。 */
function disconnectHighlightObserver(innerWin: Window) {
  const state = highlightObservers.get(innerWin);
  if (!state) return;
  try {
    state.observer?.disconnect();
  } catch {
    /* ignore */
  }
  if (state.timer != null) {
    try {
      innerWin.clearTimeout(state.timer);
    } catch {
      /* ignore */
    }
  }
  highlightObservers.delete(innerWin);
}

/** 观察 pageEl（高亮挂载处）。换页时 pageEl 变化 → 迁移观察目标。 */
function observeHighlightPage(innerWin: Window, pageEl: HTMLElement | null) {
  try {
    if (highlightObservers.get(innerWin)?.page === pageEl) return;
    disconnectHighlightObserver(innerWin);
    if (!pageEl || typeof MutationObserver === "undefined") return;
    const state: HighlightObserverState = {
      observer: null,
      page: pageEl,
      timer: null,
      healing: false,
    };
    state.observer = new MutationObserver((mutations) => {
      try {
        // 快速短路：用户不在词上（lastRange 已清）→ 无需自愈。
        // 必须先于 hasExternalHighlightMutation 判断：textLayer 重建会产生
        // 数千条 mutation 记录，无高亮活跃时逐条 closest() 扫描纯属浪费。
        if (!(innerWin as any).__hteLastRange) return;
        if (
          !hasExternalHighlightMutation(
            mutations,
            HIGHLIGHT_CLASS,
            HIGHLIGHT_OVERLAY_ID,
          )
        ) {
          return;
        }
        if (state.timer != null) innerWin.clearTimeout(state.timer);
        state.timer = innerWin.setTimeout(() => {
          state.timer = null;
          healHighlight(innerWin);
        }, 80);
      } catch {
        /* ignore */
      }
    });
    highlightObservers.set(innerWin, state);
    state.observer.observe(pageEl, { childList: true, subtree: true });
  } catch {
    /* ignore */
  }
}

/** 自愈：DOM 无高亮但缓存仍有效（用户仍在词上）→ 用缓存重建。 */
function healHighlight(innerWin: Window) {
  try {
    const state = highlightObservers.get(innerWin);
    if (state?.healing) return;
    // 跨文档检查(2026-08-12 修复):高亮可能挂在 viewer iframe 的 pageEl
    // 而非事件窗口 reader.html —— 只查 innerWin.document 会误判"无高亮",
    // 导致观察器每次 pageEl 变化都重建一层 → 同一单词多层高亮累积。
    let hasHighlight = false;
    try {
      const docs = new Set<Document>();
      docs.add(innerWin.document);
      const last = lastHighlightDoc(innerWin);
      if (last) docs.add(last);
      for (const d2 of docs) {
        if (d2.querySelector(`.${HIGHLIGHT_CLASS}, #${HIGHLIGHT_OVERLAY_ID}`)) {
          hasHighlight = true;
          break;
        }
      }
    } catch {
      /* ignore */
    }
    if (hasHighlight) return; // DOM 中仍有高亮 → 由正常流程 / reflow 负责
    const range = (innerWin as any).__hteLastRange as Range | null | undefined;
    if (!range) return; // 用户已移开，不复活
    const located = (innerWin as any).__hteLastLocated as
      LocatedWord | null | undefined;
    // 2026-08-12 隐藏 A 通道:无 located(C 失败)时不复活 A 高亮(range
    // getClientRects 带 textLayer 偏差)—— 与 highlightHit 一致。
    if (!located) return;
    if (state) state.healing = true;
    try {
      applyHighlight(innerWin, range, located);
    } finally {
      if (state) state.healing = false;
    }
  } catch {
    /* ignore */
  }
}

/* ----------------------------- translate + popup ----------------------------- */

/** 让点击加词的等待方在成功和失败终态都能立即继续，避免失败后空等超时。 */
function settleWordButtonTranslation(
  btn: HTMLButtonElement | null,
  result: string,
  phon = "",
): void {
  if (!btn) return;
  btn.dataset.trResult = result;
  btn.dataset.phon = phon;
  btn.dataset.trReady = "1";
  try {
    const resolve = (btn as any)._trReadyResolve as
      | ((value: string) => void)
      | undefined;
    (btn as any)._trReadyResolve = null;
    resolve?.(result);
  } catch {
    /* ignore */
  }
}

async function doTranslate(
  innerWin: Window,
  reader: _ZoteroTypes.ReaderInstance,
  word: string,
  lastWordRef: { get: () => string; set: (v: string) => void },
  contextLineRef: { get: () => string; set: (v: string) => void },
  range?: Range,
) {
  if (word !== lastWordRef.get()) return; // user already moved away
  dbg(`translating word="${word}"`);

  // 防弹窗在加载过程中被替换（v0.3.4 用户需求）：
  // 旧弹窗未翻译完成时新 doTranslate 不创建新弹窗，记录 pending 等旧完成后再处理。
  // 旧弹窗稳定显示 → 用户感知「加载期间弹窗不跟随鼠标」；旧完成后立即用 pending 词
  // 替换弹窗（一次完整切换，非加载中跳动）。
  const existing = innerWin.document.getElementById(
    POPUP_ID,
  ) as HTMLElement | null;
  if (existing && (existing as any).__hteTranslating) {
    // 同词 cache hit 由 translateWord 内部处理，这里只记录不同词
    if (existing.dataset.word !== word) {
      (existing as any).__htePending = {
        word,
        range,
        lastWordRef,
        contextLineRef,
        reader,
        innerWin,
      };
    }
    return;
  }

  const { fontSize, lineHeight } = getTranslateFontPrefs();
  // 弹窗创建时总是重新检测主题：Zotero 9 / zotero-style 6 的主题事件可能
  // 无法触发 watcher，缓存会让新弹窗沿用旧主题。强制刷新保证新弹窗即当前主题。
  _cachedDark = isDarkMode(innerWin);
  const tc = getThemeColors(innerWin);
  const doc = innerWin.document;

  // Build popup shell.
  clearPopup(innerWin);
  // 字距/词距隔离规则(见 ensurePopupSpacingStyle 注释):必须在弹窗挂载前
  // 就位,避免 SDT 的 body * 规则先命中造成一帧排版跳动。
  try {
    ensurePopupSpacingStyle(doc);
  } catch (e) {
    dbg(`ensurePopupSpacingStyle error: ${String((e as any)?.message || e)}`);
  }
  const popup = doc.createElement("div");
  popup.id = POPUP_ID;
  popup.dataset.word = word;
  // 翻译未完成标记：期间新 doTranslate 检测到该标记会记录 pending 而不替换弹窗
  (popup as any).__hteTranslating = true;
  popup.style.cssText = [
    "position:fixed",
    // zoom:normal(2026-08-22):SDT 模式下弹窗挂 SDT doc.body,被
    // body > :not(#annotation-overlay) { zoom:var(--scale,1) } 命中 ——
    // positionPopup 写入的 left/top 是 getBoundingClientRect 视觉坐标,
    // 再被 zoom 放大即双重缩放,缩放字体后弹窗漂移/变大。inline
    // zoom:normal 抵消;PDF 模式下无此规则,normal 为默认值无副作用。
    "zoom:normal",
    "z-index:2147483647",
    "max-width:380px",
    "background:var(--hte-bg, #ffffff)",
    "border:1px solid var(--hte-border, #d4d4d4)",
    "border-radius:8px",
    "box-shadow:var(--hte-shadow, 0 4px 12px rgba(0,0,0,0.15))",
    "padding:6px 8px",
    // 显式无衬线 UI 字体栈(2026-08-22):与 Zotero reader.css body 的
    // font-family 完全一致。原先 inherit 在阅读模式会继承 SDT 正文的
    // Georgia 衬线体(SDT :root 规则),导致同一弹窗两种模式观感不一致;
    // inline 声明优先级高于任何样式表规则,两种模式统一为 PDF 模式观感。
    "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif",
    // 行高隔离(2026-08-22):阅读模式 SDT 的行高规则会沿继承链进入弹窗,
    // 未显式设行高的单词行/状态行被撑高 → 单词与译文间距、弹窗整体高度
    // 跟随阅读模式行距变化。inline normal 切断继承链;被 SDT body * 直接
    // 命中的后代由 ensurePopupSpacingStyle 的 ID 选择器规则兜底;译文行
    // 保留自身显式 ZPPT lineHeight,不受影响。
    "line-height:normal",
    "transition:background-color .2s, border-color .2s, color .2s",
  ].join(";");
  // 主题色板写入 CSS 变量必须在 cssText 赋值之后（cssText 会整体替换 style 属性）
  applyThemeVars(popup, tc);

  const raw = doc.createElement("div");
  raw.textContent = word;
  raw.style.cssText =
    "color:var(--hte-raw, #666666);font-size:12px;margin-bottom:0;word-break:break-word;transition:color .2s;";

  const status = doc.createElement("div");
  status.textContent = getString("hover-popup-translating");
  status.style.cssText =
    "color:var(--hte-status, #888888);font-size:12px;font-style:italic;transition:color .2s;";

  const result = doc.createElement("div");
  result.style.cssText = `color:var(--hte-primary, #1a1a1a);white-space:pre-wrap;word-break:break-word;font-size:${fontSize}px;line-height:${lineHeight};font-weight:400;padding-left:2px;transition:color .2s;`;

  // Flex row: left column (word + translation) + right circular button.
  // 双弹窗(2026-08-23):字典释义已独立为释义弹窗，主弹窗不再被释义撑宽，
  // 完整模式的 width:fit-content 特例退役——两种模式 row 样式统一，
  // + 按钮位置天然一致。
  const isFullMode = getPref("translateDisplayMode") === "full";
  const row = doc.createElement("div");
  row.dataset.hteRow = "1"; // 核心区标记（syncPopupLayout 按实际位置调整布局用）
  row.style.cssText = "display:flex;align-items:center;gap:6px;";

  const leftCol = doc.createElement("div");
  leftCol.style.cssText = "flex:1;min-width:0;";

  leftCol.appendChild(raw);
  leftCol.appendChild(status);
  leftCol.appendChild(result);
  row.appendChild(leftCol);
  popup.appendChild(row);
  // 双弹窗(2026-08-23):完整模式字典释义独立为释义弹窗（在
  // fillDictionaryResult 成功返回时惰性创建），主弹窗不再内嵌释义区；
  // 简译模式保留空 dictArea（syncPopupLayout 守卫兼容，行为不变）。
  let dictArea: HTMLElement | null = null;
  if (!isFullMode) {
    dictArea = doc.createElement("div");
    dictArea.dataset.hteDict = "1"; // 释义区标记（syncPopupLayout 调整用）
    popup.appendChild(dictArea);
  }

  doc.body?.appendChild(popup);

  // +生词本 button — create immediately with the popup shell, before
  // translation completes.  Keep a ref so auto-add can drive states.
  const wordBtn = maybeAddWordButton(
    innerWin,
    row,
    word,
    "hover",
    reader,
    range,
    contextLineRef.get(),
  );
  // 发音按钮 — 与 +按钮 同时创建（出现时机参考+按钮）。音频 URL 翻译完成后填充。
  const pronBtn = maybeAddPronunciationButton(innerWin, row, wordBtn);

  // 竖向分割线已移除（2026-08-23 用户需求），但保持原有间距：分割线时代
  // 文字↔按钮 = gap 6px + 线 + gap 6px ≈ 13px。现改为在靠文字一侧的按钮上
  // 加 7px margin（+row gap 6px ≈ 13px），视觉间距不变。
  const btnGroupFirst = wordBtn || pronBtn;
  const btnGroupLast = pronBtn || wordBtn;
  if (btnGroupFirst && btnGroupLast && btnGroupLast.parentNode === row) {
    const leftMode =
      ((getPref("wordButtonPosition") as string) || "right") === "left";
    // 右侧按钮模式：文字在左 → 第一个按钮（最靠近文字）加左 margin；
    // 左侧按钮模式：文字在右 → 最后一个按钮（最靠近文字）加右 margin。
    if (leftMode) {
      btnGroupLast.style.marginRight = "6px";
    } else {
      btnGroupFirst.style.marginLeft = "6px";
    }
  }

  // Position anchored to the word's Range bounding box (same coordinates as the
  // highlight) so the popup stays close to the hovered word; falls back to the
  // last mouse position when no range is available.  Called after the popup is
  // in the document so its real size can be measured.
  try {
    positionPopup(innerWin, popup, range);
  } catch (e) {
    // 定位异常绝不能让弹窗停在左上角——记录日志，回退到默认位置
    dbg(`initial position error: ${String((e as any)?.message || e)}`);
    popup.style.left = "4px";
    popup.style.top = "4px";
  }
  // 保存锚点 Range，供翻译完成/释义填充后的重新定位使用
  (popup as any).__hteRange = range;
  // 保存锚点 located 快照（v0.3.4 修复弹窗跟随鼠标跑偏）：
  // positionPopup 优先用本快照（创建时的词），不再被后续 __hteLastLocated
  // （鼠标移到新词后更新）拖走——弹窗锚定锁定到创建时的词。
  (popup as any).__hteLocated = (innerWin as any).__hteLastLocated ?? null;
  // 问题2(2026-08-23):鼠标移入弹窗反向高亮所属单词 —— 绑定提前到弹窗
  // 挂载后立即生效,翻译加载期间移入也可显示高亮(用户需求 2026-08-23)。
  bindPopupAnchorHighlight(innerWin, popup);

  // 间距恒定修正：positionPopup 在翻译开始前调用，此时弹窗是「翻译中」高度；
  // 译文/释义填充后弹窗尺寸变化，若不重新定位，多行译文会向下延伸而盖住单词。
  // ① ResizeObserver 兜底：任何尺寸变化（翻译完成、full 模式释义填充、+按钮
  //    状态变化等）都重新定位；② 主流程也在翻译完成/释义填充后显式重定位。
  try {
    const ro = new ResizeObserver(() => {
      try {
        dbg(
          `popup resized to ${popup.offsetWidth}x${popup.offsetHeight}, repositioning`,
        );
        repositionHoverPopup(innerWin, popup, range);
      } catch (e) {
        dbg(
          `popup resize reposition error: ${String((e as any)?.message || e)}`,
        );
      }
    });
    ro.observe(popup);
    (popup as any).__hteResizeObserver = ro;
    dbg(
      `popup resize observer created (${popup.offsetWidth}x${popup.offsetHeight})`,
    );
  } catch (e) {
    dbg(`ResizeObserver unavailable: ${String((e as any)?.message || e)}`);
  }

  // 双弹窗并行优化(2026-08-23):完整模式的词典释义查询与主翻译同时发射，
  // 不再等简译返回后再查（原串行 = 两段网络延迟叠加，释义明显偏慢）。
  // 安全性：fillDictionaryResult 写回前校验 popup.dataset.word === word，
  // 用户提前移走时结果被丢弃；简译模式下不发射，零开销。
  if (isFullMode) {
    void fillDictionaryResult(word, reader, doc, fontSize, lineHeight);
  }

  // Perform translation via Translate for Zotero.
  let tr: any;
  // 完整字典结果（fetchDictResult）：提升到函数级，供音标/音频/自动发音共用。
  let dictResult: any = null;
  // +生词本按钮可能在翻译完成前就被点击——把翻译 Promise 挂在按钮上，
  // 点击时若翻译未完成则等待其完成（见 maybeAddWordButton click 处理）。
  const setTrPromise = (p: Promise<any>) => {
    try {
      if (wordBtn) (wordBtn as any)._trPromise = p;
    } catch {
      /* ignore */
    }
    return p;
  };
  // 本地 CSV/Zotero 笔记及注释需要完整词典时，与简译并行请求，避免把两段
  // 网络等待串成一次加词延迟。fetchDictResult 自身去重并缓存失败淘汰。
  const needDictForAnnotation =
    getPref("enableAnnotationSync") && getPref("enableAnnotationTranslate");
  const syncToLocal = getPref("syncToLocal") as string;
  const needFullDictForWordbook =
    !!wordBtn &&
    (getPref("wordbookPlatform") === "local" ||
      getPref("wordbookPlatform") === "zotero" ||
      syncToLocal === "local" ||
      syncToLocal === "zotero" ||
      needDictForAnnotation);
  // 词典查询词形：目标为本地生词表/Zotero 笔记（主平台或同步至本地）时遵循
  // 「词形选择(本地)」(lemmaModeLocal)，与主平台「词形选择」(lemmaMode) 相互独立。
  const localLemmaActive =
    getPref("wordbookPlatform") === "local" ||
    getPref("wordbookPlatform") === "zotero" ||
    syncToLocal === "local" ||
    syncToLocal === "zotero";
  const dictWord =
    (localLemmaActive
      ? (getPref("lemmaModeLocal") as string)
      : (getPref("lemmaMode") as string)) === "lemma"
      ? toLemma(word)
      : word;
  const wordbookDictPromise =
    needFullDictForWordbook &&
    (getPref("translateEngine") !== "dict" || dictWord !== word)
      ? fetchDictResult(dictWord, reader)
      : null;

  if (getPref("translateEngine") === "dict") {
    // Dict engine (faster): query dictSource and extract first definition.
    // 直接查询用户悬停的原文词，不做词形还原——词形还原（lemmaMode）只用于
    // 「加生词本」流程（下方 wordBtn 路径）。悬停翻译要查的是当前悬停的具体词
    // （如 imager），还原成词根（imag）会查到无关词条（如 imag 的「复数虚部」）
    // 或查空导致回退显示完整词典条目。
    const dictPromise = (async () => {
      const dictR = await fetchDictResult(word, reader);
      // 保留完整词典响应供加词/注释使用。tr.result 只是弹窗首条简释，
      // 不能用简释或音标反推完整释义。
      dictResult = dictR;
      if (dictR?.result) {
        const short = extractFirstDefinition(dictR.result, dictR.service);
        if (short) {
          return {
            ok: true,
            result: short,
            task: { audio: dictR.audio },
          };
        }
        // 字典引擎简译提取为空（如科林斯/海词对部分词条首义为空、
        // 词典结果结构异常等）→ 回退翻译引擎兜底，避免弹窗显示「(无译文)」。
        // 注意：forceTranslateEngine=true 强制直接用翻译源，避免再走词典源
        // 拿到相同词典条目；audio 由翻译 task 提供。
        dbg(
          `dict engine: empty first definition for "${word}" (service=${dictR.service}), ` +
            `falling back to translate engine`,
        );
        return translateWord(word, reader, true);
      }
      return translateWord(word, reader);
    })();
    // 整个 dict 流程挂到按钮（含 fetchDictResult 阶段）
    setTrPromise(dictPromise);
    tr = await dictPromise;
  } else {
    tr = await setTrPromise(translateWord(word, reader));
  }
  if (doc.getElementById(POPUP_ID) !== popup) return; // 已被其他流程替换/关闭

  // 无论新旧词是否相同，都必须先解除 translating 并消费 pending；否则旧请求
  // 在换词后返回会永久锁死弹窗，新词只能不断覆盖 pending、永远无法显示。
  const pending = finishPopupRequest<{
    word: string;
    range?: Range;
    lastWordRef: any;
    contextLineRef: any;
    reader: any;
    innerWin: Window;
  }>(popup, word);
  if (pending) {
    void doTranslate(
      pending.innerWin,
      pending.reader,
      pending.word,
      pending.lastWordRef,
      pending.contextLineRef,
      pending.range,
    );
    return;
  }
  if (word !== lastWordRef.get()) {
    schedulePopupAutoClose(innerWin);
    return; // 无 pending 的过期结果不再写入 UI
  }

  if (!tr.ok) {
    // 失败也是翻译终态：正在等待的加词点击应立即走“缺释义/稍后重试”
    // 流程，而不是再等待一个永远不会到来的 _trReady 信号。
    settleWordButtonTranslation(wordBtn, "");
    status.textContent =
      tr.error === "no-engine"
        ? getString("hover-popup-no-engine")
        : tr.result || getString("hover-popup-empty");
    schedulePopupAutoClose(innerWin);
    return;
  }
  status.textContent = "";
  result.textContent = tr.result || getString("hover-popup-empty");
  // 译文已填入 → 显式重定位一次，保持与单词固定间距（多行译文不盖住单词）
  repositionHoverPopup(innerWin, popup, range);

  // For local platform, fetch full dictionary result for exp + phon
  let expText = (tr.result || "").trim();
  let phonText = "";
  if (needFullDictForWordbook) {
    // 词典请求已在简译开始前发射；词头相同时复用词典引擎上面的响应。
    // 重查失败可保留原词完整响应，但不能把首条简释误当完整释义。
    if (wordbookDictPromise) {
      dictResult = (await wordbookDictPromise) || dictResult;
    }
    if (dictResult?.result) {
      expText = dictResult.result.trim();
      // Extract phon from dict task's audio (first entry only, single IPA)
      if (dictResult.audio.length > 0) {
        const raw = (dictResult.audio[0].text || "").trim();
        if (raw) phonText = stripAudioText(raw);
      }
      // Fallback: try to extract phon from the dict result text
      if (!phonText) phonText = extractPhonetic(dictResult.result);
    }
    // Fallback: try main translate task's audio
    if (!phonText && tr.task?.audio?.length > 0) {
      const raw = (tr.task.audio[0].text || "").trim();
      if (raw) phonText = stripAudioText(raw);
    }
    // Fallback: try tr.result text
    if (!phonText) phonText = extractPhonetic(tr.result || "");
    // Wrap single IPA in /.../ format
    if (phonText) phonText = "/" + phonText + "/";
  }

  // Store translation data on button for wordbook addition. 同时唤醒点击
  // 处理器；成功和上面的失败分支共用同一个终态信号，不使用轮询。
  settleWordButtonTranslation(wordBtn, expText, phonText);

  // ── 发音功能：音频 URL 链收集（需求一/二/三共用） ──
  // 优先级（用户需求，弹窗与面板统一的三级链）：
  //   1. 当前词典源的真人发音：tr.task.audio[0].url 优先（查询的是【原始
  //      取词单词】，dict 引擎下必有）；dictResult.audio[0].url 补充
  //      （还原词 dictWord 的音频，仅当 tr.task.audio 为空时使用）
  //   2. 有道 TTS 合成（国内可达）
  //   3. Google TTS 合成（最终兜底）
  // playAudio 依次尝试，前一来源加载失败自动切换下一个。
  const audioUrls: string[] = [];
  const realUrl =
    (tr.task?.audio?.length > 0 &&
      tr.task.audio[0].url &&
      tr.task.audio[0].url) ||
    (dictResult?.audio?.length > 0 && dictResult.audio[0].url) ||
    "";
  if (realUrl) audioUrls.push(realUrl);
  // TTS 兜底链（有道 → Google），覆盖词典查不到词条的场景
  if (isSingleEnglishWord(word)) {
    const ttsWord = getPref("lemmaMode") === "lemma" ? toLemma(word) : word;
    audioUrls.push(...buildTtsFallbackUrls(ttsWord, "en"));
  }
  const audioUrl = audioUrls[0] || "";

  // 发音按钮：填充音频 URL 链（点击播放，失败自动切换兜底）
  if (pronBtn && audioUrls.length > 0) {
    pronBtn.dataset.audioUrls = JSON.stringify(audioUrls);
  }
  // 发音诊断：发音相关功能启用时记录音频来源情况（帮助定位无声音问题）
  if (
    pronBtn ||
    getPref("enableAutoPronunciation") ||
    getPref("pronunciationShortcut")
  ) {
    try {
      Zotero.debug(
        `[hover-translate-eudic] audio ${audioUrl ? "ok" : "EMPTY"} ` +
          `(real=${audioUrl ? "yes" : "no"}, chain=${audioUrls.length}, ` +
          `task.audio=${tr.task?.audio?.length ?? 0}, ` +
          `dict.audio=${dictResult?.audio?.length ?? 0})`,
      );
    } catch {
      /* ignore */
    }
  }
  // 发音快捷键：记录当前活跃发音数据（弹窗清除时清空）
  if (audioUrls.length > 0) {
    setActivePron({ audioUrls, win: innerWin, pronBtn: pronBtn || null });
  } else {
    setActivePron(null);
  }
  // 自动发音（需求二）：不依赖发音按钮开关；播放成功时按钮做按下反馈。
  // 播放中状态：自动发音同样显示均衡器动画（与点击路径一致）。
  if (getPref("enableAutoPronunciation") && audioUrls.length > 0 && pronBtn) {
    setPronPlaying(pronBtn, true);
    playAudio(audioUrls, innerWin, pronBtn, (playing) => {
      if (!playing) setPronPlaying(pronBtn, false);
    });
  } else if (getPref("enableAutoPronunciation") && audioUrls.length > 0) {
    playAudio(audioUrls, innerWin);
  }

  // Append any extra tasks the engine already returned.
  const extraTasks: any[] = tr.task?.extraTasks || [];
  for (const et of extraTasks) {
    if (et && et.result) {
      appendExtraResult(doc, popup, et.result, fontSize, lineHeight);
    }
  }

  // 双弹窗:full 模式词典查询已在主翻译发起时并行发射（见上方），
  // 此处不再重复查询。

  // extraTasks 与 full 模式释义可能已同步填充 → 再重定位一次
  repositionHoverPopup(innerWin, popup, range);

  // Start auto-close timer now that the translation is visible.
  schedulePopupAutoClose(innerWin);
  // 交互优化（v0.3.4）：鼠标移入弹窗 → 暂停自动关闭倒计时；移出 → 恢复。
  // 倒计时是「绝对截止时刻」语义：暂停期间即使已超时也不关闭（冻结剩余时间），
  // 移出后 _resumeAutoClose 按剩余时间恢复，超时则立即关闭。
  bindPopupHoverPause(innerWin, popup);

  // Auto-add mode: drive the button through the same states as a click.
  if (
    getPref("enableEudicSync") &&
    getPref("addWordMode") === "auto" &&
    isSingleEnglishWord(word) &&
    wordBtn
  ) {
    void autoAddWordWithButton(
      word,
      wordBtn,
      expText,
      phonText,
      reader,
      range,
      contextLineRef.get(),
    );
  }
}

/** Run an auto-add and reflect the result on the button (mirrors manual click). */
async function autoAddWordWithButton(
  word: string,
  btn: HTMLButtonElement,
  trResult?: string,
  phonText?: string,
  reader?: _ZoteroTypes.ReaderInstance,
  range?: Range,
  /** 例句原文（PDF 上下文句子），成功加词后写入记忆 JSON ctx（M2）。 */
  contextLine?: string,
) {
  const win = btn.ownerDocument?.defaultView as Window | null;
  // 用户在翻译完成前已手动点击时，不再重复发起一次自动加词。
  if (btn.dataset.addState !== "idle" || btn.hasAttribute("disabled")) return;
  if (win) cancelPopupAutoClose(win);
  btn.innerHTML = LOADING_ICON_SVG;
  btn.dataset.addState = "loading";
  btn.setAttribute("disabled", "true");
  try {
    const annotationCtx = win
      ? await buildAnnotationCtxFromButton(win, btn, reader, range, word)
      : undefined;
    const ok = await addWordToEudic(
      word,
      trResult || "",
      phonText || "",
      annotationCtx,
      contextLine,
    );
    btn.dataset.addState = ok ? "success" : "error";
    btn.textContent = ok ? "✓" : "✗";
    btn.style.color = ok ? "#22c55e" : "#ef4444";
    btn.style.borderColor = ok ? "#22c55e" : "#ef4444";
  } catch (e) {
    btn.dataset.addState = "error";
    btn.textContent = "✗";
    btn.style.color = "#ef4444";
    btn.style.borderColor = "#ef4444";
    dbg(`auto-add failed: ${String((e as any)?.message || e)}`);
  } finally {
    // 异常路径也必须恢复倒计时和按钮，否则弹窗永久停留且无法重试。
    if (win) resumePopupAutoClose(win);
    setTimeout(() => {
      btn.innerHTML = PLUS_ICON_SVG;
      btn.dataset.addState = "idle";
      btn.style.color = "var(--hte-raw, #666666)";
      btn.style.borderColor = "var(--hte-btn-border, rgba(130,130,130,0.38))";
      btn.removeAttribute("disabled");
    }, 1000);
  }
}

/**
 * 交互优化（v0.3.4）：鼠标移入弹窗暂停自动关闭倒计时，移出恢复。
 *
 * 语义：自动关闭是「绝对截止时刻」（__hoverCloseExpiry）倒计时——
 *  - 移入弹窗（mouseenter）：_cancelAutoClose 清除定时器，冻结剩余时间，
 *    即使已超截止时刻也不关闭（用户在阅读弹窗内容/操作按钮）；
 *  - 移出弹窗（mouseleave）：_resumeAutoClose 按原截止时刻重新起算，
 *    剩余时间为正 → 继续倒计时；已超时 → 立即关闭（符合"等鼠标移开再关闭"）。
 *
 * 边界处理：
 *  - 弹窗创建时鼠标可能已在弹窗内（弹窗覆盖指针位置）→ 用 __hoverLastPos
 *    初始检查，命中则直接暂停；
 *  - 弹窗销毁（clearPopup）时监听器随元素移除，无残留；
 *  - 暂停期间 +按钮 的反馈循环 guard 不参与（timer 已清除）。
 */
function bindPopupHoverPause(innerWin: Window, popup: HTMLElement) {
  try {
    let paused = false;
    // 重置残留标记：上个弹窗销毁后标记可能残留 true，会导致新弹窗的
    // _resumeAutoClose 被守卫拦截（永不自动关闭）。
    (innerWin as any).__htePopupHoverPaused = false;
    const setPaused = (v: boolean) => {
      paused = v;
      // 窗口级标记：_resumeAutoClose 据此判断鼠标是否仍在弹窗上
      // （按钮点击内部也会调用 _resumeAutoClose，鼠标未移出时不应恢复倒计时）
      (innerWin as any).__htePopupHoverPaused = v;
    };
    popup.addEventListener("mouseenter", () => {
      if (paused) return;
      setPaused(true);
      cancelPopupAutoClose(innerWin);
    });
    popup.addEventListener("mouseleave", () => {
      if (!paused) return;
      setPaused(false);
      resumePopupAutoClose(innerWin);
    });
    // 初始检查：弹窗刚创建时鼠标可能已在弹窗区域内（弹窗较大覆盖指针）
    const pos = (innerWin as any).__hoverLastPos as
      { x: number; y: number } | undefined;
    if (pos && typeof pos.x === "number" && typeof pos.y === "number") {
      const r = popup.getBoundingClientRect();
      if (
        pos.x >= r.left &&
        pos.x <= r.right &&
        pos.y >= r.top &&
        pos.y <= r.bottom
      ) {
        setPaused(true);
        cancelPopupAutoClose(innerWin);
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * 问题2(2026-08-23):鼠标移入翻译弹窗 → 反向高亮弹窗所属单词;
 * 移出弹窗清除,恢复"离词无高亮"原状。
 *
 * 实现:复用 bindPopupHoverPause 已挂载 mouseenter/mouseleave 的时机,
 * 用弹窗创建时锁定的 __hteLocated(C 通道快照)走 mountLocatedHighlight
 * 纯渲染 —— live viewport 换算,滚动/缩放后位置依然正确。不写
 * __hteLastLocated/__hteLastRange/C 锁定,取词管线状态零污染。
 * 注:联动高亮不接自愈 observer —— 悬停弹窗期间缩放导致 textLayer 重建时,
 * 高亮可能被清掉一次,鼠标微动即恢复常态,可接受。
 */
/**
 * 重渲染联动高亮(若在显示中):SDT 缩放字体/滚动后,fixed 覆盖层停留
 * 旧坐标,需按当前几何重建。由 SDT 属性观察器与滚动 rAF 同步调用。
 */
function remountAnchorHighlight(innerWin: Window) {
  try {
    const popup = (innerWin as any).__hteAnchorPopup as HTMLElement | null;
    if (!popup || innerWin.document.getElementById(POPUP_ID) !== popup) return;
    const located = (popup as any).__hteLocated as
      LocatedWord | null | undefined;
    const r = (popup as any).__hteRange as Range | null | undefined;
    clearHighlight(innerWin);
    if (located?.rects?.length && located.bundle) {
      mountLocatedHighlight(innerWin, located);
    } else if (r) {
      mountRangeHighlight(innerWin, r);
    }
  } catch {
    /* ignore */
  }
}

function bindPopupAnchorHighlight(innerWin: Window, popup: HTMLElement) {
  try {
    let shown = false;
    const render = () => {
      // 延迟到本帧事件处理完毕再判定:进入弹窗时 mouseenter 先于 mousemove,
      // 此刻 __hteLastRange 可能仍是"上一个词"的残留(离词清除尚未执行)。
      // 推迟一拍后:若用户真仍在词上(__hteLastRange 有效)→ 跳过;否则渲染。
      innerWin.setTimeout(() => {
        try {
          if (shown) return;
          const lr = (innerWin as any).__hteLastRange;
          const located = (popup as any).__hteLocated as
            LocatedWord | null | undefined;
          // 用户仍在词上(正常取词高亮在位) → 不叠加联动高亮
          if (lr) return;
          clearHighlight(innerWin); // 清残留(含上次联动)
          // 优先 C 通道快照(PDF 模式,缩放不变);无快照(阅读模式 SDT /
          // gap 保持路径)→ 回退弹窗锁定的 Range 直接渲染
          const r = (popup as any).__hteRange as Range | null | undefined;
          if (located?.rects?.length && located.bundle) {
            mountLocatedHighlight(innerWin, located);
            shown = true;
          } else if (r) {
            shown = mountRangeHighlight(innerWin, r);
          }
          // 窗口级登记:供 SDT 缩放属性观察器 / 滚动 rAF 同步在取词状态已断
          // (__hteLastRange 为空)时重渲染联动高亮 —— 否则悬停弹窗期间缩放
          // 字体/滚动后,fixed 覆盖层停留旧坐标(用户报告 2026-08-23)。
          (innerWin as any).__hteAnchorPopup = shown ? popup : null;
        } catch {
          /* ignore */
        }
      }, 0);
    };
    const clear = () => {
      if (!shown) return;
      shown = false;
      try {
        (innerWin as any).__hteAnchorPopup = null;
        clearHighlight(innerWin);
      } catch {
        /* ignore */
      }
    };
    popup.addEventListener("mouseenter", render);
    popup.addEventListener("mouseleave", clear);
    // 弹窗销毁时若鼠标仍在其上(mouseleave 不会触发),由 clearPopup 调用兜底
    (popup as any).__hteAnchorClear = clear;
  } catch {
    /* ignore */
  }
}

/** Auto-close the hover popup after a delay (keeps it clickable meanwhile).
 *  Stores the expiry timestamp so the timer can be paused & resumed
 *  later (e.g. while a button feedback cycle is in progress). */
function schedulePopupAutoClose(innerWin: Window) {
  const win = innerWin;
  const delay = Number(getPref("popupAutoCloseDelay")) || 0;
  if (delay <= 0) return; // 0 = never auto-close
  const expiry = Date.now() + delay * 1000;
  (win as any).__hoverCloseExpiry = expiry;
  try {
    win.clearTimeout((win as any).__hoverCloseTimer);
  } catch {
    /* ignore */
  }
  _armCloseTimer(win, expiry);
}

/** Internal: arm a setTimeout that fires at `expiry` (absolute ms).
 *  Loading/success/error states keep the popup alive until the feedback cycle
 *  finishes.  The expected popup identity prevents a stale timer from closing
 *  a newer popup which happens to reuse the same DOM id. */
function _armCloseTimer(
  win: Window,
  expiry: number,
  expectedPopup: Element | null = win.document.getElementById(POPUP_ID),
  delayOverride?: number,
) {
  const remaining = delayOverride ?? Math.max(0, expiry - Date.now());
  (win as any).__hoverCloseTimer = win.setTimeout(() => {
    const popup = win.document.getElementById(POPUP_ID);
    if (!popup || popup !== expectedPopup) return;
    // 加号与加载态均为 SVG，不能用 textContent 判断状态；使用独立标记。
    const btn = popup.querySelector(
      "button[data-hte-word-btn]",
    ) as HTMLButtonElement | null;
    if (btn && btn.dataset.addState !== "idle") {
      // 网络慢时也不能一秒后强制销毁正在加词的弹窗。每秒复核一次，
      // 成功/失败反馈恢复 idle 后才按原截止时间关闭。
      _armCloseTimer(win, expiry, popup, 1000);
      return;
    }
    clearPopup(win);
  }, remaining);
}

/** Pause the auto-close timer (clear the timeout but keep the expiry
 *  so it can be resumed later). 导出供 pronunciation 快捷键路径复用。 */
export function cancelPopupAutoClose(innerWin: Window) {
  try {
    innerWin.clearTimeout((innerWin as any).__hoverCloseTimer);
  } catch {
    /* ignore */
  }
}

/** Resume a paused auto-close timer. Uses the original expiry; the
 *  button-state guard inside _armCloseTimer may keep the popup alive
 *  even if the original deadline has passed. 导出供 pronunciation 复用。 */
export function resumePopupAutoClose(innerWin: Window) {
  const win = innerWin;
  // 鼠标仍在弹窗上（bindPopupHoverPause 暂停中）→ 不恢复倒计时，
  // 等鼠标真正移出（mouseleave 会置 false 并调用本函数）。
  if ((win as any).__htePopupHoverPaused) return;
  const expiry = (win as any).__hoverCloseExpiry as number | undefined;
  if (expiry == null) return;
  try {
    win.clearTimeout((win as any).__hoverCloseTimer);
  } catch {
    /* ignore */
  }
  // Always re-arm — the button-state guard inside _armCloseTimer
  // will handle the case where the timer has already expired.
  _armCloseTimer(win, expiry);
}

/** Append an extra result block (dictionary entry, etc.) to the popup. */
function appendExtraResult(
  doc: Document,
  popup: HTMLElement,
  text: string,
  fontSize: string,
  lineHeight: string,
  /** 分割线方向：top=分隔线在释义上方（释义位于核心区下方时）；bottom=在释义下方（释义位于核心区上方时） */
  dividerPos: "top" | "bottom" = "top",
) {
  const ex = doc.createElement("div");
  // 翻译服务返回的是不可信网络文本。即使以后调用方要求富文本，也不能把
  // 原始响应直接注入 privileged reader document。
  ex.textContent = text;
  const divider =
    dividerPos === "bottom"
      ? "margin-bottom:4px;border-bottom:1px solid var(--hte-divider, #e0e0e0);padding-bottom:4px;"
      : "margin-top:4px;border-top:1px solid var(--hte-divider, #e0e0e0);padding-top:4px;";
  ex.style.cssText = `color:var(--hte-secondary, #555555);white-space:pre-wrap;word-break:break-word;font-size:${fontSize}px;line-height:${lineHeight};${divider}transition:color .2s;`;
  popup.appendChild(ex);
}

/** Full mode: query Translate for Zotero's dictionary service and append. */
async function fillDictionaryResult(
  word: string,
  reader: _ZoteroTypes.ReaderInstance,
  doc: Document,
  fontSize: string,
  lineHeight: string,
) {
  const pdf = (Zotero as any).PDFTranslate;
  if (!pdf || !pdf.api || typeof pdf.api.translate !== "function") return;
  // Read pdf-translate's dict source. On a cold start our plugin may
  // load before pdf-translate has registered its pref defaults, so retry
  // once after a short delay if the value is missing.
  let dictSource: string = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const enabled = Zotero.Prefs.get(
        "extensions.zotero.ZoteroPDFTranslate.enableDict",
        true,
      ) as boolean;
      if (!enabled) {
        dbg("fillDictionaryResult: dict disabled in pdf-translate");
        return;
      }
      dictSource =
        (Zotero.Prefs.get(
          "extensions.zotero.ZoteroPDFTranslate.dictSource",
          true,
        ) as string) || "";
    } catch {
      /* ignore */
    }
    if (dictSource) break;
    if (attempt === 0) await new Promise((r) => setTimeout(r, 200));
  }
  if (!dictSource) {
    dbg("fillDictionaryResult: dictSource still empty after retry, skipping");
    return;
  }
  try {
    // 与词典引擎及加词完整释义共用 fetchDictResult 的 Promise 缓存。
    // 旧实现在这里直接调用 pdf.api.translate，完整模式会重复请求同一词条。
    const dictResult = await fetchDictResult(word, reader);
    if (dictResult?.result) {
      const formatted = String(dictResult.result)
        .replace(/;\s*/g, "\n")
        .replace(/^\n+/, "");
      // 双弹窗竞态校验：词典查询有网络延迟，期间用户可能已移到新词——
      // 主弹窗必须还在且 dataset.word 仍是本词，否则丢弃结果
      const popup = doc.getElementById(POPUP_ID) as HTMLElement | null;
      if (!popup || popup.dataset.word !== word) {
        dbg(`fillDictionaryResult: stale result for "${word}", dropped`);
        return;
      }
      const win = doc.defaultView as Window;
      const dict = createDictPopup(win, word);
      if (!dict) return;
      const body = doc.createElement("div");
      body.style.cssText = `color:var(--hte-secondary, #555555);white-space:pre-wrap;word-break:break-word;font-size:${fontSize}px;line-height:${lineHeight};transition:color .2s;`;
      // 只给插件自己识别的词性标记加样式；所有网络文本均走 TextNode，
      // 避免词典响应中的标签、事件属性或链接进入 Zotero 的特权文档。
      const posPattern =
        /\s+(n\.|adj\.|adv\.|v\.|vi\.|vt\.|prep\.|conj\.|pron\.|int\.|网络释义)\s*/gi;
      let cursor = 0;
      for (
        let match = posPattern.exec(formatted);
        match;
        match = posPattern.exec(formatted)
      ) {
        body.appendChild(
          doc.createTextNode(formatted.slice(cursor, match.index)),
        );
        body.appendChild(doc.createTextNode("\n"));
        const pos = doc.createElement("span");
        pos.style.color = "var(--hte-primary, #1a1a1a)";
        pos.textContent = match[1];
        body.appendChild(pos);
        body.appendChild(doc.createTextNode(" "));
        cursor = match.index + match[0].length;
      }
      body.appendChild(doc.createTextNode(formatted.slice(cursor)));
      dict.appendChild(body);
      // 释义弹窗首帧定位（此后由 positionPopup 尾部跟随维护）
      positionDictPopup(win, popup);
    }
  } catch (e: any) {
    dbg(`dict query failed: ${e?.message || e}`);
  }
}

async function translateWord(
  word: string,
  reader: _ZoteroTypes.ReaderInstance,
  /** 强制只用翻译源 translateSource（不经过词典源 dictSource）。字典引擎简译提取为空时的兜底场景传 true。 */
  forceTranslateEngine = false,
): Promise<{
  ok: boolean;
  result: string;
  error?: string;
  task?: any;
}> {
  const pdf = (Zotero as any).PDFTranslate;
  if (!pdf || !pdf.api || typeof pdf.api.translate !== "function") {
    dbg("translate: PDFTranslate.api not available");
    return { ok: false, result: "", error: "no-engine" };
  }

  // D4: explicitly set langfrom/langto. Hover targets are always
  // single English words, so langfrom is deterministic. This skips
  // auto-detect and stabilises the cache key.
  const langfrom = "en";
  const langto = getPdfTranslateTargetLang();
  // 服务选择：与插件的"译文引擎"设置联动，语义同 pdf-translate 面板的
  // "使用字典服务翻译词语"——
  //   - 译文引擎 = 字典引擎（更快，取首条释义）：单词优先用词典源
  //     dictSource（如必应词典，免费且稳定），失败自动回退翻译源（传
  //     service 数组让 pdf-translate 处理回退）；
  //   - 译文引擎 = 翻译引擎（稍慢，释义更贴切）：一律直接用翻译源
  //     translateSource，不再经过词典源。
  //   - forceTranslateEngine=true（简译兜底）：同翻译引擎模式，直接用
  //     translateSource，避免再次拿到相同的词典完整条目。
  const translateSource = getPdfTranslateSource() || "";
  let service: string | string[] | undefined = translateSource || undefined;
  try {
    if (
      !forceTranslateEngine &&
      getPref("translateEngine") === "dict" &&
      isSingleEnglishWord(word)
    ) {
      const enableDict = Zotero.Prefs.get(
        "extensions.zotero.ZoteroPDFTranslate.enableDict",
        true,
      );
      const dictSource = Zotero.Prefs.get(
        "extensions.zotero.ZoteroPDFTranslate.dictSource",
        true,
      );
      if (enableDict && dictSource && dictSource !== translateSource) {
        service = [String(dictSource), translateSource];
      }
    }
  } catch {
    /* keep translateSource */
  }
  const cacheServiceKey = Array.isArray(service)
    ? service.join("|")
    : service || "";
  const cacheKey = makeCacheKey(word, cacheServiceKey, langfrom, langto);

  // D2: dedup concurrent requests by caching the promise itself.
  const cached = readLookupCache(translateCache, cacheKey);
  if (cached) {
    dbg(`translate cache hit for "${word}"`);
    return cached;
  }

  const promise = (async () => {
    // 让 promise 变量先完成赋值，再进入可能同步抛错的 API 调用；
    // catch 中的 identity 校验因此始终安全。
    await Promise.resolve();
    try {
      const task = await pdf.api.translate(word, {
        pluginID: config.addonID,
        itemID: reader.itemID,
        service,
        langfrom,
        langto,
      });
      dbg(
        `translate result status=${task.status} len=${(task.result || "").length} extra=${(task.extraTasks || []).length}`,
      );
      const succeeded = task?.status === "success";
      return {
        ok: succeeded,
        result: task.result || "",
        task,
      };
    } catch (e: any) {
      dbg(`translate error: ${e?.message || e}`);
      return { ok: false, result: "", error: String(e?.message || e) };
    }
  })();

  // 临时失败不得永久缓存；identity 校验避免旧请求删除新重试。
  void promise.then((result) => {
    if (!result.ok) deleteLookupCacheIfCurrent(translateCache, cacheKey, promise);
  });

  writeLookupCache(translateCache, cacheKey, promise);
  return promise;
}

/**
 * 安全重定位悬停弹窗（间距恒定修正用）：
 *  - range 有效 → 重新锚定单词包围盒定位
 *  - range 失效（pdf.js 文本层重建等）→ 保持当前位置，不跳回鼠标
 *  - 任何异常 → 记录日志，不中断主流程
 */
function repositionHoverPopup(
  innerWin: Window,
  popup: HTMLElement,
  range?: Range | null,
  opts?: { preferLiveRange?: boolean },
): void {
  try {
    let hasAnchor = false;
    try {
      hasAnchor = (range?.getClientRects()?.length ?? 0) > 0;
    } catch {
      hasAnchor = false;
    }
    if (!hasAnchor) {
      dbg(`reposition skip: range invalid, keeping current position`);
      return;
    }
    positionPopup(innerWin, popup, range ?? undefined, opts);
  } catch (e) {
    dbg(`reposition error: ${String((e as any)?.message || e)}`);
  }
}

/**
 * 同步弹窗内部布局与「实际显示位置」一致（间距恒定修正的一部分）：
 * 核心区（单词/译文/+按钮，[data-hte-row]）永远靠近单词文本——
 *  - placeBelow（弹窗在单词下方）：释义区在核心区之后（弹窗底部）
 *  - !placeBelow（弹窗在单词上方）：释义区在核心区之前（弹窗顶部）
 * 同时切换释义区分割线方向（border-top/bottom），保证分隔线始终位于
 * 释义区与核心区之间。
 */
function syncPopupLayout(popup: HTMLElement, placeBelow: boolean): void {
  try {
    const dictArea = popup.querySelector<HTMLElement>("[data-hte-dict]");
    const row = popup.querySelector<HTMLElement>("[data-hte-row]");
    if (!dictArea || !row) return;
    // 用字面量 4（DOCUMENT_POSITION_PRECEDING）替代 Node 全局——
    // 主进程特权环境可能没有 Node 常量，直接用 compareDocumentPosition 位掩码
    const dictPrecedesRow = (dictArea.compareDocumentPosition(row) & 4) !== 0;
    const wantPrecede = !placeBelow; // 上方模式：释义区在核心区之前
    if (dictPrecedesRow !== wantPrecede) {
      if (wantPrecede) {
        popup.insertBefore(dictArea, row);
      } else {
        popup.appendChild(dictArea);
      }
    }
    // 分割线方向始终与「实际显示位置」同步（独立于位置调整——即使位置无需
    // 移动，也要修正异步填充的释义元素方向：释义创建时按设置偏好设方向，
    // 翻转场景下可能与实际位置不一致，如偏好上方但翻转下方时释义在核心区
    // 之后，分割线必须是 border-top 而不是创建时的 border-bottom）
    for (const ex of Array.from(dictArea.children) as HTMLElement[]) {
      if (placeBelow) {
        ex.style.marginTop = "4px";
        ex.style.borderTop = "1px solid var(--hte-divider, #e0e0e0)";
        ex.style.paddingTop = "4px";
        ex.style.marginBottom = "";
        ex.style.borderBottom = "";
        ex.style.paddingBottom = "";
      } else {
        ex.style.marginBottom = "4px";
        ex.style.borderBottom = "1px solid var(--hte-divider, #e0e0e0)";
        ex.style.paddingBottom = "4px";
        ex.style.marginTop = "";
        ex.style.borderTop = "";
        ex.style.paddingTop = "";
      }
    }
  } catch (e) {
    dbg(`syncPopupLayout error: ${String((e as any)?.message || e)}`);
  }
}

function positionPopup(
  innerWin: Window,
  popup: HTMLElement,
  range?: Range,
  opts?: { preferLiveRange?: boolean },
) {
  const vw = innerWin.innerWidth;
  const vh = innerWin.innerHeight;
  const EST_W = 240;
  const EST_H = 120;
  const GAP = 8;

  // 活几何锚定:range.getClientRects() 是浏览器实时坐标(滚动/缩放后自动
  // 更新)。v0.3.6 起创建(std)与滚动同步(preferLiveRange)统一优先用本
  // 函数 —— 两阶段同一几何源,滚动开始首帧不再出现「快照锚→活几何锚」
  // 切换的一次性横向跳变(PDF textLayer scale 放大两套坐标的偏差,实测
  // 6~13px;对齐 zotero-sentence-translator 的单一锚源方案)。
  // 跨行词(range 拆成多块)时按鼠标 Y 选最近一块作锚点(与 v0.3.5 快照
  // 路径的选块语义一致),弹窗贴近鼠标所在行而非两行并集。
  const liveRangeAnchor = (): {
    x: number;
    top: number;
    bottom: number;
  } | null => {
    if (!range) return null;
    try {
      const all = Array.from(range.getClientRects() ?? []).filter(
        (r) => r.width !== 0 || r.height !== 0,
      );
      if (!all.length) return null;
      let chosen = all;
      const lastPos = (innerWin as any).__hoverLastPos as
        { x?: number; y?: number } | undefined;
      if (all.length > 1 && typeof lastPos?.y === "number") {
        let best: DOMRect | null = null;
        let bestDist = Infinity;
        for (const r of all) {
          const d = Math.abs(r.top + r.height / 2 - lastPos.y);
          if (d < bestDist) {
            bestDist = d;
            best = r;
          }
        }
        if (best) chosen = [best];
      }
      let left = Infinity,
        right = -Infinity,
        top = Infinity,
        bottom = -Infinity;
      for (const r of chosen) {
        left = Math.min(left, r.left);
        right = Math.max(right, r.right);
        top = Math.min(top, r.top);
        bottom = Math.max(bottom, r.bottom);
      }
      return isFinite(left) ? { x: left, top, bottom } : null;
    } catch {
      return null;
    }
  };

  // 锚定选择(v0.3.6 重构):
  // 1. preferLiveRange(滚动/缩放同步):只用 range 活几何;暂不可用(range
  //    瞬时失效、textLayer 更新等)时放弃本次定位并保持当前位置 —— 绝不回退
  //    过期快照,否则弹窗会先跳到旧行屏幕位置再跳回来。下一帧 rAF 会重试。
  // 2. 创建(std)路径:同样优先 range 活几何。range 参数是弹窗创建时锁定的
  //    那个词的 Range,不受后续 __hteLastLocated 更新影响,v0.3.4「防拖走」
  //    语义保持不变。
  // 3. located 快照仅作兜底:range 几何不可用(如 textLayer 尚未建好)时,
  //    才用创建时锁定的 C 通道 PDF 坐标往返变换定位(wordAnchorFromLocated,
  //    v0.3.5 跨行选块)。
  let anchor: { x: number; top: number; bottom: number } | null = null;
  if (opts?.preferLiveRange) {
    anchor = liveRangeAnchor();
    // v0.4.x 缩放兜底(2026-08-23):PDF 模式缩放会重建 textLayer
    // (replaceChildren),锚定 Range 失效后旧实现"保位跳过"且无下一帧
    // rAF(scroll 事件已停止)→ 弹窗永久停留旧缩放坐标。改为回退下方
    // C 快照路径(wordAnchorFromLocated 用 live viewport + live pageEl
    // rect 实时换算 PDF 坐标,天然缩放不变),不再保位。
  }
  if (!anchor) {
    anchor = liveRangeAnchor();
  }
  if (!anchor) {
    const lockedLocated = (popup as any).__hteLocated as
      LocatedWord | null | undefined;
    const located =
      lockedLocated ??
      ((innerWin as any).__hteLastLocated as LocatedWord | null | undefined);
    if (located) {
      try {
        const lastPos = (innerWin as any).__hoverLastPos as
          { x?: number; y?: number } | undefined;
        anchor = wordAnchorFromLocated(innerWin, located, lastPos?.y);
      } catch {
        anchor = null;
      }
    }
  }

  let x: number;
  let y: number;
  let placeBelow: boolean | null = null;

  if (anchor) {
    // 弹窗此时已在文档中（调用方先挂载再定位），实测实际宽高，
    // 避免估算误差导致上方翻转时弹窗离文本太远。
    const W = popup.offsetWidth || EST_W;
    const H = popup.offsetHeight || EST_H;
    // 垂直：按「弹窗位置」偏好决定默认方向（间距均为 GAP）。
    //  - top（单词上方，默认）：优先放文本上方；上方空间不足且下方更大时翻转下方
    //  - bottom（单词下方）：优先放文本下方；下方空间不足时翻转上方
    const spaceBelow = vh - anchor.bottom;
    const spaceAbove = anchor.top;
    const preferTop = getPref("popupPosition") !== "bottom";
    // 双弹窗(2026-08-23 组合方案):完整模式方向决策按「主弹窗+释义弹窗」
    // 总高预留——释义弹窗预估 ~140px + 间距 6px，让主弹窗在创建时就可能
    // 为释义让位翻到另一侧，避免释义出现后两窗分居单词两侧遮住高亮词。
    const dictEst = getPref("translateDisplayMode") === "full" ? 146 : 0;
    if (preferTop) {
      placeBelow =
        spaceAbove < Math.min(H + dictEst, 132 + dictEst) &&
        spaceBelow > spaceAbove;
    } else {
      placeBelow =
        spaceBelow >= spaceAbove ||
        spaceBelow >= Math.min(H + dictEst, 132 + dictEst);
    }
    if (placeBelow) {
      y = anchor.bottom + GAP;
    } else {
      y = anchor.top - H - GAP;
    }
    // 水平：左边缘对齐文本左边缘，越界则收进视口。
    x = anchor.x;
    if (x + W > vw) x = Math.max(4, vw - W - 4);
    if (x < 4) x = 4;
    if (y < 4) y = 4;
    if (y + H > vh) y = Math.max(4, vh - H - 4);
  } else {
    // 回退：用鼠标最后位置（原逻辑）。
    const last = (innerWin as any).__hoverLastPos as
      { x: number; y: number } | undefined;
    x = (last?.x ?? vw / 2) + 14;
    y = (last?.y ?? vh / 2) + 18;
    if (x + EST_W > vw) x = (last?.x ?? vw / 2) - EST_W - 14;
    if (x < 4) x = 4;
    if (y + EST_H > vh) y = (last?.y ?? vh / 2) - EST_H - 10;
    if (y < 4) y = 4;
  }

  // 先完成定位（x/y 已就绪），再同步内部布局——布局同步绝不影响弹窗位置
  popup.style.left = `${x}px`;
  popup.style.top = `${y}px`;
  if (placeBelow !== null) {
    try {
      syncPopupLayout(popup, placeBelow);
    } catch (e) {
      dbg(`syncPopupLayout error: ${String((e as any)?.message || e)}`);
    }
  }
  // 双弹窗:主弹窗落定后释义弹窗跟随（滚动/缩放/textLayer 重建等所有
  // 重定位路径都经过本函数，跟随能力在此一处收敛）
  try {
    positionDictPopup(innerWin, popup);
  } catch {
    /* ignore */
  }
}

/**
 * 双弹窗(2026-08-23 组合方案):字典释义弹窗定位。
 * 规则：
 *  - 两弹窗恒在单词**同一侧**，释义弹窗位于主弹窗外侧（绝不越过单词，
 *    避免遮挡高亮词）；
 *  - 实际在哪一侧由主弹窗相对锚定单词的位置决定（positionPopup 已按
 *    总高预留做过方向决策，此处跟随其实际落位）；
 *  - 外侧空间不足 → 收缩 max-height（内容滚轮查看），仍不翻转；
 *  - 仅当外侧连最小可读高度(80px)都没有（词几乎贴屏幕边）才回退到
 *    主弹窗内侧——此时主弹窗通常已被 positionPopup 翻转，极难触发。
 * 水平：左缘对齐；右侧放不下改右缘对齐主弹窗右缘。
 */
function positionDictPopup(innerWin: Window, mainPopup: HTMLElement): void {
  try {
    const doc = innerWin.document;
    const dict = doc.getElementById(DICT_POPUP_ID) as HTMLElement | null;
    if (!dict) return;
    const vw = innerWin.innerWidth || 0;
    const vh = innerWin.innerHeight || 0;
    const GAP = 6; // 与主弹窗的垂直间距
    const MIN_READABLE = 80; // 低于此高度宁可翻转（几乎贴边的极端场景）
    const mr = mainPopup.getBoundingClientRect();

    // 判定主弹窗在锚定单词的哪一侧 → 释义弹窗走外侧
    let outerTop: boolean;
    let wordRect: DOMRect | null = null;
    try {
      const r = (mainPopup as any).__hteRange as Range | undefined;
      const rects = r?.getClientRects?.() ?? [];
      if (rects.length > 0) {
        let top = Infinity,
          bottom = -Infinity;
        for (const rr of Array.from(rects)) {
          top = Math.min(top, rr.top);
          bottom = Math.max(bottom, rr.bottom);
        }
        wordRect = { top, bottom } as DOMRect;
      }
    } catch {
      /* ignore */
    }
    if (wordRect) {
      // 主弹窗整体在词上方 → 外侧=上方；否则外侧=下方
      outerTop = mr.bottom > wordRect.top + 2 ? false : true;
      if (mr.top >= wordRect.bottom - 2) outerTop = false;
    } else {
      // 无有效锚点几何时退回偏好方向
      outerTop = getPref("popupPosition") !== "bottom";
    }

    // 外侧可用空间 → 收缩限高（像素值，zoom 安全）
    const avail = outerTop ? mr.top - GAP - 4 : vh - 4 - (mr.bottom + GAP);
    const baseMaxH = Math.max(120, Math.min(Math.floor(vh * 0.3), 300));
    if (avail < MIN_READABLE) {
      // 极端贴边：回退主弹窗内侧（历史行为），尽量少遮挡
      dict.style.maxHeight = `${baseMaxH}px`;
    } else {
      dict.style.maxHeight = `${Math.min(baseMaxH, Math.floor(avail))}px`;
    }
    // maxHeight 生效后再量实际尺寸（强制 reflow）
    const dw = dict.offsetWidth || 240;
    const dh = dict.offsetHeight || 80;

    let x = mr.left;
    if (x + dw > vw - 4 && mr.right - dw >= 4) x = mr.right - dw;
    if (x + dw > vw - 4) x = Math.max(4, vw - dw - 4);
    if (x < 4) x = 4;

    let y: number;
    const flipped = avail < MIN_READABLE;
    const sideTop = flipped ? !outerTop : outerTop;
    if (sideTop) {
      y = mr.top - GAP - dh;
    } else {
      y = mr.bottom + GAP;
    }
    if (y + dh > vh - 4) y = Math.max(4, vh - dh - 4);
    if (y < 4) y = 4;
    dict.style.left = `${x}px`;
    dict.style.top = `${y}px`;
  } catch {
    /* ignore */
  }
}

/**
 * 双弹窗:创建/复用释义弹窗。惰性调用（词典查询成功后）——
 * 简译模式与词典失败场景零开销，不产生空弹窗。
 * 样式隔离四件套照抄主弹窗：zoom:normal / 显式字体栈 /
 * line-height:normal / ensurePopupSpacingStyle 选择器扩展。
 * 注意：applyThemeVars 必须在 cssText 赋值之后（cssText 整体替换 style）。
 */
function createDictPopup(innerWin: Window, word: string): HTMLElement | null {
  try {
    const doc = innerWin.document;
    const existing = doc.getElementById(DICT_POPUP_ID) as HTMLElement | null;
    if (existing) {
      existing.dataset.word = word;
      existing.textContent = "";
      return existing;
    }
    // 字距/行高隔离规则必须在挂载前就位
    try {
      ensurePopupSpacingStyle(doc);
    } catch {
      /* ignore */
    }
    const dict = doc.createElement("div");
    dict.id = DICT_POPUP_ID;
    dict.dataset.word = word;
    dict.style.cssText = [
      "position:fixed",
      "zoom:normal", // SDT 模式 body > :not(#annotation-overlay) zoom 抵消
      "z-index:2147483647",
      "max-width:380px",
      "overflow-y:auto", // 限高由 positionDictPopup 按视口写入像素值
      "background:var(--hte-bg, #ffffff)",
      "border:1px solid var(--hte-border, #d4d4d4)",
      "border-radius:8px",
      "box-shadow:var(--hte-shadow, 0 4px 12px rgba(0,0,0,0.15))",
      "padding:6px 8px",
      "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif",
      "line-height:normal",
      "transition:background-color .2s, border-color .2s, color .2s",
    ].join(";");
    applyThemeVars(dict, getThemeColors(innerWin));
    // 滚轮事件隔离：阻止冒泡到 reader 触发 PDF 滚动（否则锚点漂移拖走弹窗）
    dict.addEventListener("wheel", (e) => e.stopPropagation());
    doc.body?.appendChild(dict);
    bindDictHoverPause(innerWin, dict);
    return dict;
  } catch {
    return null;
  }
}

/**
 * 双弹窗:释义弹窗的悬停暂停绑定。与主弹窗的 bindPopupHoverPause 共享
 * 同一窗口级标记 __htePopupHoverPaused——鼠标在任一弹窗上都续期倒计时。
 * 移动路径 main→dict 时事件顺序恒为 leave(main)→enter(dict)，先 resume
 * 再 cancel，净效果正确；_resumeAutoClose 的 paused 守卫以共享标记为准。
 */
function bindDictHoverPause(innerWin: Window, dict: HTMLElement) {
  try {
    dict.addEventListener("mouseenter", () => {
      (innerWin as any).__htePopupHoverPaused = true;
      cancelPopupAutoClose(innerWin);
    });
    dict.addEventListener("mouseleave", () => {
      (innerWin as any).__htePopupHoverPaused = false;
      resumePopupAutoClose(innerWin);
    });
    // 初始检查：释义弹窗出现时鼠标可能恰好已在其区域内
    const pos = (innerWin as any).__hoverLastPos as
      { x?: number; y?: number } | undefined;
    if (pos && typeof pos.x === "number" && typeof pos.y === "number") {
      const r = dict.getBoundingClientRect();
      if (
        pos.x >= r.left &&
        pos.x <= r.right &&
        pos.y >= r.top &&
        pos.y <= r.bottom
      ) {
        (innerWin as any).__htePopupHoverPaused = true;
        cancelPopupAutoClose(innerWin);
      }
    }
  } catch {
    /* ignore */
  }
}

/* ----------------------------- wordbook button ----------------------------- */

/**
 * 为弹窗按钮（+生词本 / 发音按钮）添加交互反馈（用户需求）：
 *  - 鼠标移入（hover）：阴影加重（0 0 4px → 0 0 8px，更醒目）
 *  - 按下（mousedown）：**即时**变暗（brightness 0.75）+ 微缩（scale 0.92），
 *    无过渡延迟（快速点击也可见）；抬起/移出平滑恢复——
 *    让用户确认确实点击到了按钮
 * 过渡动画沿用按钮现有 transition（追加 box-shadow / filter / transform）。
 */
function applyBtnFeedback(btn: HTMLButtonElement): void {
  try {
    const BASE_TRANSITION = "color 0.2s, border-color 0.2s, box-shadow 0.2s";
    const PRESS_TRANSITION =
      "color 0.2s, border-color 0.2s, box-shadow 0.2s, filter 0.15s, transform 0.15s";
    btn.style.transition = PRESS_TRANSITION;
    const onEnter = () => {
      if (btn.hasAttribute("disabled")) return;
      btn.style.boxShadow = "0 0 8px rgba(128,128,128,0.4)";
    };
    const onLeave = () => {
      btn.style.transition = PRESS_TRANSITION;
      btn.style.boxShadow = "none";
      btn.style.filter = "brightness(1)";
      btn.style.transform = "scale(1)";
    };
    const onDown = () => {
      if (btn.hasAttribute("disabled")) return;
      // 按下：去掉 filter/transform 过渡 → 即时变暗 + 微缩
      btn.style.transition = BASE_TRANSITION;
      btn.style.filter = "brightness(0.75)";
      btn.style.transform = "scale(0.92)";
    };
    const onUp = () => {
      // 抬起：恢复带平滑过渡
      btn.style.transition = PRESS_TRANSITION;
      btn.style.filter = "brightness(1)";
      btn.style.transform = "scale(1)";
    };
    btn.addEventListener("mouseenter", onEnter);
    btn.addEventListener("mouseleave", onLeave);
    btn.addEventListener("mousedown", onDown);
    btn.addEventListener("mouseup", onUp);
  } catch {
    /* ignore */
  }
}

/**
 * Build the annotation context for the hover "+" button.
 *
 * Issue #3 (v0.3.8): the context is anchored to the **popup's creation-time**
 * located snapshot (`popup.__hteLocated`) rather than the live
 * `innerWin.__hteLastLocated`. The user moves the pointer from the word to the
 * "+" button, and `__hteLastLocated` may already have been overwritten by a
 * different word on the way — annotating the wrong word.
 *
 * When the snapshot provides PDF rects, mouse coordinates are deliberately
 * omitted so `syncWordAnnotation` uses those rects directly instead of
 * re-locating from the (now off-word) pointer position.
 *
 * 弹窗每次翻译都会重新创建，located 快照随弹窗锁定。快照有矩形且弹窗
 * 仍展示原词时直接复用，即使 located.word 是复合词分段也不再重复定位。
 * 只有快照真正缺矩形时，才在生成原文链接前用锚定 Range 重新 locateWord。
 * src.position 与注释始终共享同一次字符矩形，兼顾响应速度和精确跳转。
 */
async function buildAnnotationCtxFromButton(
  innerWin: Window,
  btn: HTMLElement,
  reader?: _ZoteroTypes.ReaderInstance,
  range?: Range,
  /** 弹窗当前展示的词：用于校验快照所属弹窗及缺矩形时重新定位。 */
  word?: string,
): Promise<
  | {
      attachmentID: number;
      reader?: any;
      range?: Range;
      viewportRects?: {
        top: number;
        left: number;
        width: number;
        height: number;
      }[];
      pageIndex?: number;
      pdfRects?: [number, number, number, number][];
      mouseX?: number;
      mouseY?: number;
      annotatedWord?: string;
    }
  | undefined
> {
  if (!reader) return undefined;
  const popup = btn.closest?.(`#${POPUP_ID}`) as HTMLElement | null;
  const located = (popup as any)?.__hteLocated as
    | {
        word?: string;
        rects?: [number, number, number, number][];
        bundle?: { pageIndex?: number };
      }
    | null
    | undefined;
  const hasRects = !!(located?.rects && located.rects.length);
  // 快照归属于当前弹窗即可复用；located.word 与弹窗词不同可能只是
  // 复合词分段，不能再把它误判为陈旧快照并等待一次重复定位。
  const snapshotUsable = hasRects && !!word && popup?.dataset.word === word;
  if (snapshotUsable) {
    return {
      attachmentID: (reader as any).itemID as number,
      reader,
      range,
      pdfRects: located!.rects,
      pageIndex: located!.bundle?.pageIndex,
      annotatedWord: located!.word,
    };
  }
  const lastPos = (innerWin as any)?.__hoverLastPos as
    { x?: number; y?: number } | undefined;
  let pdfRects: [number, number, number, number][] | undefined;
  let pageIndex: number | undefined;
  let annotatedWord: string | undefined;
  if (!pdfRects && range) {
    if (pageIndex == null) {
      const idx = findPageIndexFromRange(range);
      if (idx >= 0) pageIndex = idx;
    }
    if (word) {
      try {
        // 在 addWordToEudic 生成 src 之前完成定位；返回值同时供原文链接
        // 和注释使用，避免注释正确而面板跳转缺 position.rects。
        const fresh = await locateWord({
          reader,
          innerWin,
          word,
          range,
          mouseX: lastPos?.x,
          mouseY: lastPos?.y,
        });
        if (
          fresh &&
          !isLocateCancelled(fresh) &&
          !(fresh as { gap?: boolean }).gap
        ) {
          const loc = fresh as LocatedWord;
          pdfRects = loc.rects;
          pageIndex = loc.bundle.pageIndex;
          annotatedWord = loc.word;
        }
      } catch {
        // 保留 Range/页码/鼠标坐标，annotationSync 仍有原有兜底。
      }
    }
  }
  return {
    attachmentID: (reader as any).itemID as number,
    reader,
    range,
    // 可信快照或本次定位已有精确 PDF 坐标 → 不再重复定位。
    // 坐标仍缺失时保留 Range 与鼠标坐标，供 annotationSync 原有兜底。
    mouseX: pdfRects ? undefined : lastPos?.x,
    mouseY: pdfRects ? undefined : lastPos?.y,
    pdfRects,
    pageIndex,
    // 快照或本次 C 定位的实际命中词形；均失败时回退弹窗词。
    annotatedWord,
  };
}

/** 等待一个 Promise，但设置绝对截止时间的一部分；结束时清理计时器。 */
async function waitPromiseAtMost<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  if (timeoutMs <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function maybeAddWordButton(
  innerWin: Window,
  container: HTMLElement,
  word: string,
  scene: "hover" | "selection",
  reader?: _ZoteroTypes.ReaderInstance,
  range?: Range,
  /** 例句原文（PDF 上下文句子），点击加词后写入记忆 JSON ctx（M2）。 */
  contextLine?: string,
): HTMLButtonElement | null {
  if (!getPref("enableEudicSync")) return null;
  const scenePref = getPref("buttonShowScene");
  if (scenePref !== "both" && scenePref !== scene) return null;
  if (!isSingleEnglishWord(word)) return null;
  if (!hasWordbookStorage()) return null;

  const doc = container.ownerDocument!;

  const btn = doc.createElement("button");
  btn.dataset.hteWordBtn = "1";
  btn.dataset.addState = "idle";
  btn.innerHTML = PLUS_ICON_SVG;
  // Circular outline button, placed to the left of word + translation.
  btn.style.cssText = [
    "width:28px",
    "height:28px",
    "min-width:28px",
    "flex-shrink:0",
    "border-radius:6px",
    "box-shadow:none",
    "border:1.5px solid var(--hte-btn-border, rgba(130,130,130,0.38))",
    "background:var(--hte-btn-bg, rgba(255,255,255,0.04))",
    "padding:0",
    "color:var(--hte-raw, #666666)",
    "font-size:16px",
    "font-weight:bold",
    "cursor:pointer",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "transition:color 0.2s, border-color 0.2s",
  ].join(";");

  // 交互反馈：hover 阴影加重 + 点击变暗（applyBtnFeedback 会追加 transition）
  applyBtnFeedback(btn);

  btn.addEventListener("click", async () => {
    cancelPopupAutoClose(innerWin);
    btn.innerHTML = LOADING_ICON_SVG; // 处理中：加载动画
    btn.dataset.addState = "loading";
    btn.setAttribute("disabled", "true");

    // 原文定位可能等待 PDF 页面数据；与翻译/完整词典等待并行，点击后不再把
    // 两段耗时串行叠加。build 内部优先使用弹窗锁定快照，快速路径保持不变。
    const annotationCtxPromise = buildAnnotationCtxFromButton(
      innerWin,
      btn,
      reader,
      range,
      word,
    ).catch((e) => {
      dbg(`annotation context failed: ${String((e as any)?.message || e)}`);
      return undefined;
    });

    // 等待翻译加载完成（最多 WAIT_TRANSLATION_MS 毫秒）：
    // 若用户点击时翻译还没加载出来，等加载完成后再添加生词，
    // 避免把空翻译 / 简译写入生词本 / 注释。
    // 注意：不能拿 _trPromise 的 result（简译）补写 dataset——主流程在
    // 翻译完成后还会 fetchDictResult 取完整字典释义并写入 dataset.trResult
    // （expText 优先字典释义）。这里只等翻译主体完成，再通过 Promise 信号等待
    // 主流程写入完整释义，保证落库的是字典释义而非简译。
    const WAIT_TRANSLATION_MS = 12000;
    const translationDeadline = Date.now() + WAIT_TRANSLATION_MS;
    try {
      const pending = (btn as any)._trPromise as Promise<any> | undefined;
      if (pending) {
        // 等翻译主体完成（简译显示；随后主流程继续取字典释义写 dataset）。
        await waitPromiseAtMost(
          pending,
          Math.max(0, translationDeadline - Date.now()),
        );
      }
      // trReady 同时覆盖成功和失败终态。两个阶段共享同一个 12 秒绝对
      // 截止时间，不再各等 12 秒；已失败时这里会直接跳过。
      if (btn.dataset.trReady !== "1") {
        let ready = (btn as any)._trReady as Promise<string> | undefined;
        if (!ready) {
          ready = new Promise<string>((resolve) => {
            (btn as any)._trReadyResolve = resolve;
          });
          (btn as any)._trReady = ready;
        }
        await waitPromiseAtMost(
          ready,
          Math.max(0, translationDeadline - Date.now()),
        );
      }
    } catch {
      /* ignore */
    }

    const trResult = btn.dataset.trResult || "";
    const phon = btn.dataset.phon || "";
    const annotationCtx = await annotationCtxPromise;
    try {
      (globalThis as any).Zotero?.debug?.(
        `[hte-ann] hoverTranslate: building ctx, reader.itemID=${(reader as any)?.itemID}, ` +
          `hasReader=${!!reader}, hasRange=${!!range}`,
      );
    } catch {
      /* ignore */
    }
    let ok = false;
    try {
      ok = await addWordToEudic(
        word,
        trResult,
        phon,
        annotationCtx,
        contextLine,
      );
    } catch (e) {
      dbg(`manual add failed: ${String((e as any)?.message || e)}`);
    }
    btn.dataset.addState = ok ? "success" : "error";
    if (ok) {
      btn.textContent = "✓";
      btn.style.color = "#22c55e";
      btn.style.borderColor = "#22c55e";
    } else {
      btn.textContent = "✗";
      btn.style.color = "#ef4444";
      btn.style.borderColor = "#ef4444";
    }
    resumePopupAutoClose(innerWin);
    setTimeout(() => {
      btn.innerHTML = PLUS_ICON_SVG;
      btn.dataset.addState = "idle";
      btn.style.color = "var(--hte-raw, #666666)";
      btn.style.borderColor = "var(--hte-btn-border, rgba(130,130,130,0.38))";
      btn.removeAttribute("disabled");
    }, 1000);
  });

  // + 按钮位置：左侧 → 插入到行首（单词和译文前面）；右侧 → 追加到行尾（默认）。
  const btnPos = (getPref("wordButtonPosition") as string) || "right";
  if (btnPos === "left") {
    container.insertBefore(btn, container.firstChild);
  } else {
    container.appendChild(btn);
  }
  // 加词快捷键：注册为当前活跃按钮（弹窗可见期间按下快捷键即触发本按钮）。
  setActiveAddBtn(btn);
  return btn;
}

/**
 * 在悬停弹窗中创建发音按钮（需求一）。
 *
 * 显示条件（与 +按钮 独立）：enablePronunciationButton 开启。不依赖
 * enableEudicSync / buttonShowScene / 平台存储 —— 发音功能与生词本无关。
 * 出现时机参考 +按钮：弹窗 shell 创建后立即创建（音频 URL 翻译完成后填充）。
 *
 * 位置规则（需求原文）:
 *  - 「+」按钮存在时 → 放在「+」按钮右侧（不论 +按钮 在左还是在右）
 *  - 「+」按钮不存在时 → 放在「+」按钮本应在的位置（wordButtonPosition 决定）
 *
 * 样式：与「+」按钮完全一致（28×28px, border-radius:6px, 同 border/background）
 * 图标：需求提供的 SVG 播放图标，fill 用 currentColor 跟随按钮颜色（--hte-raw）
 *
 * @param innerWin   reader 内部窗口（弹窗文档所属）
 * @param container  row 容器（与 +按钮 同一个 flex row）
 * @param wordBtn    「+」按钮元素（可能为 null）
 * @returns 发音按钮元素，或 null（未启用时）
 */
function maybeAddPronunciationButton(
  innerWin: Window,
  container: HTMLElement,
  wordBtn: HTMLButtonElement | null,
): HTMLButtonElement | null {
  if (!getPref("enablePronunciationButton")) return null;

  const doc = container.ownerDocument!;

  const btn = doc.createElement("button");
  btn.dataset.pronBtn = "1"; // 标记：_armCloseTimer 查找 +按钮 时跳过
  btn.dataset.audioUrls = "[]"; // 音频 URL 链（JSON 数组）翻译完成后填充

  // 需求提供的 SVG 播放图标：fill=currentColor 跟随按钮颜色（--hte-raw），
  // pointer-events:none 防止 SVG 拦截 click。
  const svgIcon = `<svg viewBox="0 0 1219 1024" xmlns="http://www.w3.org/2000/svg" style="width:16px;height:16px;fill:currentColor;pointer-events:none"><path d="M542.637333 6.31047a140.407962 140.407962 0 0 1 140.407962 140.471067v728.796204a140.407962 140.407962 0 0 1-218.279164 116.806803l-174.358292-116.238861-162.557713-21.897331a140.407962 140.407962 0 0 1-121.413446-131.951932V327.702718a140.344857 140.344857 0 0 1 120.340666-138.830345l161.674247-23.34874L457.130462 35.654157A140.407962 140.407962 0 0 1 534.370617 6.689098z m0 100.967523a39.629753 39.629753 0 0 0-24.169101 8.203612L339.377088 253.428483l-10.412276 8.140507-13.125778 1.893141-174.86313 25.241881a39.629753 39.629753 0 0 0-33.950329 39.18802v387.399766a39.629753 39.629753 0 0 0 34.328958 39.18802l173.979663 23.474949 11.548161 1.514513 9.718124 6.31047 184.076416 122.738645a39.629753 39.629753 0 0 0 61.590189-33.003759V146.781537a39.629753 39.629753 0 0 0-39.629753-39.629753z m296.592099 167.416775a50.483762 50.483762 0 0 1 71.119 3.533863 364.745178 364.745178 0 0 1 86.453441 243.58415 348.779688 348.779688 0 0 1-116.806803 272.359894 50.483762 50.483762 0 0 1-63.104702-78.754668 249.957725 249.957725 0 0 0 79.007087-193.668331 265.039749 265.039749 0 0 0-60.3912-175.999014 50.483762 50.483762 0 0 1 3.596968-71.182103z" /><path d="M978.564615 113.146731a50.483762 50.483762 0 0 1 70.677266-9.213287c110.622543 84.81272 163.693597 242.763789 163.693597 417.879337 0 149.36883-77.113946 350.735934-163.441178 417.753128a50.483762 50.483762 0 1 1-61.842608-79.511925c58.750478-45.687804 124.505577-217.395699 124.505577-338.241203 0-146.970851-43.35293-275.893757-124.253159-337.988784a50.483762 50.483762 0 0 1-9.213286-70.614162z" /></svg>`;
  btn.innerHTML = svgIcon;
  // 播放中状态切换需要恢复原始图标（setPronPlaying 读取）
  (btn as any).__hteIcon = svgIcon;

  // 样式与「+」按钮完全一致（方框圆角参考+按钮）
  btn.style.cssText = [
    "width:28px",
    "height:28px",
    "min-width:28px",
    "flex-shrink:0",
    "border-radius:6px",
    "box-shadow:none",
    "border:1.5px solid var(--hte-btn-border, rgba(130,130,130,0.38))",
    "background:var(--hte-btn-bg, rgba(255,255,255,0.04))",
    "padding:0",
    "color:var(--hte-raw, #666666)",
    "cursor:pointer",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "transition:color 0.2s, border-color 0.2s",
  ].join(";");

  // 交互反馈：hover 阴影加重 + 点击变暗（与 +按钮 一致）
  applyBtnFeedback(btn);

  btn.addEventListener("click", () => {
    let urls: string[] = [];
    try {
      urls = JSON.parse(btn.dataset.audioUrls || "[]");
    } catch {
      /* ignore */
    }
    if (!urls.length) return;
    // 点击即暂停自动关闭倒计时（与 +按钮行为对齐）：播放期间弹窗不中途消失
    cancelPopupAutoClose(innerWin);
    // 播放中状态：开始播均衡器动画，结束/失败恢复喇叭图标
    // 并恢复自动关闭倒计时（_resumeAutoClose 自带悬停暂停守卫，安全）
    setPronPlaying(btn, true);
    playAudio(urls, innerWin, null, (playing) => {
      if (!playing) {
        setPronPlaying(btn, false);
        resumePopupAutoClose(innerWin);
      }
    });
  });

  // 位置规则：
  //  - 「+」按钮存在 → 插入到 +按钮 之后（右侧，不论 +按钮 在左还是在右）
  //  - 「+」按钮不存在 → 按 wordButtonPosition 放在 +按钮 本应在的位置
  if (wordBtn && wordBtn.parentNode === container) {
    container.insertBefore(btn, wordBtn.nextSibling);
  } else {
    const btnPos = (getPref("wordButtonPosition") as string) || "right";
    if (btnPos === "left") {
      container.insertBefore(btn, container.firstChild);
    } else {
      container.appendChild(btn);
    }
  }

  return btn;
}

/**
 * Query zotero-pdf-translate's dictionary engine (dictSource) for a
 * full dictionary entry (phonetics + definitions), used as `exp` for
 * the local CSV wordbook.
 *
 * Returns both the result text and audio IPA entries, because some
 * services (e.g. BingDict) ONLY populate audio with IPA but NOT the
 * result text.
 */
export async function fetchDictResult(
  word: string,
  reader: _ZoteroTypes.ReaderInstance,
): Promise<{
  result: string;
  audio: { text: string; url: string }[];
  /** 词典源 service 名（供 extractFirstDefinition 按词典专用策略提取）。 */
  service: string;
} | null> {
  try {
    const pdf = (Zotero as any).PDFTranslate;
    if (!pdf?.api?.translate) return null;
    const enabled = Zotero.Prefs.get(
      "extensions.zotero.ZoteroPDFTranslate.enableDict",
      true,
    ) as boolean;
    if (!enabled) return null;
    const dictSource = Zotero.Prefs.get(
      "extensions.zotero.ZoteroPDFTranslate.dictSource",
      true,
    ) as string;
    if (!dictSource) return null;

    // 目标语言会影响词典结果，必须参与缓存键，避免切换语言后复用旧释义。
    const langto = getPdfTranslateTargetLang();
    const cacheKey = `${word}|${dictSource}|${langto}`;
    const cached = readLookupCache(dictCache, cacheKey);
    if (cached) return cached;

    const promise = (async (): Promise<DictResult | null> => {
      // 与 translateWord 相同，先让出一次微任务，确保缓存写入先于第三方调用。
      await Promise.resolve();
      try {
        // 显式传 langfrom/langto（与 translateWord 一致）：hover 目标总是
        // 英文单词。缺省时 pdf-translate 会走 autoDetectLanguage 自动推断，
        // 推断结果不稳定可能导致词典源请求失败（表现为 [请求错误]）。
        const task = await pdf.api.translate(word, {
          pluginID: config.addonID,
          service: dictSource,
          itemID: reader.itemID,
          langfrom: "en",
          langto,
        });
        // 必须同时满足 status=success 且有结果。词典服务请求可能 HTTP 成功但
        // 解析失败（如 Bing 页面无 description meta → Parse error），此时
        // task.result 是 "[请求错误] <服务名>..." 错误文本——若当作成功结果，
        // 弹窗会原样显示「请求错误」（extractFirstDefinition 的 fallback 会把
        // 含中文的错误行提取出来）。
        if (!task || task.status !== "success" || !task.result) {
          dbg(
            `fetchDictResult: non-success for "${word}" (service=${dictSource}, status=${task?.status})`,
          );
          return null;
        }
        return {
          result: task.result,
          audio: task.audio || [],
          service: dictSource,
        };
      } catch (e) {
        dbg(
          `fetchDictResult: request error for "${word}" (service=${dictSource}): ${String((e as any)?.message || e)}`,
        );
        return null;
      }
    })();

    // 失败结果不缓存（identity 校验防止旧请求删掉新一次成功的重试）。
    void promise.then((result) => {
      if (!result) deleteLookupCacheIfCurrent(dictCache, cacheKey, promise);
    });

    writeLookupCache(dictCache, cacheKey, promise);
    return promise;
  } catch {
    return null;
  }
}

/**
 * Best-effort extraction: from an audio text value, extract the bare IPA.
 * Handles various service formats:
 *   BingDict:      "ˈkɒmpjʊtə"           → "ˈkɒmpjʊtə"
 *   YoudaoDict:    "英 [ˈkɒmpjʊtə]"       → "ˈkɒmpjʊtə"
 *   HaiciDict:     "英 [ˈkɒmpjʊtə] 英"   → "ˈkɒmpjʊtə"
 *   CambridgeDict: "uk ˈkɒmpjʊtə  "      → "ˈkɒmpjʊtə"
 */
/** Extract first definition line from a dictionary result, stripping word-class labels. */
/** 词性标记词表（用于识别定义行与剥离 POS 前缀）。 */
const POS_WORDS =
  "linkv|attrib|auxv|interrog|interj|prefix|suffix|abbr|modal|modv|phr|idm|comb|pref|suff|sing|pl|pred|na|noun|verb|adjective|adverb|preposition|conjunction|pronoun|interjection|article|determiner|numeral|quantifier|symbol|n|vt|vi|adj|adv|a|ad|prep|conj|pron|int|art|aux|det|num|qua|sym|v|verbal|adverbial|prepositional|conjunctional|pronounal" +
  // 海词特殊缩写：<strong>vbl.</strong> 出现在 ul.dict-basic-ul > li
  "|vbl";

/**
 * 中文词性词表（科林斯 en-zh、海词中文释义、有道中文词典 等中文版词典）。
 * 包含复合词性（"及物动词"/"不及物动词"等）——科林斯常以"及物动词"
 * 单独成行；不含会与 `及物动词` 部分匹配的正则串（避免被 `动词` 单字
 * 误伤为复合词）。中文没有 \b word boundary，故 ZH_POS 单独走一条
 * look-ahead 正则。
 */
const ZH_POS_WORDS =
  "形容词|副词|动词|名词|介词|连词|代词|数词|量词|助词|叹词|助动词|象声词|拟声词|语气词|区别词|方位词|词缀|前缀|后缀|缩略语|简称|及物动词|不及物动词|情态动词|系动词|短语动词|动词短语|名词短语|形容词短语|副词短语|介词短语|固定搭配|派生词|派生|习语|例句|词组|短语|俚语|同义词|反义词|近义词|同根词|变形|变位";

/**
 * 纯 IPA 音标行字符白名单：字母 + IPA 符号 + 基础标点。
 * 用于让 FreeDictAPI 的 "həˈloʊ,hɛˈloʊ" / "wɜːrld" 这类无前缀无括号的
 * 音标行通过 isPhoneticLine 检测（英文句子/定义含 "/" 等字符会被排除）。
 * 覆盖常用 IPA 块：U+0250-U+02AF（IPA 扩展）、U+02B0-U+02FF（间距修饰字母，
 * 包含 ʰ ʲ ʷ 等上标）、U+0300-U+036F（组合变音符号）。
 */
const IPA_LINE_CHARS =
  "a-zA-Z\\u0250-\\u02AF\\u02B0-\\u02FF\\u0300-\\u036F,.;:\\s-";

/** 是否是音标/发音行（英 [...]、美 [...]、uk /.../、/ˈ.../、纯 IPA 等）。 */
function isPhoneticLine(l: string): boolean {
  return (
    // 语言前缀 + 音标：英 [...]、美 [...]、uk /.../、us /.../（容忍 uk/'... 复制失真）
    /^(英|美)\s*[[/(]/.test(l) ||
    /^(uk|us)\s*[/'[(]/.test(l) ||
    // /ˈ.../、[ˈ...]、(ˈ.../) 音标行
    (/^[/[(]/.test(l) && /[ˈˌəɜɪʊɔɒæɛʌθðʃʒŋɡʔɑɝɚɘɵɤɨ]/.test(l)) ||
    // "uk ˈkɒmpjʊtə" / "ˈkɒmpjʊtə" 等无括号形式
    (/^[a-z]+ /i.test(l) &&
      /[ˈˌəɜɪʊɔɒæɛʌθðʃʒŋɡʔɑ]/.test(l) &&
      !/[\u4e00-\u9fff]/.test(l)) ||
    // 纯 IPA 行（FreeDictAPI 的 "həˈloʊ,hɛˈloʊ"、剑桥音标 "kæt" 等）
    // 条件：行仅由字母+IPA+基础标点组成，且至少含一个 IPA 字符，无中文，
    //       无句末标点，长度 < 80（避免误判长英文句子）
    // IPA 必须允许 U+0300–U+036F 组合符号；这里不是拼写错误。
    // eslint-disable-next-line no-misleading-character-class
    (new RegExp(`^[${IPA_LINE_CHARS}]+$`, "i").test(l) &&
      /[ˈˌəɜɪʊɔɒæɛʌθðʃʒŋɡʔɑɝɚɘɵɤɨ]/.test(l) &&
      !/[\u4e00-\u9fff]/.test(l) &&
      !/[.!?]$/.test(l) &&
      l.length < 80)
  );
}

/** 是否是单独一行的词性标记：剑桥/科林斯的 "noun"/"verb"，剑桥的 "noun[C]"、"verb[I,T]" 变体；中文版词典的 "形容词"/"名词"/"及物动词" 等（含 [count] 等可数性标记）。 */
function isBarePosLine(l: string): boolean {
  return (
    // 英文 POS 整行（含 [bracket] 变体）
    new RegExp(`^(${POS_WORDS})\\b(?:\\[[^\\]]*\\])?\\.?\\s*$`, "i").test(l) ||
    // 中文 POS 整行（可含 [count] 等可数性/语法标记）
    new RegExp(`^(?:${ZH_POS_WORDS})(?:\\[[^\\]]*\\])?\\s*$`).test(l)
  );
}

/** 剥离行首 POS 前缀（英文 + 中文），可同时消费紧随其后的 [bracket] 标记（如科林斯 [count] / [不可数]）。无匹配时返回原字符串。 */
function stripPosPrefix(l: string): string {
  // 英文 POS：word boundary, optional [bracket], optional dot, optional space
  const en = l.replace(
    new RegExp(`^(${POS_WORDS})\\b(?:\\[[^\\]]*\\])?\\.?\\s*`, "i"),
    "",
  );
  if (en !== l) return en;
  // 中文 POS：中文无 \b，可选 [bracket]，可选空格
  return l.replace(
    new RegExp(`^(?:${ZH_POS_WORDS})(?:\\[[^\\]]*\\])?\\s*`),
    "",
  );
}

/**
 * 从词典结果中提取第一条释义（简译用）。
 *
 * 以 Translate for Zotero 的 dictSource（service 名）为分流依据，对每个词典
 * 使用专用提取策略——各词典 result 格式差异很大，纯通用启发式易误判：
 *  - webliodict（en-ja）：2.5.2 源码 process2 会把页面描述区标题「意味・対訳」
 *    当作第一项释义。去掉标题前缀后剩余即全部释义，取第一段日文释义
 *  - bingdict / youdaodict / haicidict / collinsdict / cambridgedict（en-zh）：
 *    跳过音标行 / 单独词性行（含 noun[C] 变体）/ 剑桥英文定义行，
 *    取第一个含中文的定义行
 *  - freedictionaryapi（en-en）：取 [noun] 英文定义行
 *  - gramotadict（ru）：取第一个有定义特征的行
 *  - 未知 service：通用启发式兜底
 */
function extractFirstDefinition(dict: string, service?: string): string {
  if (!dict) return "";
  const svc = String(service || "").toLowerCase();
  const lines = dict
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim());

  // Weblio（en-ja）专用：标题「意味・対訳」后可能直接接全部释义（同一行）
  if (svc.includes("weblio")) {
    for (const l of lines) {
      if (!l) continue;
      const m = l.match(/^意味[・·]対訳\s*(.*)$/);
      if (m) {
        // 2.5.2 的 process2 用 `:` 连接标题与释义（如 "意味・対訳:....と..."），
        // 去标题前缀后剩余可能以冒号等分隔符开头——先清理再取第一段，否则
        // split 第一段为空 → 简译显示「(无译文)」
        const rest = m[1].replace(/^[:：;；|、,，\s]+/, "").trim();
        if (rest) return cleanDefinition(rest, true);
        continue; // 标题独占一行 → 继续找
      }
      // 跳过区块标题/说明行（コア、項目を...、and/イディオム...）
      if (l === "コア" || /^項目/.test(l) || /^[a-z]+\//i.test(l)) continue;
      if (/[ぁ-んァ-ヶ]/.test(l)) return cleanDefinition(l, true);
    }
    return "";
  }

  let candidate = "";
  // 1. zh 词典：第一个「剥 POS 前缀后行首是中文」的定义行（正式释义行）。
  //    要求中文在行首或紧随 POS 前缀——避免选中英文标注开头的行
  //    （如必应对 were 的 "short. we are;"，行首是英文，切第一段会得到
  //    "short." 噪音）
  for (const l of lines) {
    if (!l || isPhoneticLine(l) || isBarePosLine(l)) continue;
    // 剑桥英文定义行（"1. guideword definition"）位于其中文释义之前，跳过
    if (/^\d+[.、)）]\s+[A-Za-z]/.test(l)) continue;
    const stripped = stripPosPrefix(l);
    if (/[\u4e00-\u9fff]/.test(stripped) && !/^[A-Za-z]/.test(stripped)) {
      candidate = l;
      break;
    }
  }
  // 2. 兜底：第一个含中文的行（如必应仅有网络释义行 "网络释义:是;..."）
  if (!candidate) {
    for (const l of lines) {
      if (!l || isPhoneticLine(l) || isBarePosLine(l)) continue;
      if (/[\u4e00-\u9fff]/.test(l)) {
        candidate = l;
        break;
      }
    }
  }

  // 3. 无中文（en-en / ru / 单释义行）：第一个非音标/非词性/非噪音行
  if (!candidate) {
    for (const l of lines) {
      if (!l || isPhoneticLine(l) || isBarePosLine(l)) continue;
      if (/^-{2,}$/.test(l)) continue; // 分隔线（freedictionaryapi 的 ----）
      if (/^\[(example|audio|synonym|antonym|note)\]/i.test(l)) continue; // 元信息
      candidate = l;
      break;
    }
  }
  if (!candidate) return "";

  let r = candidate;
  if (/[\u4e00-\u9fff]/.test(r)) {
    r = stripPosPrefix(r);
  } else {
    r = r.replace(/^\[[a-z]+\]\s*/i, "");
  }
  return cleanDefinition(r, false);
}

/**
 * 清理释义文本：去数字序号、按分隔符取第一段、清理括号注释。
 * 中文/日文释义常以 冒号/分号/顿号/逗号/空格 分隔多个义项，取第一个；
 * 英文定义（freedictionaryapi）保留完整句子，仅按分号/竖线切分。
 */
function cleanDefinition(r: string, jp: boolean): string {
  // 必应网络释义行："网络释义:是;过去式;..." → 剥前缀，取冒号后的第一条
  r = r.replace(/^\s*网络释义\s*[:：]\s*/, "");
  r = r.replace(/^\s*\d+[.、)）]\s*/, "");

  // 剥离行首括号/方括号注释（科林斯的例句 "(world, attitudes, role)"、
  // 标签 "(COMPUTING)"、可数性标记 "[count]"/"[count or uncount]" 等）。
  // 重复剥离以处理多层括号或括号后再接内容的情况——cleanDefinition
  // 末尾会再次扫除剩余括号注释；这里只清行首，避免 split 时被
  // 括号内的逗号/空格误导。
  let prev: string;
  do {
    prev = r;
    r = r.replace(/^\s*[（([【][^）)\]】]*[）)\]】]\s*/, "");
  } while (r !== prev);

  if (jp || /[\u4e00-\u9fff\u3040-\u30ff]/.test(r)) {
    // 省略号是搭配结构的一部分，不是义项分隔符。例如 among 应保留
    // “在 ... 之中”，不能因空格被截成“在”；分号后的下一义项仍不保留。
    const hasEllipsis = /(?:\.{3}|…)/.test(r);
    r = hasEllipsis
      ? r.split(/[:：;；|、,，]+/)[0].trim()
      : r.split(/[:：;；|、,，\s]+/)[0].trim();
  } else {
    r = r.split(/[;；|]/)[0].trim();
  }
  r = r
    .replace(/\s*[(（[][^)）\]]+[)）\]]\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return r;
}

/** 裸文本音标必须含 IPA 特征字符，避免把 computer 等普通单词当成音标。 */
function looksLikeIPA(s: string): boolean {
  return (
    /[ˈˌːəɜɪʊɔɒæɛʌθðʃʒŋɡʔɑɝɚɘɵɤɨ]/.test(s) &&
    /^[ˈˌːa-zA-Zəɜɪʊɔɒæɛʌθðʃʒŋɡʔɑɝɚɘɵɤɨ]+$/.test(s)
  );
}

/** Extract phonetic notation from a dictionary/translation result string. */
export function extractPhonetic(text: string): string {
  if (!text) return "";
  // 1. Try [...] (e.g. 英 [ˈkɒmpjʊtə])
  let m = text.match(/\[([^\]]+?)\]/);
  if (m) return m[1];
  // 2. Try /.../ (e.g. /ˈkɒmpjʊtə/)
  m = text.match(/\/([^/]+?)\//);
  if (m) return m[1];
  // 3. Try the first word of the first line if it looks like IPA
  const firstLine = text.split("\n")[0].trim();
  const firstWord = firstLine.split(/[\s,;]/)[0];
  if (firstWord && looksLikeIPA(firstWord)) return firstWord;
  return "";
}

export function stripAudioText(raw: string): string {
  // Try brackets first: "英 [ˈkɒmpjʊtə]" → "ˈkɒmpjʊtə"
  const bracketM = raw.match(/\[([^\]]+?)\]/);
  if (bracketM) return bracketM[1];
  // Strip language/region prefix: "uk ˈkɒmpjʊtə" → "ˈkɒmpjʊtə"
  const stripped = raw.replace(/^[a-z]{2}\s+/i, "").trim();
  return stripped;
}

export async function addWordToEudic(
  word: string,
  translateResult?: string,
  phon?: string,
  annotationCtx?: {
    attachmentID: number;
    reader?: any;
    range?: Range;
    viewportRects?: {
      top: number;
      left: number;
      width: number;
      height: number;
    }[];
    pageIndex?: number;
    pdfRects?: [number, number, number, number][];
    mouseX?: number;
    mouseY?: number;
    /** 取词高亮实际命中的词（复合词分段后为鼠标所在段，如 "Multi-View" → "Multi"）。 */
    annotatedWord?: string;
  },
  /** 例句原文（PDF 上下文句子）；成功加词后写入记忆 JSON ctx（M2）。 */
  contextLine?: string,
): Promise<boolean> {
  // 词形还原：主平台（欧路）遵循「词形选择」(lemmaMode)；本地生词表 /
  // Zotero 笔记（含同步至本地镜像）遵循「词形选择(本地)」(lemmaModeLocal)。
  // 两者相互独立，分别由设置面板中各自的下拉框控制。
  const raw = getPref("lemmaMode") === "lemma" ? toLemma(word) : word;
  const rawLocal =
    getPref("lemmaModeLocal") === "lemma" ? toLemma(word) : word;
  // Remove sentence-case capitalization (e.g. "Subsequently" → "subsequently")
  // but preserve true acronyms / all-caps words (e.g. "NASA" stays "NASA").
  const keepCase = (v: string) =>
    word === word.toUpperCase() && word.length > 1 ? v : v.toLowerCase();
  const lemma = keepCase(raw);
  const lemmaLocal = keepCase(rawLocal);
  if (lemma !== word || lemmaLocal !== word) {
    try {
      Zotero.debug(
        `[hover-translate-eudic] lemmatise: "${word}" → main="${lemma}", local="${lemmaLocal}"`,
      );
    } catch {
      /* ignore */
    }
  }
  const platform = getPref("wordbookPlatform") as string;
  const syncMode = getPref("syncToLocal") as string;
  // 云端单词且未开启镜像/注释时，不需要原文链接；跳过 SDT 映射和动态模块加载，
  // 让首个平台请求尽快发出。只有本地存储或确实要同步注释时才构建 src。
  const needsSource =
    platform === "local" ||
    platform === "zotero" ||
    syncMode === "local" ||
    syncMode === "zotero" ||
    !!(annotationCtx && getPref("enableAnnotationSync"));
  // ── Zotero 10 阅读模式(SDT)适配(2026-08-22) ──
  // SDT 悬停场景无 C 通道(__hteLastLocated=null)，annotationCtx 缺
  // pdfRects/pageIndex → src 跳转链接缺 position 参数、注释同步失败。
  // 用官方 mapper(SDTView.toSelector) 把 SDT range 映射回 PDF 用户坐标，
  // 回填后下游 buildSourceLink 与 syncWordAnnotation 自然恢复。
  if (needsSource) {
    try {
      const ctxAny = annotationCtx as any;
      if (
        ctxAny?.range &&
        ctxAny.reader &&
        !ctxAny.pdfRects?.length &&
        !Number.isInteger(ctxAny.pageIndex)
      ) {
        const { sdtRangeToSourcePosition } = await import("../utils/window");
        const sdtPos = sdtRangeToSourcePosition(ctxAny.reader, ctxAny.range);
        if (sdtPos) {
          ctxAny.pdfRects = sdtPos.rects;
          ctxAny.pageIndex = sdtPos.pageIndex;
        } else {
          // mapper 失败 → page 兜底（至少生成 ?page=N 定位当前页）。
          // Zotero 10 实例无 reader.state.pageIndex，需多路径探测。
          const { getReaderCurrentPageIndex } = await import("../utils/window");
          const pg = getReaderCurrentPageIndex(ctxAny.reader);
          if (pg != null) {
            ctxAny.pageIndex = pg;
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  // 构建原文跳转链接（zotero://open-pdf/...），供本地生词表 / Zotero 笔记条目跳转使用
  let src = "";
  if (needsSource) {
    try {
      const readerAny: any = (annotationCtx as any)?.reader;
      const item: any = readerAny?.item ?? readerAny?._item;
      const pageIndex =
        (annotationCtx as any)?.pageIndex ?? readerAny?.state?.pageIndex;
      const rects = (annotationCtx as any)?.pdfRects;
      if (item?.key) {
        const { buildSourceLink } = await import("./zoteroNote");
        src = buildSourceLink({
          attachmentKey: item.key,
          libraryID: item.libraryID,
          pageIndex: Number.isInteger(pageIndex) ? pageIndex : undefined,
          rects: Array.isArray(rects) && rects.length ? rects : undefined,
        });
      }
    } catch {
      /* ignore */
    }
  }
  let ok = false;
  if (platform === "maimemo") {
    const client = createMaimemoClientFromPrefs();
    if (!client) return false;
    const categoryId = getPref("maimemoCategoryId") as string;
    const res = await client.addWord(word.toLowerCase(), categoryId);
    ok = res.success;
  } else if (platform === "local") {
    // 翻译成功（有释义）→ 正常行；失败 → status=failed, tries=1，
    // 重启 Zotero 后自动重试补全（见 localWordbook.retryFailedLocalWords）
    const hasResult = !!(translateResult && translateResult.trim());
    ok = await addWordToLocal({
      word: lemmaLocal,
      phon: phon || "",
      exp: translateResult || "",
      src,
      status: hasResult ? "" : "failed",
      tries: hasResult ? 0 : 1,
    });
  } else if (platform === "shanbay") {
    const client = createShanbayClientFromPrefs();
    if (!client) return false;
    const res = await client.addWord(word.toLowerCase());
    ok = res.success;
  } else if (platform === "zotero") {
    // 翻译成功（有释义）→ completed（不渲染图标）；失败 → failed（渲染 ❌）
    const hasResult = !!(translateResult && translateResult.trim());
    ok = await addWordToZoteroNote({
      title: getNoteTitle(),
      word: lemmaLocal,
      phon: phon || "",
      exp: translateResult || "",
      src,
      status: hasResult ? "completed" : "failed",
      tries: hasResult ? 0 : 1,
    });
  } else {
    // platform === "eudic" (explicit guard, not fallthrough)
    if (platform !== "eudic") {
      Zotero.debug(
        `[hover-translate-eudic] unknown platform="${platform}", skipping`,
      );
      return false;
    }
    const client = createEudicClientFromPrefs();
    if (!client) return false;
    const categoryId = getPref("eudicCategoryId");
    // 欧路遵循词形设置；墨墨/扇贝仍提交原始表面词形，由平台自行还原。
    const res = await client.addWord(lemma, categoryId);
    ok = res.success;
  }

  // 云端主平台成功后，本地镜像写入转入后台。镜像本来就是 best-effort，
  // 不应让第二次磁盘/数据库写入延迟主平台的 ✓ 反馈；完成后再次刷新面板。
  if (
    ok &&
    (platform === "eudic" || platform === "shanbay" || platform === "maimemo")
  ) {
    if (syncMode === "local" || syncMode === "zotero") {
      void (async () => {
        try {
          const hasResult = !!(translateResult && translateResult.trim());
          const params = {
            word: lemmaLocal,
            phon: phon || "",
            exp: translateResult || "",
            src,
            status: hasResult
              ? syncMode === "zotero"
                ? "completed"
                : ""
              : "failed",
            tries: hasResult ? 0 : 1,
          };
          if (syncMode === "local") {
            await addWordToLocal(params);
          } else {
            await addWordToZoteroNote({ title: getNoteTitle(), ...params });
          }
          const { refreshAllPanels } = await import("./wordbookPanel");
          refreshAllPanels();
        } catch (e: any) {
          try {
            Zotero.debug(
              `[hover-translate-eudic] background syncToLocal error: ${e?.message || e}`,
            );
          } catch {
            /* ignore */
          }
        }
      })();
    }
  }

  // 面板刷新不阻塞加词按钮的 ✓ 反馈；云端未启用镜像时尤其无需等待模块加载。
  if (ok) {
    void import("./wordbookPanel")
      .then(({ refreshAllPanels }) => refreshAllPanels())
      .catch(() => {
        /* best-effort */
      });
  }

  // Sync annotation after successful wordbook add (best-effort, never throws).
  if (ok && annotationCtx) {
    try {
      try {
        (globalThis as any).Zotero?.debug?.(
          `[hte-ann] hoverTranslate: wordbook add ok, calling syncWordAnnotation, ` +
            `attachmentID=${annotationCtx.attachmentID}, hasRange=${!!annotationCtx.range}, ` +
            `hasReader=${!!annotationCtx.reader}`,
        );
      } catch {
        /* ignore */
      }
      const { syncWordAnnotation } = await import("./annotationSync");
      void syncWordAnnotation({
        attachmentID: annotationCtx.attachmentID,
        // 注释文本用取词高亮实际命中的词（复合词分段后 = 鼠标所在段）。
        // 与取词高亮保持一致：高亮哪个词，注释就标哪个词（v0.4.1 修复）。
        word: annotationCtx.annotatedWord || word,
        translation: translateResult || "",
        reader: annotationCtx.reader,
        range: annotationCtx.range,
        viewportRects: annotationCtx.viewportRects,
        // 透传 C 通道已分段 rects + 鼠标坐标：annotationSync 内部重新
        // locateWord 时无坐标 → 分段失效 → 注释覆盖整个连词（用户报告）。
        pdfRects: annotationCtx.pdfRects,
        mouseX: annotationCtx.mouseX,
        mouseY: annotationCtx.mouseY,
        pageIndex: annotationCtx.pageIndex,
      });
    } catch {
      /* ignore annotation errors */
    }
  } else {
    try {
      (globalThis as any).Zotero?.debug?.(
        `[hte-ann] hoverTranslate: skip sync (ok=${ok}, hasCtx=${!!annotationCtx})`,
      );
    } catch {
      /* ignore */
    }
  }
  // 例句原文写入记忆（M2）：词已成功加入词表时记录 ctx 供背诵弹窗背面
  // 展示「原文」例句。优先用 locate 子系统取完整句子（跨 textLayer 节点，
  // 句子完整）；失败回退 mousemove 时捕获的单节点 contextLine。best-effort。
  // 性能（v0.3.8）：整体放入后台异步执行，sentenceForWordRect 的 PDF 文本
  // 扫描不再阻塞调用方的 ✓ 反馈。
  if (ok) {
    void (async () => {
      let finalCtx = contextLine || "";
      try {
        const rd = (annotationCtx as any)?.reader;
        const pg = (annotationCtx as any)?.pageIndex;
        const rects = (annotationCtx as any)?.pdfRects;
        if (rd && pg != null && rects?.length) {
          const { sentenceForWordRect } =
            await import("../locate/sentence-locator");
          const { getReaderInnerWindow } = await import("../utils/window");
          const iw = getReaderInnerWindow(rd);
          if (iw) {
            const s = await sentenceForWordRect(rd as object, iw, pg, rects);
            if (s) finalCtx = s;
          }
        }
      } catch {
        /* keep fallback */
      }
      if (finalCtx) {
        try {
          const { setWordCtx } = await import("./reciteMemory");
          // 取词高亮命中的词形（可能含变形），记录供精确高亮
          void setWordCtx(
            lemma,
            finalCtx,
            (annotationCtx as any)?.annotatedWord,
          );
        } catch {
          /* ignore */
        }
      }
    })();
  }
  return ok;
}

/* ----------------------------- helpers ----------------------------- */

/**
 * 解析 CSS 颜色字符串为 {r,g,b,a}。支持 #rgb/#rrggbb/rgb()/rgba()。
 * 解析失败返回 null。alpha 缺省为 1。
 */
function parseRgba(
  color: string,
): { r: number; g: number; b: number; a: number } | null {
  const c = String(color || "").trim();
  const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3)
      h = h
        .split("")
        .map((x) => x + x)
        .join("");
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const rgb = c.match(
    /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)/i,
  );
  if (rgb) {
    return {
      r: parseInt(rgb[1]),
      g: parseInt(rgb[2]),
      b: parseInt(rgb[3]),
      a: rgb[4] !== undefined ? parseFloat(rgb[4]) : 1,
    };
  }
  return null;
}

/** RGB 亮度（0-255，Rec.601 加权）。 */
function rgbLuminance(r: number, g: number, b: number): number {
  return (r * 299 + g * 587 + b * 114) / 1000;
}

/**
 * 读取窗口「实际渲染背景」亮度（跳过透明层）。
 *
 * 2026-08-22 修复：旧逻辑把透明背景 rgba(0,0,0,0) 的 rgb(0,0,0) 当黑色
 * （亮度 0 < 128 → 误判深色）。Zotero 10 阅读模式 SDT iframe 的 body
 * 背景是透明的（实际底色由 documentElement 的 --background-color 提供），
 * 旧逻辑必然误判。现在逐层（body → documentElement）解析，alpha < 0.05
 * 的透明层跳过，只统计真实可见底色。
 */
function renderedBackgroundLuminance(innerWin: Window): number | null {
  try {
    const doc = innerWin.document;
    if (!doc) return null;
    const layers: HTMLElement[] = [];
    try {
      if (doc.body) layers.push(doc.body as HTMLElement);
    } catch {
      /* ignore */
    }
    try {
      if (doc.documentElement) layers.push(doc.documentElement as HTMLElement);
    } catch {
      /* ignore */
    }
    for (const el of layers) {
      const bg = innerWin.getComputedStyle(el)?.backgroundColor || "";
      const parsed = parseRgba(bg);
      if (!parsed) continue;
      // 透明层（如 rgba(0,0,0,0)）不代表实际底色，跳过
      if (parsed.a < 0.05) continue;
      return rgbLuminance(parsed.r, parsed.g, parsed.b);
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** Detect if Zotero is in dark mode using multiple strategies. */
function isDarkMode(innerWin?: Window): boolean {
  // Strategy 1 (zotero-style 约定): main window <window> root `theme`
  // attribute — the authoritative signal for Zotero's own day/night toggle
  // (Preferences → Appearance → theme). zotero-style follows it via the
  // `window[theme="dark"]` CSS selector; we read the same attribute.
  // Zotero 9 / zotero-style 6 可能改用 data-theme / data-bs-theme，一并读取。
  try {
    const mainWin = Zotero.getMainWindow();
    const docEl = mainWin.document.documentElement;
    if (docEl) {
      const theme =
        docEl.getAttribute("theme") ||
        docEl.getAttribute("data-theme") ||
        docEl.getAttribute("data-bs-theme");
      if (theme === "dark") return true;
      // 显式 light 也直接采用（Zotero 手动切换日间，不跟随系统）
      if (theme === "light") return false;
    }
  } catch {
    /* ignore */
  }
  // Strategy 1.5 (2026-08-22 新增): Zotero 10 阅读模式(SDT) iframe 的
  // data-color-scheme 属性 —— 官方 DOMView._updateColorScheme 把最终生效的
  // 亮暗写入 SDT documentElement.dataset.colorScheme（reader.js 的
  // :root[data-color-scheme=dark] CSS 与其同源）。这是阅读模式亮暗的
  // 权威信号：显式 dark/light 直接采用，不再落入后面的系统/背景猜测
  // （修复：阅读模式弹窗恒深色、高亮恒半透明「像覆盖层」）。
  if (innerWin) {
    try {
      const sdtScheme =
        innerWin.document?.documentElement?.getAttribute?.("data-color-scheme");
      if (sdtScheme === "dark") return true;
      if (sdtScheme === "light") return false;
    } catch {
      /* ignore */
    }
  }
  // Strategy 2 (2026-08-22 重写): innerWin 实际渲染背景亮度。
  // 透明层跳过（旧逻辑把 SDT 透明 body 当纯黑 → 恒判深色）。
  if (innerWin) {
    const lum = renderedBackgroundLuminance(innerWin);
    if (lum != null && lum < 128) return true;
    if (lum != null) return false;
  }
  // Strategy 3: Check Zotero UI theme preference.
  try {
    const uiTheme = Zotero.Prefs.get("ui.theme", true);
    if (uiTheme === "dark" || uiTheme === 2) return true;
  } catch {
    /* ignore */
  }
  // Strategy 4: Zotero 9/10 主窗口 CSS 变量（--material-*）或根背景亮度。
  // Zotero 9 / zotero-style 6 用 CSS 变量驱动明暗主题，theme 属性可能缺失。
  try {
    const mainWin = Zotero.getMainWindow();
    const docEl = mainWin.document.documentElement;
    if (docEl) {
      const cs = mainWin.getComputedStyle(docEl);
      if (cs) {
        const bgVar =
          cs.getPropertyValue("--material-background") ||
          cs.getPropertyValue("--fill-primary") ||
          "";
        const parsed = parseRgba(bgVar);
        if (parsed && parsed.a >= 0.05) {
          const lum = rgbLuminance(parsed.r, parsed.g, parsed.b);
          if (lum < 128) return true;
          return false;
        }
        // 根元素自身背景（非透明才有效）
        const rootParsed = parseRgba(cs.backgroundColor || "");
        if (rootParsed && rootParsed.a >= 0.05) {
          const lum = rgbLuminance(rootParsed.r, rootParsed.g, rootParsed.b);
          if (lum < 128) return true;
          return false;
        }
      }
    }
  } catch {
    /* ignore */
  }
  // Strategy 5 (系统级兜底，最后): matchMedia。SDT iframe 会继承系统
  // color-scheme，只能作为无任何显式信号时的最后猜测。
  if (innerWin) {
    try {
      const mql = innerWin.matchMedia("(prefers-color-scheme: dark)");
      if (mql) {
        if (mql.matches) return true;
      }
    } catch {
      /* matchMedia not available */
    }
  }
  return false;
}

/** 计算 CSS 颜色字符串的亮度（0-255）。支持 #rgb/#rrggbb/rgb()/rgba()/var 解析失败返回 null。 */
function cssColorLuminance(color: string): number | null {
  const parsed = parseRgba(color);
  if (!parsed) return null;
  return rgbLuminance(parsed.r, parsed.g, parsed.b);
}

/**
 * 弹窗排版隔离(2026-08-22):向宿主文档注入一条规则,固定弹窗及其全部
 * 后代的字距/词距。背景:Zotero 10 阅读模式(SDT)样式表规则
 * `body, body * { letter-spacing/word-spacing: var(--content-*) }` 会命中
 * 弹窗的每一个后代元素——直接命中的规则优先于从 popup 根继承,所以仅在
 * 弹窗根元素 inline 声明不够,子元素(含动态创建的按钮)仍会跟随阅读模式
 * 的字间距/词间距设置变化(2026-08-22 追加:line-height 同理——SDT 的行高
 * 规则直接命中弹窗后代,未显式设行高的单词行/状态行被撑高,弹窗高度与
 * 单词-译文间距跟随阅读模式行距滑块变化)。本规则用 ID 选择器(特异性
 * (1,0,0) 高于 body * 的 (0,0,2))覆盖之,无需 !important;PDF 模式下无
 * 冲突规则,normal 即默认值。字距取 normal(2026-08-22 用户确认,由
 * 0.02em 回退):保持字体默认密度,与主流桌面 UI 弹窗一致。译文行的显式
 * 内联 line-height(ZPPT lineHeight pref)优先级更高,不受影响。
 * 幂等:按 style 元素 id 查重,弹窗反复重建不重复注入。
 */
function ensurePopupSpacingStyle(doc: Document) {
  const STYLE_ID = `${POPUP_ID}-spacing-style`;
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `#${POPUP_ID}, #${POPUP_ID} *, #${DICT_POPUP_ID}, #${DICT_POPUP_ID} * { letter-spacing: normal; word-spacing: normal; line-height: normal; }`;
  (doc.head ?? doc.documentElement)?.appendChild(style);
}

/** Return theme-aware color set for the popup. Caches dark-mode result (D5). */
function getThemeColors(innerWin?: Window) {
  if (_cachedDark === null) {
    _cachedDark = isDarkMode(innerWin);
  }
  const dark = _cachedDark;
  if (dark) {
    return {
      bg: "#2c323e",
      border: "#4c566a",
      raw: "#b0b8c4",
      status: "#8a909a",
      primary: "#e0e4ea",
      secondary: "#a8b0bc",
      btnBg: "rgba(255,255,255,0.06)",
      btnBorder: "rgba(180,180,180,0.3)",
      divider: "rgba(255,255,255,0.1)",
      shadow: "0 4px 12px rgba(0,0,0,0.15), 0 0 0 1px rgba(255,255,255,0.30)",
    };
  }
  return {
    bg: "#ffffff",
    border: "#d4d4d4",
    raw: "#666666",
    status: "#888888",
    primary: "#1a1a1a",
    secondary: "#555555",
    btnBg: "rgba(255,255,255,0.04)",
    btnBorder: "rgba(130,130,130,0.38)",
    divider: "#e0e0e0",
    shadow: "0 4px 12px rgba(0,0,0,0.15)",
  };
}

/**
 * 把主题色板写入弹窗根元素的 CSS 变量。所有子元素通过
 * `var(--hte-*)` 引用颜色，主题切换（zotero-style 的
 * window[theme="dark"] 变化）时只需调用本函数重设根元素变量，
 * 已打开的弹窗即可实时换肤，无需重建 DOM 或重新翻译。
 */
function applyThemeVars(
  popup: HTMLElement,
  tc: ReturnType<typeof getThemeColors>,
) {
  const s = popup.style;
  s.setProperty("--hte-bg", tc.bg);
  s.setProperty("--hte-border", tc.border);
  s.setProperty("--hte-raw", tc.raw);
  s.setProperty("--hte-status", tc.status);
  s.setProperty("--hte-primary", tc.primary);
  s.setProperty("--hte-secondary", tc.secondary);
  s.setProperty("--hte-btn-bg", tc.btnBg);
  s.setProperty("--hte-btn-border", tc.btnBorder);
  s.setProperty("--hte-divider", tc.divider);
  s.setProperty("--hte-shadow", tc.shadow);
}

function getTranslateFontPrefs(): { fontSize: string; lineHeight: string } {
  try {
    const fs = Zotero.Prefs.get(
      "extensions.zotero.ZoteroPDFTranslate.fontSize",
      true,
    );
    const lh = Zotero.Prefs.get(
      "extensions.zotero.ZoteroPDFTranslate.lineHeight",
      true,
    );
    return {
      fontSize: fs != null ? String(fs) : "14",
      lineHeight: lh != null ? String(lh) : "1.4",
    };
  } catch {
    return { fontSize: "14", lineHeight: "1.4" };
  }
}

function injectPopupStyle(innerWin: Window) {
  const doc = innerWin.document;
  if ((doc as any)[STYLE_INJECTED_FLAG]) return;
  (doc as any)[STYLE_INJECTED_FLAG] = true;
  // D6: last-pointer tracking merged into the capture-phase onMouseMove
  // (one listener per window instead of two). No extra listener here.
}

function clearHover(innerWin: Window) {
  // 使飞行中的 highlightHit 任务失效(递增序号),避免其完成后复活已清除的高亮
  invalidateHighlightSession(innerWin);
  clearHighlight(innerWin);
  clearPopup(innerWin);
  // 自愈:用户主动放弃(划词/点击弹窗外/非 PDF 区域) → 清空 lastRange,不复活高亮
  (innerWin as any).__hteLastRange = null;
  (innerWin as any).__hteCachedC = null; // C 锁定:主动清除时释放
}

function clearPopup(innerWin: Window) {
  // 即使 DOM 已不存在，也必须撤销旧计时器和截止时间；否则随后创建的新
  // 弹窗可能被上一个弹窗的 close timer 误关。
  cancelPopupAutoClose(innerWin);
  try {
    delete (innerWin as any).__hoverCloseExpiry;
  } catch {
    /* ignore */
  }
  const el = innerWin.document.getElementById(POPUP_ID);
  // 双弹窗:释义弹窗独立清理——不能依赖主弹窗存在(原早退守卫会漏删)
  const dictEl = innerWin.document.getElementById(DICT_POPUP_ID);
  if (!el && !dictEl) return;
  if (el) {
    // 问题2兜底:鼠标仍在弹窗上时销毁(mouseleave 不触发),清联动高亮
    try {
      (el as any).__hteAnchorClear?.();
    } catch {
      /* ignore */
    }
    // 断开 ResizeObserver，避免移除后残留观察器
    try {
      const ro = (el as any).__hteResizeObserver as ResizeObserver | undefined;
      ro?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      stopAudio();
    } catch {
      /* ignore */
    }
    el.remove();
    // 弹窗清除 → 发音快捷键失效（避免播放已关闭单词的发音）
    try {
      setActivePron(null);
    } catch {
      /* ignore */
    }
  }
  if (dictEl) dictEl.remove();
}
