/**
 * Pronunciation module.
 *
 * - buildTtsFallbackUrls(): 构建 TTS 兜底 URL 链（有道 → Google）。
 * - playAudio(): 播放音频 URL 链（多级回退：主窗口 <audio> → 加载失败自动
 *   切换下一个 URL），供发音按钮点击、自动发音、发音快捷键、生词本面板共用。
 * - setActivePron(): 记录当前悬停弹窗的发音数据（翻译完成后由
 *   hoverTranslate 调用；弹窗清除时置 null）。
 * - installPronunciationShortcut(): 在 reader 窗口安装 keydown
 *   capture 监听，命中「发音快捷键」时播放当前取词单词发音。
 *
 * 设计说明（与加词快捷键对称）：
 *   - 加词快捷键：setActiveAddBtn 记录 +按钮 → 命中后 activeBtn.click()
 *   - 发音快捷键：setActivePron 记录 {audioUrls, win} → 命中后直接播放。
 *     不依赖「发音按钮」是否显示——只要取词翻译完成拿到音频即可。
 *   - 快捷键互斥（发音 vs 加词）由偏好面板的输入层保证（两 pref 值
 *     不相同），本模块不重复校验。
 *
 * 发音优先级（用户需求，弹窗与面板统一）：
 *   1. 当前词典源的真人发音（tr.task.audio / dictResult.audio）
 *   2. 有道 TTS 合成（国内可达）
 *   3. Google TTS 合成（最终兜底）
 * playAudio 依次尝试，前一来源加载失败自动切换下一个。
 */
import { getPref } from "../utils/prefs";
import { parseKeybinding, matchesKeybinding } from "./addWordShortcut";
// 复用 hoverTranslate 的弹窗自动关闭暂停/恢复（快捷键播放期间弹窗不中途消失）
import { cancelPopupAutoClose, resumePopupAutoClose } from "./hoverTranslate";

/**
 * 构建 TTS 兜底 URL 链：有道优先（国内可达，英文词 type=1 英音），
 * Google TTS 最终兜底（按 lang 合成，支持多语言）。语言取 eudicLanguage。
 */
export function buildTtsFallbackUrls(word: string, lang?: string): string[] {
  const raw = String(word || "").trim();
  if (!raw) return [];
  const w = encodeURIComponent(raw);
  const l = encodeURIComponent(lang || (getPref("eudicLanguage") as string) || "en");
  return [
    `https://dict.youdao.com/dictvoice?audio=${w}&type=1`,
    `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${l}&q=${w}`,
  ];
}

/**
 * 播放音频 URL 链。依次尝试，当前 URL 加载失败（error/abort 事件）或
 * play() 被拒绝时自动切换下一个；全部失败输出 debug 日志。
 *
 * 创建位置优先级：
 *   1. 主窗口 document —— chrome 环境无 CSP / autoplay 限制（实测可靠；
 *      reader viewer.html 的 CSP 会拦截外部音频加载，不能作为首选）
 *   2. 传入的 win（reader inner window）document —— 点击事件发生地有用户
 *      激活，仅当主窗口不可用时使用
 *   3. 全局 Audio 构造器（参考项目 zotero-pdf-translate 的实现）
 * 同一元素串行换 src 重试，避免并发。
 */
/**
 * 模块级唯一活动 <audio> 引用。新播放会先暂停并移除旧元素，再创建新元素，
 * 避免复用 src 时旧加载的 abort 被误判为当前来源失败；任何时刻只有一条播放链。
 */
let sharedAudio: any = null;
/** 播放代次：被替换/停止后，旧 play() Promise 不得再启动状态回调。 */
let playGeneration = 0;
/** 当前播放链创建的 Object URL，结束、替换和停止时统一释放。 */
const activeBlobUrls = new Set<string>();

function releaseActiveBlobUrls(): void {
  for (const url of activeBlobUrls) {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }
  activeBlobUrls.clear();
}

