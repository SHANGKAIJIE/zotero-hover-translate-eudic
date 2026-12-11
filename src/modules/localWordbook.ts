/**
 * Local CSV wordbook — stores words in a local CSV file.
 *
 * Columns: word, phon, exp, add_time, status, tries, src
 *   - status: 翻译状态（"failed" 失败待补全；空/其他 = 正常）
 *   - tries:   已重试次数（用于限制最多重试 3 次）
 *   - src:     原文跳转链接（zotero://open-pdf/...，v0.3.2 新增，生词本面板跳转用）
 *   - 兼容旧 4/6 列文件：旧行无 status/tries/src 列，按 exp 为空判定待补全。
 * Encoding: UTF-8 with BOM (Excel-compatible)
 *
 * When localSavePath pref is empty, defaults to Zotero profile directory.
 *
 * 重启后自动重试补全：翻译失败的行（exp 为空且 tries<3）会在 Zotero
 * 重启、Translate for Zotero 就绪后自动重新翻译并回填（retryFailedLocalWords）。
 */

import { getPref } from "../utils/prefs";
import { translateWordStandalone } from "./zoteroNote";

const DEFAULT_FILENAME = "hover-translate-eudic-wordbook.csv";
/** 当前表头（7 列，含 src）。 */
const CSV_HEADER = "word,phon,exp,add_time,status,tries,src";
/** 旧 4 列表头前缀（识别历史文件）。 */
const CSV_HEADER_LEGACY_PREFIX = "word,phon,exp,add_time";
/** 失败重试上限（与 Zotero 笔记一致）。 */
const MAX_TRIES = 3;

/* ------------------------------------------------------------------ */
/*  Path resolution                                                    */
/* ------------------------------------------------------------------ */

/**
 * Resolve the nsIFile for the local wordbook CSV.
 *
 * - If localSavePath is absolute and ends with a filename → use as-is.
 * - If localSavePath is a directory or ends with a separator → append DEFAULT_FILENAME.
 * - If localSavePath is empty → Zotero profile directory + DEFAULT_FILENAME.
 */
function getWordbookFile(): any {
  const savePath = ((getPref("localSavePath") as string) || "").trim();
  if (savePath) {
    const nsIFile = (Components as any).interfaces.nsIFile;
    const file = (Components as any).classes[
      "@mozilla.org/file/local;1"
    ].createInstance(nsIFile);
    try {
      file.initWithPath(savePath);
      if (
        file.isDirectory() ||
        savePath.endsWith("\\") ||
        savePath.endsWith("/")
      ) {
        file.append(DEFAULT_FILENAME);
      }
      return file;
    } catch {
      // Invalid path → fall through to default
    }
  }
  // Default: Zotero profile directory
  const dirSvc = (Components as any).classes[
    "@mozilla.org/file/directory_service;1"
  ].getService((Components as any).interfaces.nsIProperties);
  const profileDir = dirSvc.get(
    "ProfD",
    (Components as any).interfaces.nsIFile,
  );
  profileDir.append(DEFAULT_FILENAME);
  return profileDir;
}

/* ------------------------------------------------------------------ */
/*  Low-level CSV I/O                                                  */
/* ------------------------------------------------------------------ */

/**
 * Read the full content of a file as a UTF-8 string.
 * Returns empty string only if the file doesn't exist or is genuinely empty.
 * Read failures are surfaced to callers so an unreadable existing wordbook can
 * never be mistaken for a new file and overwritten by addWord.
 *
 * 统一剥离 UTF-8 BOM（\uFEFF），保证后续解析（header 识别、CSV 拆分）
 * 不受 BOM 干扰；写入侧再统一补回 BOM。
 */
