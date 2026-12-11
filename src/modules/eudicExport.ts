/**
 * Eudic (欧路词典) wordbook export module.
 *
 * Fetches all words from a selected wordbook via the Eudic OpenAPI and
 * saves them in the user's chosen format. All output is UTF-8 encoded.
 *
 * Supported formats:
 *   - csv:  comma-separated, quoted fields (Excel/WPS compatible)
 *   - tsv:  tab-separated (Anki-compatible)
 *   - txt:  human-readable plain text
 *   - json: full structured data
 */

import type { EudicClient, EudicWordEntry } from "./eudic";

const EXPORT_FILENAME = "eudic-wordbook";

/* ------------------------------------------------------------------ */
/*  Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Strip HTML tags from a string (for plain-text export formats). */
function stripHtml(val: unknown): string {
  if (val == null) return "";
  return String(val)
    .replace(/<[^>]+>/g, "") // remove tags
    .replace(/&nbsp;/g, " ") // decode common entities
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/**
 * Write without proactively deleting the previous export. If an existing file
 * is locked, keep it untouched and retry with a timestamped sibling filename.
 */
async function writeExportContent(file: any, content: string): Promise<void> {
  try {
    await Zotero.File.putContentsAsync(file, content, "UTF-8");
    return;
  } catch (error) {
    if (!file.exists()) throw error;
    const leaf = file.leafName;
    const dot = leaf.lastIndexOf(".");
    const base = dot > 0 ? leaf.slice(0, dot) : leaf;
    const ext = dot > 0 ? leaf.slice(dot) : "";
    file.leafName = `${base}-${Date.now()}${ext}`;
    await Zotero.File.putContentsAsync(file, content, "UTF-8");
  }
}

/**
 * Clean a word entry for plain-text export: strip HTML from text fields.
 * The original entry is not mutated.
 */
function cleanEntry(w: EudicWordEntry): {
  word: string;
  phon: string;
  exp: string;
  abbr: string;
  context: string;
  add_time: string;
  star: number | undefined;
} {
  return {
    word: stripHtml(w.word),
    phon: stripHtml(w.phon),
    exp: stripHtml(w.exp),
    abbr: stripHtml(w.abbr),
    context: stripHtml(w.context_line),
    add_time: (w.add_time || "").trim(),
    star: w.star,
  };
}

/* ------------------------------------------------------------------ */
/*  Format conversion                                                  */
/* ------------------------------------------------------------------ */

/** Escape a CSV/TSV field: wrap in quotes if it contains delimiter, quote, or newline. */
function esc(val: unknown, delim: string): string {
  const s = val == null ? "" : String(val);
  if (
    s.includes(delim) ||
    s.includes('"') ||
    s.includes("\n") ||
    s.includes("\r")
  ) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function toCsv(words: EudicWordEntry[], compact?: boolean): string {
  const header = compact
    ? ["word", "phon", "exp", "add_time"]
    : ["word", "phon", "exp", "context_line", "add_time", "star"];
  const rows = [header.join(",")];
  for (const w of words) {
    const c = cleanEntry(w);
    const cols = compact
      ? [
          esc(c.word, ","),
          esc(c.phon, ","),
          esc(c.exp, ","),
          esc(c.add_time, ","),
        ]
      : [
          esc(c.word, ","),
          esc(c.phon, ","),
          esc(c.exp, ","),
          esc(c.context, ","),
          esc(c.add_time, ","),
          esc(c.star ?? "", ","),
        ];
    rows.push(cols.join(","));
  }
  return rows.join("\n");
}

function toTsv(words: EudicWordEntry[], compact?: boolean): string {
  const header = compact
    ? ["word", "phon", "exp", "add_time"]
    : ["word", "phon", "exp", "context_line", "add_time", "star"];
  const rows = [header.join("\t")];
  for (const w of words) {
    const c = cleanEntry(w);
    const cols = compact
      ? [
          esc(c.word, "\t"),
          esc(c.phon, "\t"),
          esc(c.exp, "\t"),
          esc(c.add_time, "\t"),
        ]
      : [
          esc(c.word, "\t"),
          esc(c.phon, "\t"),
          esc(c.exp, "\t"),
          esc(c.context, "\t"),
          esc(c.add_time, "\t"),
          esc(c.star ?? "", "\t"),
        ];
    rows.push(cols.join("\t"));
  }
  return rows.join("\n");
}

function toTxt(words: EudicWordEntry[], compact?: boolean): string {
  const lines: string[] = [];
  for (const w of words) {
    const c = cleanEntry(w);
    const parts = [c.word];
    if (c.phon) parts.push(`[${c.phon}]`);
    if (c.exp) parts.push(c.exp);
    if (!compact && c.context) parts.push(`— ${c.context}`);
    lines.push(parts.join("  "));
  }
  return lines.join("\n\n");
}

function toJson(words: EudicWordEntry[]): string {
  return JSON.stringify(
    {
      export_time: new Date().toISOString(),
      total: words.length,
      words,
    },
    null,
    2,
  );
}

/* ------------------------------------------------------------------ */
/*  术语库专用转换器：缩写(abbr)与释义(exp)分列/分字段导出              */
/* ------------------------------------------------------------------ */

/** 术语库 CSV：word, abbr, exp 分列（不再把缩写拼进释义）。 */
function toTermCsv(words: EudicWordEntry[]): string {
  const header = ["word", "abbr", "exp"];
  const rows = [header.join(",")];
  for (const w of words) {
    const c = cleanEntry(w);
    const cols = [esc(c.word, ","), esc(c.abbr, ","), esc(c.exp, ",")];
    rows.push(cols.join(","));
  }
  return rows.join("\n");
}

/** 术语库 TSV：word, abbr, exp 分列。 */
function toTermTsv(words: EudicWordEntry[]): string {
  const header = ["word", "abbr", "exp"];
  const rows = [header.join("\t")];
  for (const w of words) {
    const c = cleanEntry(w);
    const cols = [esc(c.word, "\t"), esc(c.abbr, "\t"), esc(c.exp, "\t")];
    rows.push(cols.join("\t"));
  }
  return rows.join("\n");
}

/** 术语库 TXT：word (abbr) exp，缩写与释义分开展示。 */
function toTermTxt(words: EudicWordEntry[]): string {
  const lines: string[] = [];
  for (const w of words) {
    const c = cleanEntry(w);
    const parts = [c.word];
    if (c.abbr) parts.push(`(${c.abbr})`);
    if (c.exp) parts.push(c.exp);
    lines.push(parts.join("  "));
  }
  return lines.join("\n\n");
}

/** 术语库 JSON：word/abbr/exp 独立字段。 */
function toTermJson(words: EudicWordEntry[]): string {
  return JSON.stringify(
    {
      export_time: new Date().toISOString(),
      total: words.length,
      words,
    },
    null,
    2,
  );
}

/* ------------------------------------------------------------------ */
/*  File saving                                                        */
/* ------------------------------------------------------------------ */

type ExportFormat = "csv" | "tsv" | "txt" | "json";

const FORMAT_META: Record<
  ExportFormat,
  { ext: string; label: string; mime: string }
> = {
  csv: { ext: "csv", label: "CSV (Comma Separated)", mime: "text/csv" },
  tsv: {
    ext: "tsv",
    label: "TSV (Tab Separated)",
    mime: "text/tab-separated-values",
  },
  txt: { ext: "txt", label: "Plain Text", mime: "text/plain" },
  json: { ext: "json", label: "JSON", mime: "application/json" },
};

const CONVERTERS: Record<
  ExportFormat,
  (w: EudicWordEntry[], compact?: boolean) => string
> = {
  csv: toCsv,
  tsv: toTsv,
  txt: toTxt,
  json: toJson,
};

/** 术语库专用转换器：abbr 与 exp 分列/分字段（不拼进同一格）。 */
const TERM_CONVERTERS: Record<
  ExportFormat,
  (w: EudicWordEntry[], compact?: boolean) => string
> = {
  csv: toTermCsv,
  tsv: toTermTsv,
  txt: toTermTxt,
  json: toTermJson,
};

/** Words-only converter: only the word field, no empty phon/exp/etc. */
function wordsOnlyConverter(
  format: ExportFormat,
  words: EudicWordEntry[],
  note?: string,
): string {
  const simpleWords = words.map((w) => ({ word: w.word }));
  switch (format) {
    case "csv":
      return toCsvSimple(simpleWords);
    case "tsv":
      return toTsvSimple(simpleWords);
    case "json":
      return toJsonSimple(simpleWords, note);
    default: // txt
      return words.map((w) => w.word).join("\n");
  }
}

function toCsvSimple(rows: { word: string }[]): string {
  const csvRows = rows.map((r) => `"${(r.word || "").replace(/"/g, '""')}"`);
  return `"word"\n${csvRows.join("\n")}`;
}

function toTsvSimple(rows: { word: string }[]): string {
  return `word\n${rows.map((r) => esc(r.word || "", "\t")).join("\n")}`;
}

function toJsonSimple(rows: { word: string }[], note?: string): string {
  return JSON.stringify(
    {
      export_time: new Date().toISOString(),
      total: rows.length,
      note: note || "墨墨背单词 — 仅支持导出单词列表",
      words: rows,
    },
    null,
    2,
  );
}

/**
 * Fetch all words from a wordbook and save to file.
 *
 * @param client     Authenticated EudicClient
 * @param categoryId Target wordbook id
 * @param format     Export format
 * @param opts       Optional settings
 * @returns A status message.
 */
export async function exportWordbook(
  client: EudicClient,
  categoryId: string,
  format: ExportFormat,
  opts?: {
    /** If provided, save directly to this nsIFile (user chose via save dialog). */
    outFile?: any;
    /** If true, try to reveal the saved file in the platform file manager. */
    autoReveal?: boolean;
    /** Override the base filename (without extension). Default: "eudic-wordbook". */
    baseName?: string;
  },
): Promise<string> {
  const meta = FORMAT_META[format];
  const converter = CONVERTERS[format];

  // 1. Fetch all words from API.
  let words: EudicWordEntry[];
  try {
    words = await client.getWords(categoryId);
  } catch (e: any) {
    Zotero.debug(
      `[hover-translate-eudic/export] getWords error: ${e?.message}`,
    );
    throw new Error(`获取生词本失败：${e?.message || "网络错误"}`);
  }

  if (words.length === 0) {
    throw new Error("该生词本中没有任何单词");
  }

  // 2. Convert to chosen format.
  const content = converter(words);

  // 3. Determine target file.
  let outFile: any;
  if (opts?.outFile) {
    // User chose a file via save dialog
    outFile = opts.outFile;
  } else {
    // Fallback: Zotero profile temp directory
    const dirSvc = (Components as any).classes[
      "@mozilla.org/file/directory_service;1"
    ].getService((Components as any).interfaces.nsIProperties);
    const profileDir = dirSvc.get(
      "ProfD",
      (Components as any).interfaces.nsIFile,
    );
    const exportDir = profileDir.clone();
    exportDir.append("zotero-export");
    if (!exportDir.exists()) {
      exportDir.create(
        (Components as any).interfaces.nsIFile.DIRECTORY_TYPE,
        0o755,
      );
    }
    outFile = exportDir.clone();
    outFile.append(`${opts?.baseName || EXPORT_FILENAME}.${meta.ext}`);
  }

  // Write directly; only a failed write to an existing file triggers a new name.
  await writeExportContent(outFile, "\uFEFF" + content);

  // 6. Auto-reveal in file manager (if opted in).
  if (opts?.autoReveal) {
    try {
      outFile.reveal();
    } catch {
      // Fallback: open the containing folder
      try {
        const parentDir = outFile.parent;
        if (parentDir) (parentDir as any).launch();
      } catch {
        /* ignore */
      }
    }
  }

  const count = words.length;
  Zotero.debug(
    `[hover-translate-eudic/export] Saved ${count} words to ${outFile.path} (${format})`,
  );
  return `已导出词本，共 ${count} 个单词\n\n文件保存至：${outFile.path}`;
}

/**
 * Export raw word entries (without needing an EudicClient).
 * Used for Maimemo and other non-Eudic sources.
 */
export async function exportWordEntries(
  words: EudicWordEntry[],
  format: ExportFormat,
  opts?: {
    outFile?: any;
    autoReveal?: boolean;
    /** If true, only export the word column (no empty phon/exp/etc.). */
    wordsOnly?: boolean;
    /** Custom note for JSON export (describes the source platform). */
    note?: string;
    /** Override the base filename (without extension). Default: "eudic-wordbook". */
    baseName?: string;
    /** If true, omit context_line and star columns. */
    compact?: boolean;
    /** If true, export as terminology (abbr and exp as separate fields/columns). */
    terminology?: boolean;
  },
): Promise<string> {
  const meta = FORMAT_META[format];
  let content: string;

  if (opts?.wordsOnly) {
    // Words-only mode: strip empty fields, output only the word column.
    content = wordsOnlyConverter(format, words, opts?.note);
  } else {
    // 术语库导出走专用转换器：abbr/exp 分列；生词本保持原有格式。
    const converter = opts?.terminology
      ? TERM_CONVERTERS[format]
      : CONVERTERS[format];
    content = converter(words, opts?.compact);
  }

  let outFile: any;
  if (opts?.outFile) {
    outFile = opts.outFile;
  } else {
    const dirSvc = (Components as any).classes[
      "@mozilla.org/file/directory_service;1"
    ].getService((Components as any).interfaces.nsIProperties);
    const profileDir = dirSvc.get(
      "ProfD",
      (Components as any).interfaces.nsIFile,
    );
    const exportDir = profileDir.clone();
    exportDir.append("zotero-export");
    if (!exportDir.exists()) {
      exportDir.create(
        (Components as any).interfaces.nsIFile.DIRECTORY_TYPE,
        0o755,
      );
    }
    outFile = exportDir.clone();
    outFile.append(`${opts?.baseName || EXPORT_FILENAME}.${meta.ext}`);
  }

  await writeExportContent(outFile, "\uFEFF" + content);

  if (opts?.autoReveal) {
    try {
      outFile.reveal();
    } catch {
      try {
        const parentDir = outFile.parent;
        if (parentDir) (parentDir as any).launch();
      } catch {
        /* ignore */
      }
    }
  }

  const count = words.length;
  Zotero.debug(
    `[hover-translate-eudic/export] Saved ${count} words to ${outFile.path} (${format})`,
  );
  return `已导出词本，共 ${count} 个单词\n\n文件保存至：${outFile.path}`;
}