/** 获取/重建单例 audio 元素（原 playAudio 内三级创建逻辑上移）。 */
function ensureSharedAudio(win?: Window): any {
  // 每次播放用全新 audio 元素：复用单例时，设置新 src 会触发旧加载的 abort
  // 事件，被 onFail 误判为「当前 URL 加载失败」而连锁跳过所有来源
  // （Debug Output 实测 "all 2 source(s) failed (last: abort)"）。新元素无
  // 旧加载，从根源杜绝 abort 误判。
  try {
    if (sharedAudio) {
      sharedAudio.onerror = null;
      sharedAudio.onabort = null;
      if (typeof sharedAudio.pause === "function") sharedAudio.pause();
      if (sharedAudio.parentNode) {
        sharedAudio.parentNode.removeChild(sharedAudio);
      }
    }
  } catch { /* ignore */ }
  sharedAudio = null;
  try {
    const mainWin = (globalThis as any).Zotero?.getMainWindow?.();
    if (mainWin?.document) {
      sharedAudio = mainWin.document.createElement("audio");
      sharedAudio.style.display = "none";
      // 挂载到 DOM：保证 isConnected 且浏览器允许后续无手势自动播放
      try {
        (mainWin.document.body || mainWin.document.documentElement)?.append(
          sharedAudio,
        );
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  if (!sharedAudio && win?.document) {
    try {
      sharedAudio = win.document.createElement("audio");
      sharedAudio.style.display = "none";
      try {
        (win.document.body || win.document.documentElement)?.append(sharedAudio);
      } catch { /* ignore */ }
    } catch { /* ignore */ }
  }
  if (!sharedAudio) {
    try {
      sharedAudio = new ((globalThis as any).Audio)();
    } catch { /* ignore */ }
  }
  return sharedAudio;
}

/** 200ms 内同一首 URL 链的重复触发视为同一次播放意图（防御性去抖）。 */
let lastPlayAt = 0;
let lastPlayKey = "";

/** 当前播放中状态回调（单例：新播放取代旧播放时旧回调先置 false）。 */
let playingStateCb: ((playing: boolean) => void) | null = null;

/** 停止当前 HTML Audio，并让所有尚未完成的播放回调失效。 */
export function stopAudio(): void {
  playGeneration += 1;
  // 显式停止代表新的用户意图，不应被停止前的 200ms 去抖阻止重播。
  lastPlayAt = 0;
  lastPlayKey = "";
  const audio = sharedAudio;
  const cb = playingStateCb;
  playingStateCb = null;
  sharedAudio = null;
  if (audio) {
    try {
      audio.onerror = null;
      audio.onabort = null;
      audio.onended = null;
      audio.pause?.();
      audio.parentNode?.removeChild?.(audio);
    } catch { /* ignore */ }
  }
  releaseActiveBlobUrls();
  firePlaying(cb, false);
}

/**
 * 统一的播放状态通知入口（方案 1，对齐 +按钮模式）：播放成功立即亮均衡器、
 * 跳过闪烁，一个状态一个图标，颜色全程平稳。false=立即恢复图标。
 */
function firePlaying(cb: ((playing: boolean) => void) | null | undefined, on: boolean): void {
  if (!cb) return;
  try { cb(on); } catch { /* ignore */ }
}

export function playAudio(
  urls: string | string[],
  win?: Window,
  flashBtn?: HTMLButtonElement | null,
  /** 播放状态回调：true=开始播放，false=播放结束/全部失败/被新播放取代 */
  onPlaying?: (playing: boolean) => void,
  /** 播放速率（0.5-2.0，默认 1.0；背诵弹窗按 reciteSpeakRate 传入） */
  rate?: number,
  /** 仅所有来源均失败时调用；正常结束或被用户替换不算失败。 */
  onFailure?: () => void,
): void {
  const list = (Array.isArray(urls) ? urls : [urls]).filter((u) => !!u);
  if (list.length === 0) return;
  // v0.4.x P4 防御：同 URL 链 200ms 内重复触发只播一次（keydown 监听可能被
  // 多次触发 / 多个窗口同时命中）。按钮 click 场景单次调用不受影响。
  const now = Date.now();
  if (list[0] === lastPlayKey && now - lastPlayAt < 200) return;
  lastPlayKey = list[0];
  lastPlayAt = now;

  const generation = ++playGeneration;
  releaseActiveBlobUrls();
  for (const url of list) {
    if (url.startsWith("blob:")) activeBlobUrls.add(url);
  }

  let idx = 0;
  const audio = ensureSharedAudio(win);
  let settled = false;
  // 播放中状态回调管理：新播放取代旧播放时先把旧的置 false（单例化语义）
  if (playingStateCb && playingStateCb !== onPlaying) {
    firePlaying(playingStateCb, false);
  }
  playingStateCb = onPlaying ?? null;
  // 当前正在尝试的 URL。所有失败回调（error/abort/play-reject）都绑定
  // URL 身份：仅当 currentUrl 仍是触发失败的那个 URL 时才切换——防止
  // play() 被拒 + error 事件对同一 URL 双触发导致跳过下一个来源。
  let currentUrl = "";

  const tryNext = (reason?: string) => {
    if (settled || generation !== playGeneration) return;
    if (idx >= list.length) {
      settled = true;
      firePlaying(playingStateCb, false);
      playingStateCb = null;
      try { onFailure?.(); } catch { /* ignore */ }
      releaseActiveBlobUrls();
      try {
        (globalThis as any).Zotero?.debug?.(
          `[hover-translate-eudic] playAudio: all ${list.length} source(s) failed` +
          (reason ? ` (last: ${reason})` : ""),
        );
      } catch { /* ignore */ }
      return;
    }
    const url = list[idx++];
    if (!audio) {
      // 元素创建失败（ensureSharedAudio 已尝试三级回退）
      settled = true;
      firePlaying(playingStateCb, false);
      playingStateCb = null;
      try { onFailure?.(); } catch { /* ignore */ }
      releaseActiveBlobUrls();
      try {
        (globalThis as any).Zotero?.debug?.(
          "[hover-translate-eudic] playAudio: cannot create <audio> element",
        );
      } catch { /* ignore */ }
      return;
    }
    const onFail = (reason: string) => {
      if (settled || generation !== playGeneration) return;
      if (currentUrl !== url) return; // 该失败已不属于当前 URL（已切换/已换 src）
      tryNext(reason);
    };
    try {
      audio.onerror = () => onFail("load-error");
      audio.onabort = () => onFail("abort");
      currentUrl = url;
      audio.src = url;
      // 不显式 load()：src 赋值已触发资源加载；再 load() 会 abort 首次加载并
      // fire abort 事件，被 onFail 误判为当前 URL 失败而连锁切换来源。
      if (rate != null) {
        const safeRate = Number.isFinite(rate) && rate > 0
          ? Math.min(2, Math.max(0.5, rate))
          : 1;
        try { audio.playbackRate = safeRate; } catch { /* ignore */ }
      }
      const p: any = audio.play();
      if (p && typeof p.catch === "function") {
        p.then(() => {
          if (
            generation === playGeneration &&
            sharedAudio === audio &&
            currentUrl === url
          ) {
            settled = true; // 播放已开始
            firePlaying(onPlaying, true);
            try {
              audio.onended = () => {
                if (generation !== playGeneration || sharedAudio !== audio) return;
                firePlaying(onPlaying, false);
                playingStateCb = null;
                releaseActiveBlobUrls();
              };
            } catch { /* ignore */ }
            // 播放成功反馈（方案 1，对齐 +按钮模式）：有均衡器回调时跳过
            // 闪烁——均衡器立即出场即"播放中"的确认，闪烁的 brightness
            // 压暗会与 #ccc 竖条叠加造成颜色突跳。无回调场景保留闪烁。
            if (flashBtn && !onPlaying) flashPronButton(flashBtn);
          }
        }).catch(() => {
          if (currentUrl === url) onFail("play-rejected");
        });
      }
    } catch (e) {
      if (currentUrl === url) tryNext(String((e as any)?.message || e));
    }
  };

  // v0.4.x P4 单例化：新调用先停掉上一个播放，杜绝同 URL 并发双声。
  try {
    if (audio && typeof audio.pause === "function") audio.pause();
  } catch { /* ignore */ }

  tryNext();
}

/**
 * 播放成功时的发音按钮反馈（自动发音 / 快捷键触发场景，让用户知道
 * 当前播放的是哪个词的发音）。样式与 applyBtnFeedback 的按下状态一致：
 * 即时变暗 + 微缩（无过渡），保持 ~130ms 后平滑恢复。
 */
const flashTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

export function flashPronButton(btn: HTMLButtonElement | null | undefined): void {
  try {
    if (!btn || !btn.isConnected) return;
    const previous = flashTimers.get(btn);
    if (previous !== undefined) clearTimeout(previous);
    btn.style.transition = "color 0.2s, border-color 0.2s, box-shadow 0.2s";
    btn.style.filter = "brightness(0.75)";
    btn.style.transform = "scale(0.92)";
    btn.style.boxShadow = "0 0 8px rgba(128,128,128,0.4)";
    const timer = setTimeout(() => {
      flashTimers.delete(btn);
      try {
        if (!btn.isConnected) return;
        btn.style.transition =
          "color 0.2s, border-color 0.2s, box-shadow 0.2s, filter 0.15s, transform 0.15s";
        btn.style.filter = "brightness(1)";
        btn.style.transform = "scale(1)";
        btn.style.boxShadow = "none";
      } catch { /* ignore */ }
    }, 130);
    flashTimers.set(btn, timer);
  } catch {
    /* ignore */
  }
}

/** 当前活跃的发音数据（最后取词的弹窗）。 */
interface ActivePron {
  audioUrls: string[];
  win: Window;
  /** 当前弹窗的发音按钮（播放成功时对其做反馈动画；可为 null）。 */
  pronBtn?: HTMLButtonElement | null;
}
let activePron: ActivePron | null = null;

/** 设置/清空当前活跃发音数据（翻译完成时设置，弹窗清除时置 null）。 */
export function setActivePron(data: ActivePron | null): void {
  activePron = data;
}

/** 供调试。 */
export function getActivePron(): ActivePron | null {
  return activePron;
}

/** True when the event target is an editable field (never trigger shortcuts). */
function isEditableEventTarget(target: EventTarget | null): boolean {
  const element =
    target && (target as { nodeType?: number }).nodeType === 1
      ? (target as Element)
      : null;
  return !!element?.closest(
    'input, textarea, select, [contenteditable=""], [contenteditable="true"]',
  );
}

/**
 * Install a keydown (capture) listener on `win` that plays the current
 * hovered word's pronunciation when the configured shortcut is pressed.
 * @returns cleanup function.
 */
export function installPronunciationShortcut(win: Window): () => void {
  const handler = (ev: KeyboardEvent) => {
    try {
      const raw = getPref("pronunciationShortcut") as string;
      if (!raw) return; // empty = disabled
      const kb = parseKeybinding(raw);
      if (!kb || !matchesKeybinding(ev, kb)) return;
      // 同一快捷键同时配置给加词和发音时，加词优先。stopPropagation 不会阻止
      // 同一 Window 上的另一个 capture listener，必须在这里显式去重。
      const addKb = parseKeybinding((getPref("addWordShortcut") as string) || "");
      if (addKb && matchesKeybinding(ev, addKb)) return;
      if (isEditableEventTarget(ev.target)) return; // typing in inputs
      if (!activePron || !activePron.audioUrls?.length) return; // no current word
      ev.preventDefault();
      ev.stopPropagation();
      // 快捷键触发：暂停弹窗自动关闭倒计时（与点击发音按钮行为对齐），
      // 播放结束/失败恢复（resume 自带悬停暂停守卫，安全）
      const win = activePron.win;
      cancelPopupAutoClose(win);
      // 快捷键触发：播放成功时发音按钮做按下反馈（有按钮才传，避免误反馈）
      const pronBtn = activePron.pronBtn || null;
      playAudio(
        activePron.audioUrls,
        win,
        pronBtn,
        // 快捷键路径同样显示播放中均衡器动画（与点击/自动路径对齐）
        (playing) => {
          setPronPlaying(pronBtn, playing);
          if (!playing) resumePopupAutoClose(win);
        },
      );
    } catch {
      /* never break the event chain */
    }
  };
  win.addEventListener("keydown", handler, true);
  return () => win.removeEventListener("keydown", handler, true);
}

/* ------------------------- 播放中状态（均衡器动画） ------------------------- */

/** 均衡器动画样式（三竖条交替压缩，参考 loading-20，缩放至 28px 按钮内）。
 *  只注入一次/文档；颜色 currentColor 跟随按钮 --hte-raw 灰色。 */
export function ensureEqStyle(doc: Document): void {
  const STYLE_ID = "hte-pron-eq-style";
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
.hte-playing { width:18px; height:20px; display:inline-flex; align-items:center; justify-content:center; gap:3px; pointer-events:none; color:#cccccc; }
.hte-playing span { width:3px; border-radius:2px; background:currentColor; display:block; animation:hte-eq .5s ease-in-out infinite alternate; }
.hte-playing span:nth-child(1) { height:16px; animation-delay:0s; }
.hte-playing span:nth-child(2) { height:8px;  animation-delay:.17s; }
.hte-playing span:nth-child(3) { height:12px; animation-delay:.34s; }
@keyframes hte-eq { from { height:16px; } to { height:4px; } }`;
  (doc.head ?? doc.documentElement)?.appendChild(style);
}

/** 切换发音按钮的播放中图标（on=true 显示均衡器动画，false 恢复喇叭图标）。
 *  原始图标在 maybeAddPronunciationButton 创建时存于 __hteIcon。 */
export function setPronPlaying(
  btn: HTMLButtonElement | null | undefined,
  on: boolean,
): void {
  try {
    if (!btn || !btn.isConnected) return;
    const icon = (btn as any).__hteIcon as string | undefined;
    if (!icon) return;
    if (on) {
      const doc = btn.ownerDocument;
      if (doc) ensureEqStyle(doc);
      btn.innerHTML =
        `<span class="hte-playing"><span></span><span></span><span></span></span>`;
    } else {
      btn.innerHTML = icon;
    }
  } catch { /* ignore */ }
}