async function readContent(file: any): Promise<string> {
  const stripBom = (s: string) => String(s || "").replace(/^\uFEFF/, "");
  if (!file.exists()) return "";
  try {
    // Zotero 7+ async API
    return mergeQuotedNewlines(
      stripBom(String((await Zotero.File.getContentsAsync(file)) || "")),
    );
  } catch {
    // Fallback: synchronous stream read
    let istream: any = null;
    try {
      istream = (Components as any).classes[
        "@mozilla.org/network/file-input-stream;1"
      ].createInstance((Components as any).interfaces.nsIFileInputStream);
      istream.init(file, 0x01, 0o444, 0);
      const content = (Zotero.File.getContents(istream) as string) || "";
      return mergeQuotedNewlines(stripBom(content));
    } catch (e: any) {
      throw new Error(
        `Unable to read local wordbook: ${e?.message || String(e)}`,
      );
    } finally {
      try {
        istream?.close();
      } catch {
        /* ignore close failure */
      }
    }
  }
}

/**
 * 把文本字段清洗为单行（2026-08-22 修复 exp 多行问题）。
 *
 * 翻译结果常含换行符（多词性释义分行），旧版 esc() 按引号包裹写成合法的
 * 多行 CSV 字段，但欧路词典批量导入把引号内换行当真实行断开，导致词条
 * 被拆散。统一策略：换行 → 空格（与正常单行词条 lead 的「释义间空格分隔」
 * 格式一致），并压缩连续空白。word/phon/exp/src 全部过此清洗。
 */
function flattenText(val: unknown): string {
  return String(val == null ? "" : val)
    .replace(/\r\n?|\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 合并 CSV 引号字段内的跨行内容为单行（读取侧兼容）。
 *
 * 存量文件中旧版写入的多行 exp（引号包裹、内部含 \n/\r）会让「按行 split」
 * 的解析逻辑错位。本函数按 CSV 状态机扫描：仅在双引号字段内部的换行替换为
 * 空格；行分隔符与引号转义("")不受影响。readContent 统一调用后：
 *  - getWords/updateWordByIndex/deleteWordByIndex 行定位恢复正确；
 *  - addWord 全量回写时存量多行行自动规整为单行（无需用户手动清理）。
 */
function mergeQuotedNewlines(content: string): string {
  if (!content) return content;
  let out = "";
  let inQ = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQ) {
      if (ch === '"') {
        // "" → 引号转义，原样保留两个字符
        if (i + 1 < content.length && content[i + 1] === '"') {
          out += '""';
          i++;
        } else {
          inQ = false;
          out += ch;
        }
      } else if (ch === "\r" || ch === "\n") {
        // 引号字段内的换行 → 空格（连续 \r\n 合并为一个空格）
        if (!(
          out.endsWith(" ") &&
          (content[i - 1] === "\r" || content[i - 1] === "\n")
        )) {
          out += " ";
        }
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inQ = true;
      out += ch;
    }
  }
  return out;
}

/**
 * Split CSV into logical records. Newlines inside quoted fields are data, not
 * record separators; CRLF outside quotes is consumed as one separator.
 */
function splitCsvRecords(content: string): string[] {
  const records: string[] = [];
  let current = "";
  let inQ = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === '"') {
      current += ch;
      if (inQ && content[i + 1] === '"') {
        current += content[++i];
      } else {
        inQ = !inQ;
      }
    } else if ((ch === "\n" || ch === "\r") && !inQ) {
      if (ch === "\r" && content[i + 1] === "\n") i++;
      records.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) records.push(current);
  return records;
}

/** Escape a single CSV field. */
function esc(val: unknown): string {
  const s = val == null ? "" : String(val);
  if (
    s.includes(",") ||
    s.includes('"') ||
    s.includes("\n") ||
    s.includes("\r")
  ) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/** Parse the first field (word) from a CSV line (handles quoting). */
function extractWordFromLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    return end > 1 ? trimmed.slice(1, end) : trimmed;
  }
  const comma = trimmed.indexOf(",");
  return comma > 0 ? trimmed.slice(0, comma).trim() : trimmed.trim();
}

/** 识别 CSV 表头行（兼容旧 4 列 "word,phon,exp,add_time" 与新 6 列）。 */
function isHeaderLine(line: string): boolean {
  const t = line.trim().replace(/^\uFEFF/, "");
  return t.startsWith(CSV_HEADER_LEGACY_PREFIX);
}

