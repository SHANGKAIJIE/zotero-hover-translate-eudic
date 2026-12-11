/**
 * Maimemo (墨墨背单词) OpenAPI client.
 *
 * Docs: https://open.maimemo.com/
 * Base URL: https://open.maimemo.com
 * Auth: HTTP header `Authorization: Bearer <token>`
 * Rate limits: 20/10s, 40/60s, 2000/5h
 *
 * Reference: https://github.com/bulletproof-system/zotero-maimemo-sync
 */

import { getPref } from "../utils/prefs";
import type { EudicWordEntry } from "./eudic";
import { createRateLimiter } from "./rateLimit";

const MAIMEMO_BASE = "https://open.maimemo.com";

/** Avoid repeated token-expiry alerts within a short window. */
let _tokenExpiredAlerted = false;

/** Rate limit windows (from Maimemo docs). */
const RATE_LIMITS: { windowMs: number; max: number }[] = [
  { windowMs: 10_000, max: 20 },
  { windowMs: 60_000, max: 40 },
  { windowMs: 5 * 3600_000, max: 2000 },
];

export interface MaimemoNotepad {
  id: string;
  name: string;
  language: string;
  /** Original notepad title from Maimemo. */
  title?: string;
  brief?: string;
  tags?: string[];
  content?: string;
}

interface MaimemoResponse<T = any> {
  data?: T;
  errors?: { code: string; msg: string; info: string }[];
  success: boolean;
}

/** Shared rate-limit tracker across all MaimemoClient instances. */
const waitForRateLimit = createRateLimiter(RATE_LIMITS);

/** Content cache to avoid extra GET before each addWord. */
const _notepadCache = new Map<
  string,
  {
    content: string;
    status: string;
    title: string;
    brief: string;
    tags: string[];
  }
>();