/** 简单 CSV 行拆分（处理引号包裹），返回列数组。 */
function splitCsvLine(line: string): string[] {
  const cols: string[] = [];
  let cur = "";
  let inQ = false;
  const s = line.trim();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') {
        if (i + 1 < s.length && s[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQ = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ",") {
      cols.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

/* ------------------------------------------------------------------ */
/*  Shared row patching                                                */
/* ------------------------------------------------------------------ */

interface WordPatch {
  phon?: string;
  exp?: string;
  status?: string;
  tries?: number;
  src?: string;
}

/** Apply patches in memory; the caller decides when to persist once. */
function applyWordPatches(
  content: string,
  patches: Map<string, WordPatch>,
  shouldPatch?: (columns: string[]) => boolean,
): { content: string; matched: Set<string>; changed: boolean } {
  const lines = splitCsvRecords(content);
  const matched = new Set<string>();
  let changed = false;
  const newLines = lines.map((line, idx) => {
    if (idx === 0 && isHeaderLine(line)) return line;
    const cols = splitCsvLine(line);
    const key = String(cols[0] || "")
      .trim()
      .toLowerCase();
    const patch = patches.get(key);
    if (!key || !patch || (shouldPatch && !shouldPatch(cols))) return line;
    matched.add(key);
    const curStatus = String(cols[4] || "").trim();
    const curTries = Number.parseInt(String(cols[5] || "0"), 10) || 0;
    const status = patch.status !== undefined ? patch.status : curStatus;
    const tries = patch.tries !== undefined ? patch.tries : curTries;
    const newCols = [
      esc(cols[0] || ""),
      esc(
        patch.phon !== undefined ? flattenText(patch.phon) : cols[1] || "",
      ),
      esc(patch.exp !== undefined ? flattenText(patch.exp) : cols[2] || ""),
      esc(cols[3] || ""),
      esc(status),
      tries ? String(tries) : "",
      esc(
        patch.src !== undefined
          ? flattenText(patch.src)
          : cols[6] !== undefined
            ? String(cols[6] || "").trim()
            : "",
      ),
    ];
    const next = newCols.join(",");
    if (next !== line) changed = true;
    return next;
  });
  return { content: newLines.join("\n"), matched, changed };
}

/* ------------------------------------------------------------------ */
/*  Serialized mutations + content cache                              */
/* ------------------------------------------------------------------ */

interface WordbookSnapshot {
  content: string; // 不带 BOM，与 readContent 一致
  words: Set<string>;
  signature: string;
}
const snapshotCache = new Map<string, WordbookSnapshot>();
let mutationQueue: Promise<void> = Promise.resolve();

function enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationQueue.then(operation, operation);
  mutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function fileKey(file: any): string {
  return String(file?.path || file?.nativePath || "default");
}

function fileSignature(file: any): string | null {
  try {
    if (!file.exists()) return "missing";
    const mtime = Number(file.lastModifiedTime);
    const size = Number(file.fileSize);
    if (!Number.isFinite(mtime) || !Number.isFinite(size)) return null;
    return `${mtime}:${size}`;
  } catch {
    return null;
  }
}

function wordsFromContent(content: string): Set<string> {
  const words = new Set<string>();
  let headerSeen = false;
  for (const line of splitCsvRecords(content)) {
    if (!headerSeen && isHeaderLine(line)) {
      headerSeen = true;
      continue;
    }
    const word = extractWordFromLine(line).toLowerCase();
    if (word) words.add(word);
  }
  return words;
}

async function readSnapshot(file: any): Promise<WordbookSnapshot> {
  const key = fileKey(file);
  const signature = fileSignature(file);
  const cached = snapshotCache.get(key);
  if (cached && signature && cached.signature === signature) return cached;
  const content = await readContent(file);
  const snapshot: WordbookSnapshot = {
    content,
    words: wordsFromContent(content),
    signature: fileSignature(file) || "",
  };
  if (snapshot.signature) snapshotCache.set(key, snapshot);
  return snapshot;
}

function cacheSnapshot(file: any, content: string, words: Set<string>): void {
  const signature = fileSignature(file);
  if (!signature) return;
  snapshotCache.set(fileKey(file), { content, words, signature });
}

/* ------------------------------------------------------------------ */
/*  Public API                                                         */
/* ------------------------------------------------------------------ */

/**
 * Append a word to the local CSV wordbook.
 * Deduplicates by case-insensitive word match.
 *
 * @param params.status 翻译失败时传 "failed"（空串/缺省 = 正常），重启后自动重试补全
 * @param params.tries   失败次数（首次失败传 1；重试成功后会重置）
 * @returns true if the word was saved or already exists; false on error.
 */
export async function addWord(params: {
  word: string;
  phon?: string;
  exp?: string;
  status?: string;
  tries?: number;
  src?: string;
}): Promise<boolean> {
  return enqueueMutation(async () => {
    try {
      const file = getWordbookFile();
      const normalizedWord = flattenText(params.word);
      if (!normalizedWord) return false;
      const wordKey = normalizedWord.toLowerCase();
      const snapshot = await readSnapshot(file);
      let content = snapshot.content;
      // 复制集合，缓存不会因后续失败写入而被污染。
      const existing = new Set(snapshot.words);

      if (existing.has(wordKey)) {
        const recoveredExp = flattenText(params.exp);
        if (!recoveredExp) return true; // already present, not an error
        // 离线时可能已保存一行空释义。联网后再次添加同一词，应升级这条
        // 失败记录，而不是直接返回成功却永久保留空释义。
        const patch = new Map<string, WordPatch>([
          [
            wordKey,
            {
              phon: params.phon !== undefined ? params.phon : undefined,
              exp: recoveredExp,
              status: params.status === "failed" ? "failed" : "",
              tries: params.status === "failed" ? Math.max(1, Number(params.tries) || 1) : 0,
              src: params.src !== undefined ? params.src : undefined,
            },
          ],
        ]);
        const patched = applyWordPatches(
          content,
          patch,
          (cols) =>
            !String(cols[2] || "").trim() ||
            String(cols[4] || "").trim() === "failed",
        );
        if (!patched.changed) return true;
        const recoveredContent = "\uFEFF" + patched.content;
        await Zotero.File.putContentsAsync(file, recoveredContent, "UTF-8");
        cacheSnapshot(file, patched.content, existing);
        return true;
      }

      const add_time = new Date().toISOString().replace("T", " ").slice(0, 19);
      const status = params.status === "failed" ? "failed" : "";
      const tries =
        params.status === "failed" ? Math.max(1, Number(params.tries) || 1) : 0;
      const row = [
        esc(normalizedWord),
        esc(flattenText(params.phon)),
        esc(flattenText(params.exp)),
        esc(add_time),
        esc(status),
        tries ? String(tries) : "",
        esc(flattenText(params.src)),
      ];
      const line = row.join(",");

      // 写入时始终以 UTF-8 BOM 开头：
      //  - 新文件：BOM + header；
      //  - 存量文件（readContent 已剥离 BOM）：补回 BOM。
      // 无 BOM 的 UTF-8 CSV 会被 Excel/WPS 按系统 ANSI(GBK) 解码导致中文乱码，
      // 因此即使是历史遗留的无 BOM 文件，下次写入也会自动修复。
      // 存量文件若还是旧 4 列表头，统一升级为新表头（数据行不变）。
      if (!content) {
        content = "\uFEFF" + CSV_HEADER + "\n";
      } else {
        const firstLine = (splitCsvRecords(content)[0] || "")
          .replace(/^\uFEFF/, "")
          .trim();
        if (firstLine && isHeaderLine(firstLine) && firstLine !== CSV_HEADER) {
          content =
            "\uFEFF" +
            CSV_HEADER +
            "\n" +
            splitCsvRecords(content).slice(1).join("\n");
        } else if (firstLine && !isHeaderLine(firstLine)) {
          content = "\uFEFF" + CSV_HEADER + "\n" + content;
        } else {
          content = "\uFEFF" + content;
        }
      }
      // Ensure trailing newline before appending
      if (!content.endsWith("\n")) content += "\n";
      content += line + "\n";

      await Zotero.File.putContentsAsync(file, content, "UTF-8");
      existing.add(wordKey);
      cacheSnapshot(file, content.replace(/^\uFEFF/, ""), existing);
      Zotero.debug(
        `[hover-translate-eudic/local] saved word: "${normalizedWord}" (status=${status || "ok"})`,
      );
      // 翻译失败（如离线）时弹窗提醒，联网重启后 Zotero 会自动重试补全
      if (status === "failed") {
        localNotify(`已添加，联网重启后自动重试补全：${normalizedWord}`);
      }
      return true;
    } catch (e: any) {
      Zotero.debug(
        `[hover-translate-eudic/local] addWord error: ${e?.message || e}`,
      );
      return false;
    }
  });
}

/**
 * Read all entries from the local CSV wordbook.
 * Returns an empty array if the file doesn't exist.
 * 兼容旧 4 列（无 status/tries）与新 6/7 列文件。
 */
export async function getWords(): Promise<
  {
    word: string;
    phon: string;
    exp: string;
    add_time: string;
    status: string;
    tries: number;
    src: string;
  }[]
> {
  // 与写事务对齐，避免在 putContentsAsync 进行中读到半份内容或旧快照。
  await mutationQueue;
  const file = getWordbookFile();
  const content = (await readSnapshot(file)).content;
  if (!content) return [];

  const lines = splitCsvRecords(content);
  const results: any[] = [];
  let headerSeen = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!headerSeen && isHeaderLine(trimmed)) {
      headerSeen = true;
      continue;
    }
    // 无表头的历史文件也把首行当数据读取，不能整表跳过。
    const cols = splitCsvLine(trimmed);
    const status = String(cols[4] || "").trim();
    const tries = Number.parseInt(String(cols[5] || "0"), 10) || 0;
    results.push({
      word: cols[0] || "",
      phon: cols[1] || "",
      exp: cols[2] || "",
      add_time: cols[3] || "",
      status,
      tries,
      src: String(cols[6] || "").trim(),
    });
  }
  return results;
}

/* ------------------------------------------------------------------ */
/*  重启后自动重试补全（翻译失败的行）                                  */
/* ------------------------------------------------------------------ */

/** 轻量 ProgressWindow 通知（本地生词表用，不依赖 zoteroNote）。 */
function localNotify(message: string): void {
  try {
    const pw = new (Zotero as any).ProgressWindow({ closeOnClick: true });
    pw.show();
    const line = new pw.ItemProgress("note", message);
    if (typeof line.setItemTypeAndIcon === "function") {
      line.setItemTypeAndIcon("note", "note");
    }
    (pw as any).progress = line;
    line.setProgress(100);
    pw.startCloseTimer(4000);
  } catch {
    /* 通知失败不影响主流程 */
  }
}

/**
 * 按数据行索引更新 CSV 词条（生词本面板编辑用）。
 * index 为 getWords() 返回数组的下标（0-based，不含表头行）。
 * 仅当 patch 字段与现值不同时才重写文件。
 */
export async function updateWordByIndex(
  index: number,
  patch: { word?: string; phon?: string; exp?: string; src?: string },
): Promise<boolean> {
  return enqueueMutation(async () => {
    try {
      const file = getWordbookFile();
      snapshotCache.delete(fileKey(file));
      const content = await readContent(file);
      if (!content) return false;

      const lines = splitCsvRecords(content);
      const dataLines: { raw: string; idx: number }[] = [];
      let headerSeen = false;
      lines.forEach((line, li) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (!headerSeen && isHeaderLine(trimmed)) {
          headerSeen = true;
          return;
        }
        dataLines.push({ raw: line, idx: li });
      });

      if (index < 0 || index >= dataLines.length) return false;
      const target = dataLines[index];
      const cols = splitCsvLine(target.raw);
      const nextWord = flattenText(
        patch.word !== undefined ? patch.word : cols[0] || "",
      );
      const nextPhon = flattenText(
        patch.phon !== undefined ? patch.phon : cols[1] || "",
      );
      const nextExp = flattenText(
        patch.exp !== undefined ? patch.exp : cols[2] || "",
      );
      const nextSrc = flattenText(
        patch.src !== undefined
          ? patch.src
          : cols[6] !== undefined
            ? String(cols[6] || "").trim()
            : "",
      );
      if (!nextWord) return false;
      if (
        dataLines.some((row, i) => {
          if (i === index) return false;
          const other = splitCsvLine(row.raw)[0] || "";
          return other.trim().toLowerCase() === nextWord.toLowerCase();
        })
      ) {
        return false;
      }
      const recovered = patch.exp !== undefined && !!nextExp.trim();
      const nextStatus = recovered
        ? ""
        : cols[4] !== undefined
          ? String(cols[4] || "").trim()
          : "";
      const currentTries =
        Number.parseInt(String(cols[5] || "0"), 10) || 0;
      const nextTries = recovered ? 0 : currentTries;
      if (
        nextWord === String(cols[0] || "") &&
        nextPhon === String(cols[1] || "") &&
        nextExp === String(cols[2] || "") &&
        nextSrc === String(cols[6] || "").trim() &&
        nextStatus === String(cols[4] || "").trim() &&
        nextTries === currentTries
      ) {
        return true;
      }
      const newCols = [
        esc(nextWord),
        esc(nextPhon),
        esc(nextExp),
        cols[3] || "", // add_time 保持
        esc(nextStatus),
        nextTries ? String(nextTries) : "",
        esc(nextSrc),
      ];
      lines[target.idx] = newCols.join(",");

      const out = "\uFEFF" + lines.join("\n");
      await Zotero.File.putContentsAsync(file, out, "UTF-8");
      return true;
    } catch (e: any) {
      Zotero.debug(
        `[hover-translate-eudic/local] updateWordByIndex error: ${e?.message || e}`,
      );
      return false;
    }
  });
}