const _notepadMutationQueues = new Map<string, Promise<void>>();
function enqueueNotepadMutation<T>(
  notepadId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = _notepadMutationQueues.get(notepadId) || Promise.resolve();
  const result = previous.then(operation, operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  _notepadMutationQueues.set(notepadId, tail);
  void tail.finally(() => {
    if (_notepadMutationQueues.get(notepadId) === tail)
      _notepadMutationQueues.delete(notepadId);
  });
  return result;
}

export class MaimemoClient {
  private token: string;

  constructor(token: string) {
    this.token = (token || "").trim();
  }

  setToken(token: string) {
    this.token = (token || "").trim();
  }

  /** Wait if any rate limit window would be exceeded. */
  private async _rateLimitWait(): Promise<void> {
    return waitForRateLimit();
  }

  private getHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
    };
  }

  private async request(
    method: string,
    path: string,
    body?: object,
    query?: Record<string, string>,
  ): Promise<any> {
    await this._rateLimitWait();
    let url = `${MAIMEMO_BASE}${path}`;
    if (query) {
      const qs = new URLSearchParams(query).toString();
      url += `?${qs}`;
    }
    const options: any = {
      method,
      headers: this.getHeaders(),
      successCodes: false,
      timeout: 15000,
    };
    if (body) {
      options.body = JSON.stringify(body);
    }
    let resp: any;
    try {
      resp = await Zotero.HTTP.request(method as any, url, options);
    } catch (e: any) {
      const err = new Error(`Network error: ${e?.message || e}`) as Error & {
        status?: number;
      };
      err.status = 0;
      throw err;
    }
    const status = resp.status;
    if (status === 204) {
      return { success: true };
    }
    const txt: string =
      resp.responseText ??
      (typeof resp.response === "string" ? resp.response : "");
    try {
      Zotero.debug(
        `[hover-translate-eudic/maimemo] ${method} ${path} status=${status} bodyLen=${txt.length}`,
      );
    } catch {
      /* ignore */
    }
    let data: any;
    try {
      data = txt ? JSON.parse(txt) : {};
    } catch {
      data = { message: txt || `HTTP ${status}` };
    }
    // Maimemo wraps responses in { data, errors, success }
    if (data.success === true) {
      return data;
    }
    // Check for Maimemo error format
    const errors = data?.errors;
    if (errors && errors.length > 0) {
      const msg = errors.map((e: any) => e.msg || e.code).join("; ");
      const err = new Error(msg) as Error & { status?: number };
      err.status = status;
      throw err;
    }
    if (status >= 200 && status < 300) {
      return data;
    }
    const msg =
      data?.message ||
      (status === 401
        ? "Token invalid or expired"
        : status === 403
          ? "Rate limited"
          : `HTTP ${status}`);
    if (status === 401 && !_tokenExpiredAlerted) {
      _tokenExpiredAlerted = true;
      try {
        Zotero.getMainWindow().alert(
          "墨墨 Token 已过期，请到 https://open.maimemo.com/open/api/v1/tokens/openapi 重新获取。\n\n" +
            "Maimemo token has expired. Please renew it from the above URL.",
        );
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        _tokenExpiredAlerted = false;
      }, 60000);
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = status;
    throw err;
  }

  /**
   * List all notepads (paginated, auto-fetches all pages).
   * Returns normalized format compatible with existing code.
   */
  async getCategories(): Promise<MaimemoNotepad[]> {
    const all: any[] = [];
    let offset = 0;
    const limit = 10;
    while (true) {
      const data = await this.request(
        "GET",
        "/open/api/v1/notepads",
        undefined,
        { limit: String(limit), offset: String(offset) },
      );
      const notepads: any[] = data?.data?.notepads || data?.notepads || [];
      all.push(...notepads);
      if (notepads.length < limit) break;
      offset += limit;
    }
    return all.map((n: any) => ({
      id: n.id ?? "",
      name: n.title ?? n.name ?? String(n.id ?? ""),
      language: "",
      title: n.title,
      brief: n.brief,
      tags: n.tags,
    }));
  }

  /**
   * Create a new notepad.
   * POST /open/api/v1/notepads
   */
  async createCategory(name: string): Promise<MaimemoNotepad> {
    const data = await this.request("POST", "/open/api/v1/notepads", {
      notepad: {
        title: name,
        status: "PUBLISHED",
      },
    });
    const n = data?.data?.notepad || data?.notepad || {};
    return {
      id: n.id ?? "",
      name: n.title ?? name,
      language: "",
    };
  }

  /**
   * Rename a notepad (update title via POST /open/api/v1/notepads/{id}).
   */
  async renameCategory(
    notepadId: string,
    _currentName: string,
    newName: string,
  ): Promise<void> {
    return enqueueNotepadMutation(notepadId, async () => {
      // First fetch the notepad to get all fields
      const resp = await this.request(
        "GET",
        `/open/api/v1/notepads/${notepadId}`,
      );
      const notepad = resp?.data?.notepad || resp?.notepad || {};
      await this.request("POST", `/open/api/v1/notepads/${notepadId}`, {
        notepad: {
          status: notepad.status || "PUBLISHED",
          content: notepad.content || "//",
          title: newName,
          brief: notepad.brief || "",
          tags: notepad.tags || [],
        },
      });
      _notepadCache.delete(notepadId);
    });
  }

  /**
   * Delete a notepad.
   * DELETE /open/api/v1/notepads/{id}
   */
  async deleteCategory(notepadId: string, _name: string): Promise<void> {
    return enqueueNotepadMutation(notepadId, async () => {
      await this.request("DELETE", `/open/api/v1/notepads/${notepadId}`);
      _notepadCache.delete(notepadId);
    });
  }

  /**
   * Add a word to a notepad by appending to its content.
   */
  async addWord(
    word: string,
    notepadId?: string,
  ): Promise<{ success: boolean; message: string }> {
    const normalizedWord = (word || "").trim();
    if (!normalizedWord) return { success: false, message: "Empty word" };
    if (!notepadId) return { success: false, message: "No notepad selected" };
    return enqueueNotepadMutation(notepadId, async () => {
      try {
        // Use cache if available, otherwise fetch from API
        let cached = _notepadCache.get(notepadId);
        if (!cached) {
          const resp = await this.request(
            "GET",
            `/open/api/v1/notepads/${notepadId}`,
          );
          const n = resp?.data?.notepad || resp?.notepad || {};
          cached = {
            content: n.content || "//",
            status: n.status || "PUBLISHED",
            title: n.title || "",
            brief: n.brief || "",
            tags: n.tags || [],
          };
          _notepadCache.set(notepadId, cached);
        }
        // Parse existing words
        const existingWords = cached.content
          .split("\n")
          .map((line: string) => line.trim())
          .filter((line: string) => line !== "" && line !== "//");
        if (
          existingWords.some(
            (w: string) => w.toLowerCase() === normalizedWord.toLowerCase(),
          )
        ) {
          return { success: true, message: "Word already exists" };
        }
        // 先构造新内容，POST 成功后再提交到缓存；失败时缓存保持可重试状态。
        const newContent = cached.content + "\n" + normalizedWord;
        await this.request("POST", `/open/api/v1/notepads/${notepadId}`, {
          notepad: {
            status: cached.status,
            content: newContent,
            title: cached.title,
            brief: cached.brief,
            tags: cached.tags,
          },
        });
        cached.content = newContent;
        return { success: true, message: "ok" };
      } catch (e: any) {
        return { success: false, message: e?.message || "failed" };
      }
    });
  }

  /**
   * Get all words from a notepad (parse content text).
   * Maimemo stores notepad content as `//\nword1\nword2\n...`
   * Note: Maimemo API does not expose system-level word definitions;
   * only self-created interpretations are available (and return 403 for
   * words the user hasn't created custom interpretations for).
   */
  async getWords(notepadId: string): Promise<EudicWordEntry[]> {
    return enqueueNotepadMutation(notepadId, async () => {
      const resp = await this.request(
        "GET",
        `/open/api/v1/notepads/${notepadId}`,
      );
      const notepad = resp?.data?.notepad || resp?.notepad || {};
      const content: string = notepad.content || "";
      // 面板每次刷新都拿到了服务端最新内容，同步更新追加写所用的缓存，
      // 避免用户在墨墨端编辑后，下一次插件加词用旧快照覆盖远端修改。
      const cached = _notepadCache.get(notepadId);
      _notepadCache.set(notepadId, {
        content,
        status: notepad.status || cached?.status || "PUBLISHED",
        title: notepad.title || cached?.title || "",
        brief: notepad.brief || cached?.brief || "",
        tags: notepad.tags || cached?.tags || [],
      });
      const words = content
        .split("\n")
        .map((line: string) => line.trim())
        .filter((line: string) => line !== "" && line !== "//");

      return words.map((w: string) => ({
        word: w,
        phon: "",
        exp: "",
        context_line: "",
        add_time: "",
        star: 0,
      }));
    });
  }
}

/**
 * Build a client from current prefs (or null if token missing).
 */
export function createMaimemoClientFromPrefs(): MaimemoClient | null {
  const token = getPref("maimemoToken") as string;
  if (!token) {
    return null;
  }
  return new MaimemoClient(token);
}