/**
 * 按数据行索引删除 CSV 词条（生词本面板删除用）。
 * index 为 getWords() 返回数组的下标（0-based，不含表头行）。
 */
export async function deleteWordByIndex(index: number): Promise<boolean> {
  return enqueueMutation(async () => {
    try {
      const file = getWordbookFile();
      snapshotCache.delete(fileKey(file));
      const content = await readContent(file);
      if (!content) return false;

      const lines = splitCsvRecords(content);
      let headerSeen = false;
      let dataCount = 0;
      let targetLineIdx = -1;
      lines.forEach((line, li) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (!headerSeen && isHeaderLine(trimmed)) {
          headerSeen = true;
          return;
        }
        if (dataCount === index) targetLineIdx = li;
        dataCount++;
      });

      if (targetLineIdx < 0) return false;
      lines.splice(targetLineIdx, 1);

      const out = "\uFEFF" + lines.join("\n");
      await Zotero.File.putContentsAsync(file, out, "UTF-8");
      return true;
    } catch (e: any) {
      Zotero.debug(
        `[hover-translate-eudic/local] deleteWordByIndex error: ${e?.message || e}`,
      );
      return false;
    }
  });
}

/**
 * 批量删除本地 CSV 词条：一次读取、一次写入，避免 N 次删除产生 O(N²) 磁盘 I/O。
 * indexes 来自同一份 getWords() 快照；函数会去重并按记录位置倒序删除。
 */
export async function deleteWordsByIndexes(indexes: number[]): Promise<boolean> {
  return enqueueMutation(async () => {
    try {
      const file = getWordbookFile();
      snapshotCache.delete(fileKey(file));
      const content = await readContent(file);
      if (!content) return false;
      const lines = splitCsvRecords(content);
      const recordToDataIndex: number[] = [];
      let headerSeen = false;
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        if (!headerSeen && isHeaderLine(trimmed)) {
          headerSeen = true;
          continue;
        }
        recordToDataIndex.push(i);
      }
      const unique = [...new Set(indexes)].sort((a, b) => b - a);
      if (!unique.length || unique.some((i) => !Number.isInteger(i) || i < 0 || i >= recordToDataIndex.length)) {
        return false;
      }
      for (const dataIndex of unique) lines.splice(recordToDataIndex[dataIndex], 1);
      await Zotero.File.putContentsAsync(file, "\uFEFF" + lines.join("\n"), "UTF-8");
      return true;
    } catch (e: any) {
      Zotero.debug(`[hover-translate-eudic/local] deleteWordsByIndexes error: ${e?.message || e}`);
      return false;
    }
  });
}

/**
 * 重启后自动重试补全本地生词表中翻译失败的行。
 *
 * 判定：exp 为空（无释义）且 tries < 3 → 待补全（兼容旧 4 列无状态文件）。
 * 成功：回填 phon/exp，清空 status/tries；失败：tries + 1。
 * 幂等：补全成功后 exp 非空，下次重启不再处理。
 */
export async function retryFailedLocalWords(): Promise<number> {
  const dbg = (m: string) => {
    try {
      Zotero.debug(`[hover-translate-eudic/local] retryFailedLocalWords: ${m}`);
    } catch {
      /* ignore */
    }
  };
  try {
    const entries = await getWords();
    const pending = entries.filter(
      (e: any) => !(e.exp || "").trim() && Number(e.tries || 0) < MAX_TRIES,
    );
    if (pending.length === 0) {
      dbg("no pending word (empty exp & tries<3), done");
      return 0;
    }
    dbg(
      `found ${pending.length} pending: ${pending.map((p: any) => p.word).join(",")}`,
    );
    localNotify(`正在重试 ${pending.length} 个待处理生词`);

    const patches = new Map<string, WordPatch>();
    const successful = new Set<string>();
    const resultCache = new Map<
      string,
      { ok: boolean; result: string; phon: string }
    >();
    for (const entry of pending) {
      try {
        const word = String(entry.word || "").trim();
        if (!word) continue;
        const key = word.toLowerCase();
        let r = resultCache.get(key);
        if (!r) {
          const res = await translateWordStandalone(word);
          r = {
            ok: res.ok && !!res.result,
            result: res.result || "",
            phon: res.phon || "",
          };
          resultCache.set(key, r);
          dbg(`translate "${word}" → ok=${r.ok} resultLen=${r.result.length}`);
        }
        if (r.ok) {
          patches.set(key, {
            phon: r.phon,
            exp: r.result,
            status: "",
            tries: 0,
          });
          successful.add(key);
        } else if (!successful.has(key)) {
          const tries = Math.max(
            patches.get(key)?.tries || 0,
            Number(entry.tries || 0) + 1,
          );
          patches.set(key, { tries });
          dbg(`word="${word}" FAILED tries→${tries}`);
        }
      } catch (e: any) {
        dbg(`word="${entry.word}" error: ${e?.message || e}`);
      }
    }
    if (!patches.size) return 0;

    // 网络翻译全部完成后再读取最新文件并合并：N 个词只写一次，且不会用
    // 开始重试前的旧快照覆盖用户期间做出的编辑。
    const done = await enqueueMutation(async () => {
      try {
        const file = getWordbookFile();
        snapshotCache.delete(fileKey(file));
        const content = await readContent(file);
        if (!content) return 0;
        const patched = applyWordPatches(content, patches);
        if (patched.changed) {
          await Zotero.File.putContentsAsync(
            file,
            "\uFEFF" + patched.content,
            "UTF-8",
          );
        }
        cacheSnapshot(
          file,
          patched.content,
          wordsFromContent(patched.content),
        );
        return [...successful].filter((key) => patched.matched.has(key)).length;
      } catch (e: any) {
        dbg(`batch update error: ${e?.message || e}`);
        return 0;
      }
    });
    dbg(`done, completed=${done}/${pending.length}`);
    return done;
  } catch (e: any) {
    Zotero.debug(
      `[hover-translate-eudic/local] retryFailedLocalWords error: ${e?.message || e}`,
    );
    return 0;
  }
}
