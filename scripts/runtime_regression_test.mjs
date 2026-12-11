import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function loadTsModule(relativePath, stubs = {}) {
  const result = await esbuild.build({
    entryPoints: [path.join(root, relativePath)],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    target: "node20",
    plugins: [
      {
        name: "runtime-test-stubs",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (Object.hasOwn(stubs, args.path)) {
              return { path: args.path, namespace: "hte-test-stub" };
            }
            return undefined;
          });
          build.onLoad(
            { filter: /.*/, namespace: "hte-test-stub" },
            (args) => ({
              contents: stubs[args.path],
              loader: "js",
            }),
          );
        },
      },
    ],
  });
  const code = result.outputFiles[0].text;
  return import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
}

async function testPdfConcurrency() {
  const { fetchPageDataCompact } = await loadTsModule(
    "src/locate/pdf-access.ts",
  );
  const native = {
    PDFViewerApplication: {
      pdfDocument: {
        getPageData({ pageIndex }) {
          const delay = pageIndex === 0 ? 45 : 5;
          const letter = pageIndex === 0 ? "A" : "B";
          return new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  chars: [
                    {
                      c: letter,
                      offset: 0,
                      rect: [pageIndex * 100, 10, pageIndex * 100 + 20, 30],
                    },
                  ],
                  viewBox: [0, 0, 600, 800],
                }),
              delay,
            ),
          );
        },
      },
    },
  };
  native.window = native;
  native.eval = (source) => new Function("window", source)(native);
  const inner = {
    wrappedJSObject: native,
    document: { querySelectorAll: () => [] },
  };
  const [first, second] = await Promise.all([
    fetchPageDataCompact(inner, 0),
    fetchPageDataCompact(inner, 1),
  ]);
  assert.equal(
    first.chars[0].c,
    "A",
    "slow page 0 must not read page 1's result",
  );
  assert.equal(second.chars[0].c, "B");
  assert.equal(first.chars[0].rect[0], 0);
  assert.equal(second.chars[0].rect[0], 100);
  const remaining = Object.keys(native).filter(
    (k) =>
      k.startsWith("__htePageDataReady_") ||
      k.startsWith("__htePageDataResult_"),
  );
  assert.deepEqual(
    remaining,
    [],
    "request-specific result slots must be cleaned up",
  );
}

async function testPageBundleLRU() {
  const calls = [];
  const {
    getPageBundle,
    PAGE_BUNDLE_CACHE_LIMIT,
    pagePrewarmIndexes,
    prewarmPageBundles,
  } = await loadTsModule("src/locate/page-bundle.ts", {
    "./pdf-access": `
        export async function fetchPageDataCompact(_win, pageIndex) {
          globalThis.__hteLRUCalls.push(pageIndex);
          return {
            viewBox: [0, 0, 100, 100],
            chars: [{ c: 'a', rect: [0, 0, 10, 10], inlineRect: [0, 0, 10, 10], fontSize: 10, wordBreakAfter: true }],
          };
        }
        export function rawCharToWordChar(raw, i) { return { ...raw, offset: i }; }
      `,
  });
  assert.deepEqual(pagePrewarmIndexes(0, 3), [0, 1]);
  assert.deepEqual(pagePrewarmIndexes(1, 3), [1, 0, 2]);
  assert.deepEqual(pagePrewarmIndexes(2, 3), [2, 1]);
  assert.deepEqual(pagePrewarmIndexes(-1, 3), []);
  const prewarmed = [];
  await prewarmPageBundles(
    [1, 0, 2],
    () => true,
    async (pageIndex) => {
      prewarmed.push(pageIndex);
    },
  );
  assert.deepEqual(
    prewarmed,
    [1, 0, 2],
    "prewarming is current-first and sequential",
  );
  let current = true;
  const afterCancel = [];
  await prewarmPageBundles(
    [4, 5, 6],
    () => current,
    async (pageIndex) => {
      afterCancel.push(pageIndex);
      current = false;
    },
  );
  assert.deepEqual(
    afterCancel,
    [4],
    "cancellation stops later pages but does not abort the active shared load",
  );
  globalThis.__hteLRUCalls = calls;
  const reader = {};
  const win = {};
  for (let page = 0; page < PAGE_BUNDLE_CACHE_LIMIT + 3; page++) {
    assert.equal((await getPageBundle(reader, win, page))?.pageIndex, page);
  }
  const latest = PAGE_BUNDLE_CACHE_LIMIT + 2;
  await getPageBundle(reader, win, latest);
  assert.equal(
    calls.filter((page) => page === latest).length,
    1,
    "the most recent page must remain cached",
  );
  await getPageBundle(reader, win, 0);
  assert.equal(
    calls.filter((page) => page === 0).length,
    2,
    "the oldest page beyond the bounded window must be fetched again",
  );
  assert.equal(
    calls.length,
    PAGE_BUNDLE_CACHE_LIMIT + 4,
    "only the evicted page may trigger an additional fetch",
  );
  delete globalThis.__hteLRUCalls;
}

async function testWindowReaderGuards() {
  const previousZotero = globalThis.Zotero;
  try {
    const { getAllReaders, getReaderInnerWindow } = await loadTsModule("src/utils/window.ts");
    globalThis.Zotero = { Reader: { getReaders: () => ({}) } };
    assert.deepEqual(getAllReaders(), []);
    const fallback = { marker: true };
    globalThis.Zotero = { Reader: { getReaders: () => { throw new Error("legacy"); }, _readers: [fallback] } };
    assert.deepEqual(getAllReaders(), [fallback]);
    assert.equal(getReaderInnerWindow({ _iframe: { contentWindow: {} } }), undefined);
    const inner = { document: {} };
    assert.equal(getReaderInnerWindow({ _iframe: { contentWindow: inner } }), inner);
  } finally {
    globalThis.Zotero = previousZotero;
  }
}

async function testWordbookStoragePlatforms() {
  const prefs = {};
  const { hasWordbookStorage } = await loadTsModule(
    "src/modules/wordbookStorage.ts",
    {
      "../utils/prefs":
        "export function getPref(key) { return globalThis.__hteStoragePrefs[key]; }",
    },
  );
  globalThis.__hteStoragePrefs = prefs;
  for (const platform of ["zotero", "local"]) {
    prefs.wordbookPlatform = platform;
    assert.equal(
      hasWordbookStorage(),
      true,
      `${platform} must expose add-word buttons without an API token (issue #5)`,
    );
  }
  for (const [platform, tokenKey] of [
    ["eudic", "eudicToken"],
    ["maimemo", "maimemoToken"],
    ["shanbay", "shanbayToken"],
  ]) {
    prefs.wordbookPlatform = platform;
    prefs[tokenKey] = "";
    assert.equal(hasWordbookStorage(), false);
    prefs[tokenKey] = "   ";
    assert.equal(hasWordbookStorage(), false);
    prefs[tokenKey] = "token";
    assert.equal(hasWordbookStorage(), true);
  }
  delete globalThis.__hteStoragePrefs;
}

async function testLocalWordbook() {
  const { addWord, getWords } = await loadTsModule(
    "src/modules/localWordbook.ts",
    {
      "../utils/prefs":
        "export function getPref(key) { return globalThis.__htePrefs[key]; }",
      "./zoteroNote":
        "export async function translateWordStandalone() { return { ok: false, result: '', phon: '' }; }",
    },
  );
  globalThis.__htePrefs = { localSavePath: "" };
  const file = {
    path: "C:\\test\\wordbook.csv",
    content: "",
    existsValue: false,
    mtime: 0,
    exists() {
      return this.existsValue;
    },
    append() {},
    get lastModifiedTime() {
      return this.mtime;
    },
    get fileSize() {
      return Buffer.byteLength(this.content, "utf8");
    },
  };
  let reads = 0;
  globalThis.Components = {
    interfaces: { nsIFile: {}, nsIProperties: {} },
    classes: {
      "@mozilla.org/file/directory_service;1": {
        getService() {
          return { get: () => file };
        },
      },
    },
  };
  globalThis.Zotero = {
    File: {
      async getContentsAsync() {
        reads++;
        await new Promise((r) => setTimeout(r, 2));
        return file.content;
      },
      async putContentsAsync(_file, content) {
        await new Promise((r) => setTimeout(r, 3));
        file.content = content;
        file.existsValue = true;
        file.mtime++;
      },
    },
    debug() {},
  };

  const words = ["alpha", "beta", "gamma", "delta"];
  const added = await Promise.all(
    words.map((word) =>
      addWord({
        word,
        exp: `释义-${word}`,
      }),
    ),
  );
  assert.deepEqual(added, [true, true, true, true]);
  let rows = await getWords();
  assert.deepEqual(
    rows.map((r) => r.word),
    words,
    "concurrent adds must not overwrite each other",
  );
  assert.equal(
    reads,
    0,
    "new file and unchanged CSV should not trigger redundant reads",
  );

  // Simulate a user's external CSV edit: signature change must invalidate cache.
  file.content =
    "\uFEFF" +
    file.content.replace(/^\uFEFF/, "") +
    "external,音标,外部释义,,,,\n";
  file.mtime++;
  rows = await getWords();
  assert.equal(rows.at(-1).word, "external");
  assert.equal(reads, 1, "external modification must trigger a fresh read");
}

async function testTerminologyStorage() {
  const mod = await loadTsModule("src/modules/terminology.ts", {
    "../utils/prefs": "export function getPref(key) { return globalThis.__hteTermPrefs[key]; }",
  });
  globalThis.__hteTermPrefs = { terminologyNoteTitle: "术语库" };
  const file = {
    path: "C:\\test\\terminology.csv", content: "", existsValue: false, mtime: 0,
    exists() { return this.existsValue; }, append() {},
    get lastModifiedTime() { return this.mtime; },
    get fileSize() { return Buffer.byteLength(this.content, "utf8"); },
  };
  let reads = 0;
  let writes = 0;
  let failReads = false;
  const notes = new Map();
  let searches = 0;
  let saves = 0;
  let nextID = 1;
  class FakeTermNote {
    constructor() { this.id = nextID++; this.libraryID = 1; this.html = ""; this.tags = []; }
    isNote() { return true; }
    setNote(html) { this.html = html; }
    getNote() { return this.html; }
    addTag(tag) { if (!this.tags.includes(tag)) this.tags.push(tag); }
    getTags() { return this.tags.map((tag) => ({ tag })); }
    async reload() {}
    async saveTx() { saves++; notes.set(this.id, this); }
  }
  globalThis.Components = {
    interfaces: { nsIFile: {}, nsIProperties: {} },
    classes: {
      "@mozilla.org/file/directory_service;1": {
        getService() { return { get: () => file }; },
      },
    },
  };
  globalThis.Zotero = {
    Libraries: { userLibraryID: 1 }, Item: FakeTermNote,
    Items: { get: (id) => notes.get(id) || null },
    Search: class { addCondition() {} async search() { searches++; return [...notes.keys()]; } },
    File: {
      async getContentsAsync() {
        if (failReads) throw new Error("locked");
        reads++; return file.content;
      },
      async putContentsAsync(_file, content) {
        writes++; file.content = content; file.existsValue = true; file.mtime++;
      },
    },
    debug() {},
  };

  const added = await Promise.all(["alpha", "beta", "gamma"].map((term) =>
    mod.addTerm({ term, exp: `释义-${term}` }),
  ));
  assert.deepEqual(added, [true, true, true]);
  assert.deepEqual((await mod.getTerms()).map((row) => row.term), ["alpha", "beta", "gamma"]);
  await mod.getTerms();
  assert.equal(reads, 0, "unchanged terminology CSV must use its snapshot");
  assert.equal(await mod.addTerm({ term: "  ", exp: "invalid" }), false);

  await mod.addTerm({ term: "delta", status: "failed", tries: 1 });
  assert(await mod.addTerm({ term: "DELTA", abbr: "D", exp: "补全" }));
  let rows = await mod.getTerms();
  assert.equal(rows.find((row) => row.term === "delta")?.exp, "补全");
  assert.equal(rows.find((row) => row.term === "delta")?.status, "");
  const beforeNoOp = writes;
  const deltaIndex = rows.findIndex((row) => row.term === "delta");
  assert.equal(await mod.updateTermByIndex(deltaIndex, { exp: "补全", abbr: "D" }), true);
  assert.equal(writes, beforeNoOp, "unchanged terminology edit must not write");
  assert.equal(await mod.updateTermByIndex(deltaIndex, { term: "beta" }), false);
  assert.equal(writes, beforeNoOp);

  assert(await mod.deleteTerminologyEntries("local", [
    { term: "alpha", src: "" }, { term: "BETA", src: "" }, { term: "missing", src: "" },
  ]));
  assert.equal(writes, beforeNoOp + 1, "local batch terminology deletion must write once");
  rows = await mod.getTerms();
  assert.deepEqual(new Set(rows.map((row) => row.term)), new Set(["gamma", "delta"]));
  assert.equal(await mod.deleteTerminologyEntries("local", [{ term: "missing", src: "" }]), false);
  assert.equal(writes, beforeNoOp + 1);

  failReads = true;
  file.mtime++;
  assert.equal(await mod.addTerm({ term: "must-not-overwrite", exp: "x" }), false);
  assert.equal(writes, beforeNoOp + 1, "read failure must never overwrite terminology CSV");
  failReads = false;

  assert.deepEqual(await Promise.all([
    mod.addTermToNote({ term: "note-a", exp: "A" }),
    mod.addTermToNote({ term: "note-b", exp: "B" }),
  ]), [true, true]);
  assert.equal(notes.size, 1);
  assert.equal(searches, 1);
  await mod.addTermToNote({ term: "note-c", exp: "C" });
  assert.equal(searches, 1, "terminology note lookup must be cached");
  const note = [...notes.values()][0];
  const multiline = mod.renderTermEntryHTML({ term: "multi", exp: "第一行\n第二行" });
  assert(multiline.includes("第一行<br>第二行"));
  assert.equal(mod.parseTermNoteHTML(`<ul>${multiline}</ul>`)[0].exp, "第一行\n第二行");

  await mod.addTermToNote({ term: "note-failed", status: "failed", tries: 1 });
  await mod.addTermToNote({ term: "note-failed", exp: "恢复" });
  let parsed = mod.parseTermNoteHTML(note.getNote());
  assert.equal(parsed.find((row) => row.term === "note-failed")?.status, "");
  const beforeNoteNoOp = saves;
  assert.equal(await mod.updateTermInNote("术语库", "note-failed", { exp: "恢复" }), true);
  assert.equal(saves, beforeNoteNoOp);
  assert.equal(await mod.updateTermInNote("术语库", "missing", { exp: "x" }), false);
  assert.equal(await mod.updateTermInNote("术语库", "note-c", { term: "note-a" }), false);
  assert(await mod.deleteTermsFromNote("术语库", ["note-a", "NOTE-B", "missing"]));
  assert.equal(saves, beforeNoteNoOp + 1, "note batch terminology deletion must save once");
  parsed = mod.parseTermNoteHTML(note.getNote());
  assert(!parsed.some((row) => ["note-a", "note-b"].includes(row.term)));
  assert(parsed.some((row) => row.term === "note-c"));
  assert.equal(await mod.deleteTermsFromNote("术语库", ["missing"]), false);
  assert.equal(saves, beforeNoteNoOp + 1);
  delete globalThis.__hteTermPrefs;
}

async function testZoteroNoteQueueAndCache() {
  const {
    addWordToNote,
    getWordsFromNote,
    parseNoteHTML,
    renderEntryHTML,
    retryFailedWords,
    updateWordInNote,
    deleteWordsFromNote,
  } = await loadTsModule("src/modules/zoteroNote.ts", {
    "./lemmatize": "export function toLemma(word) { return word; }",
  });
  const notes = new Map();
  let nextID = 1;
  let searches = 0;
  let saves = 0;
  class FakeNote {
    constructor() {
      this.id = nextID++;
      this.libraryID = 1;
      this.html = "";
      this.tags = [];
    }
    isNote() {
      return true;
    }
    setNote(html) {
      this.html = html;
    }
    getNote() {
      return this.html;
    }
    addTag(tag) {
      if (!this.tags.includes(tag)) this.tags.push(tag);
    }
    getTags() {
      return this.tags.map((tag) => ({ tag }));
    }
    async reload() {}
    async saveTx() {
      saves++;
      await new Promise((r) => setTimeout(r, 4));
      notes.set(this.id, this);
    }
  }
  globalThis.Zotero = {
    Libraries: { userLibraryID: 1 },
    Item: FakeNote,
    Items: { get: (id) => notes.get(id) || null },
    Search: class {
      addCondition() {}
      async search() {
        searches++;
        await new Promise((r) => setTimeout(r, 2));
        return [...notes.keys()];
      }
    },
    debug() {},
    Prefs: {
      get(key) {
        if (key.endsWith(".translateSource")) return "mock";
        if (key.endsWith(".targetLanguage")) return "zh-CN";
        if (key.endsWith(".enableDict")) return false;
        return "";
      },
    },
    Utilities: { randomString: () => "test" },
    PDFTranslate: {
      data: {
        translate: {
          services: {
            async runTranslationTask(task) {
              return globalThis.__hteRunNoteTranslation(task);
            },
          },
        },
      },
    },
  };
  const added = await Promise.all([
    addWordToNote({ title: "生词本", word: "alpha", exp: "甲" }),
    addWordToNote({ title: "生词本", word: "beta", exp: "乙" }),
  ]);
  assert.deepEqual(added, [true, true]);
  assert.equal(
    notes.size,
    1,
    "concurrent first adds must not create duplicate notes",
  );
  let rows = await getWordsFromNote("生词本");
  assert.deepEqual(
    new Set(rows.map((r) => r.word)),
    new Set(["alpha", "beta"]),
  );
  assert.equal(
    searches,
    1,
    "the cached note should avoid a second database search",
  );
  await addWordToNote({ title: "生词本", word: "gamma", exp: "丙" });
  rows = await getWordsFromNote("生词本");
  assert.equal(rows.length, 3);
  assert.equal(
    searches,
    1,
    "subsequent adds should reuse the validated note cache",
  );

  const multiline = parseNoteHTML(
    `<ul>${renderEntryHTML({ word: "multi", exp: "第一行\n第二行" })}</ul>`,
  );
  assert.equal(multiline[0].exp, "第一行\n第二行");
  assert(
    renderEntryHTML({ word: "multi", exp: "第一行\n第二行" }).includes("第一行<br>第二行"),
    "multiline definitions must render explicit line breaks",
  );

  await addWordToNote({
    title: "生词本",
    word: "retry-a",
    status: "failed",
    tries: 1,
  });
  await addWordToNote({
    title: "生词本",
    word: "retry-b",
    status: "failed",
    tries: 1,
  });
  const note = [...notes.values()][0];
  let injectedExternal = false;
  globalThis.__hteRunNoteTranslation = async (task) => {
    if (task.raw === "retry-a" && !injectedExternal) {
      injectedExternal = true;
      note.setNote(
        note
          .getNote()
          .replace(
            "</ul>",
            `${renderEntryHTML({ word: "external", exp: "外部编辑" })}</ul>`,
          ),
      );
    }
    task.status = task.raw === "retry-a" ? "success" : "failed";
    task.result = task.status === "success" ? "自动补全" : "";
    task.audio = [];
  };
  const beforeRetry = saves;
  assert.equal(await retryFailedWords(), 2);
  assert.equal(saves, beforeRetry + 1, "one retry round must save the note once");
  let parsed = parseNoteHTML(note.getNote());
  assert.equal(parsed.find((r) => r.word === "retry-a").exp, "自动补全");
  assert.equal(parsed.find((r) => r.word === "retry-b").tries, 2);
  assert.equal(
    parsed.find((r) => r.word === "external").exp,
    "外部编辑",
    "retry must preserve external note edits made during translation",
  );

  assert.equal(
    await updateWordInNote("生词本", "retry-b", { exp: "人工补全" }),
    true,
  );
  parsed = parseNoteHTML(note.getNote());
  assert.equal(parsed.find((r) => r.word === "retry-b").status, "");
  assert.equal(parsed.find((r) => r.word === "retry-b").tries, 0);
  const beforeNoOp = saves;
  assert.equal(
    await updateWordInNote("生词本", "retry-b", { exp: "人工补全" }),
    true,
  );
  assert.equal(saves, beforeNoOp, "unchanged note edits must not save again");

  await addWordToNote({
    title: "生词本",
    word: "recover",
    status: "failed",
    tries: 1,
  });
  await addWordToNote({
    title: "生词本",
    word: "recover",
    exp: "恢复释义",
  });
  parsed = parseNoteHTML(note.getNote());
  assert.equal(parsed.find((r) => r.word === "recover").exp, "恢复释义");
  assert.equal(parsed.find((r) => r.word === "recover").status, "");

  for (const [word, exp] of [["bulk-a", "A"], ["bulk-b", "B"], ["bulk-c", "C"]]) {
    assert(await addWordToNote({ title: "生词本", word, exp }));
  }
  const beforeBulk = saves;
  assert.equal(
    await deleteWordsFromNote("生词本", ["bulk-a", "BULK-B", "missing"]),
    true,
  );
  assert.equal(saves, beforeBulk + 1, "batch note deletion must save once");
  parsed = parseNoteHTML(note.getNote());
  assert(!parsed.some((r) => ["bulk-a", "bulk-b"].includes(r.word)));
  assert.equal(parsed.find((r) => r.word === "bulk-c")?.exp, "C");
  assert.equal(await deleteWordsFromNote("生词本", ["missing"]), false);
  assert.equal(saves, beforeBulk + 1, "missing batch targets must not save");
}

async function testMaimemoQueueAndFailure() {
  const { MaimemoClient } = await loadTsModule("src/modules/maimemo.ts", {
    "../utils/prefs": "export function getPref() { return ''; }",
  });
  let content = "//";
  const posts = [];
  let failNext = false;
  let lastAuthorization = "";
  globalThis.Zotero = {
    debug() {},
    HTTP: {
      async request(method, _url, options) {
        lastAuthorization = options.headers.Authorization;
        if (method === "GET") {
          return {
            status: 200,
            responseText: JSON.stringify({ data: { notepad: { content } } }),
          };
        }
        const next = JSON.parse(options.body).notepad.content;
        posts.push(next);
        await new Promise((r) => setTimeout(r, 3));
        if (failNext) {
          failNext = false;
          return {
            status: 500,
            responseText: JSON.stringify({ errors: [{ msg: "fail" }] }),
          };
        }
        content = next;
        return { status: 200, responseText: "{}" };
      },
    },
  };
  const client = new MaimemoClient("token");
  const results = await Promise.all([
    client.addWord("alpha", "n1"),
    client.addWord("beta", "n1"),
  ]);
  assert.ok(results.every((r) => r.success));
  assert.equal(content, "//\nalpha\nbeta");
  assert.deepEqual(posts, ["//\nalpha", "//\nalpha\nbeta"]);

  failNext = true;
  const failed = await client.addWord("gamma", "n1");
  assert.equal(failed.success, false);
  assert.equal(
    content,
    "//\nalpha\nbeta",
    "failed POST must not update the server",
  );
  const retried = await client.addWord("gamma", "n1");
  assert.equal(
    retried.success,
    true,
    "failed POST must not poison the local cache",
  );
  assert.equal(content, "//\nalpha\nbeta\ngamma");
  assert.equal(posts.filter((p) => p.endsWith("gamma")).length, 2);
  client.setToken("  replacement-token  ");
  assert.equal((await client.addWord("  delta  ", "n1")).success, true);
  assert.equal(content, "//\nalpha\nbeta\ngamma\ndelta");
  assert.equal(lastAuthorization, "Bearer replacement-token");
  const postCount = posts.length;
  assert.equal((await client.addWord("   ", "n1")).success, false);
  assert.equal(posts.length, postCount, "blank words must not issue a POST");
}

async function testWordBoundaries() {
  const { wordAtOffset, wordRangeAtOffset, snapWordAtOffset } =
    await loadTsModule("src/modules/util.ts");
  const text = "one two";
  assert.equal(wordAtOffset(text, 0), "one");
  assert.equal(wordAtOffset(text, 2), "one");
  assert.equal(
    wordAtOffset(text, 3),
    null,
    "space immediately after a word is outside it",
  );
  assert.equal(wordAtOffset(text, 4), "two");
  assert.equal(
    wordAtOffset(text, text.length),
    null,
    "text end is an exclusive boundary",
  );
  assert.deepEqual(wordRangeAtOffset(text, 4), {
    word: "two",
    start: 4,
    end: 7,
  });
  assert.equal(wordRangeAtOffset(text, -1), null);
  assert.equal(wordRangeAtOffset(text, 3), null);
  const OriginalSegmenter = Intl.Segmenter;
  let constructions = 0;
  try {
    Intl.Segmenter = class extends OriginalSegmenter {
      constructor(...args) {
        super(...args);
        constructions++;
      }
    };
    assert.equal(snapWordAtOffset(text, 1, "en")?.word, "one");
    assert.equal(snapWordAtOffset(text, 5, "en")?.word, "two");
    assert.equal(snapWordAtOffset(text, 1, "fr")?.word, "one");
    assert.equal(constructions, 2, "Segmenter must be reused per language");
  } finally {
    Intl.Segmenter = OriginalSegmenter;
  }
}

async function testCloudSurfaceFormContract() {
  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  const maimemo = source.match(
    /if \(platform === "maimemo"\) \{[\s\S]*?client\.addWord\((word\.toLowerCase\(\))/,
  );
  const shanbay = source.match(
    /if \(platform === "shanbay"\) \{[\s\S]*?client\.addWord\((word\.toLowerCase\(\))/,
  );
  assert.ok(maimemo, "Maimemo must receive the original surface form");
  assert.ok(shanbay, "Shanbay must receive the original surface form");
}

// 2026-12-01 高亮粘滞修复:gap 保持只能复用「同一 DOM 单词实例」的结果。
// Range 用普通对象代替 —— gapKeep 只读取起止容器/偏移属性,不调用 Range API。
function fakeRange(node, start, end) {
  return {
    startContainer: node,
    startOffset: start,
    endContainer: node,
    endOffset: end,
  };
}

async function testMutationRelevanceFilters() {
  const { mutationsContainIframe, hasExternalHighlightMutation } =
    await loadTsModule("src/modules/domMutations.ts");
  const iframe = {
    nodeType: 1,
    tagName: "IFRAME",
    querySelector: () => null,
  };
  const container = {
    nodeType: 1,
    tagName: "DIV",
    querySelector: (selector) => (selector === "iframe" ? iframe : null),
  };
  const text = { nodeType: 3 };
  assert.equal(
    mutationsContainIframe([{ addedNodes: [iframe], removedNodes: [] }]),
    true,
  );
  assert.equal(
    mutationsContainIframe([{ addedNodes: [], removedNodes: [container] }]),
    true,
  );
  assert.equal(
    mutationsContainIframe([{ addedNodes: [text], removedNodes: [] }]),
    false,
  );

  const own = {
    nodeType: 1,
    tagName: "DIV",
    id: "",
    classList: { contains: (name) => name === "hte-highlight" },
    closest: () => own,
  };
  const page = {
    nodeType: 1,
    tagName: "DIV",
    id: "",
    classList: { contains: () => false },
    closest: () => null,
    parentElement: null,
  };
  const external = { ...page };
  assert.equal(
    hasExternalHighlightMutation(
      [{ target: page, addedNodes: [own], removedNodes: [] }],
      "hte-highlight",
      "hte-overlay",
    ),
    false,
    "our own mount must not schedule self-healing",
  );
  assert.equal(
    hasExternalHighlightMutation(
      [{ target: page, addedNodes: [], removedNodes: [own, external] }],
      "hte-highlight",
      "hte-overlay",
    ),
    true,
    "PDF text-layer replacement must still schedule self-healing",
  );
}

async function testWordMissCache() {
  const { readWordMiss, writeWordMiss, clearWordMiss } = await loadTsModule(
    "src/modules/wordMissCache.ts",
  );
  const win = {};
  const start = {};
  const end = {};
  const hit = {
    word: "alpha",
    range: {
      startContainer: start,
      startOffset: 1,
      endContainer: end,
      endOffset: 6,
    },
  };
  const bundle = {};
  writeWordMiss(win, hit, bundle, "gap", 100.2, 50.2, 0);
  assert.equal(readWordMiss(win, hit, bundle, 100.3, 50.3, 100), "gap");
  assert.equal(
    readWordMiss(win, hit, bundle, 102, 50, 100),
    null,
    "moving to a new 1px coordinate bucket must retry immediately",
  );
  assert.equal(readWordMiss(win, hit, {}, 100, 50, 100), null);
  assert.equal(readWordMiss(win, hit, bundle, 100, 50, 180), null);

  writeWordMiss(win, hit, bundle, "error", 100, 50, 200);
  assert.equal(readWordMiss(win, hit, bundle, 100, 50, 449), "error");
  writeWordMiss(win, hit, bundle, "error", 100, 50, 450);
  assert.equal(
    readWordMiss(win, hit, bundle, 100, 50, 800),
    "error",
    "consecutive errors must use exponential backoff",
  );
  assert.equal(readWordMiss(win, hit, bundle, 100, 50, 950), null);
  writeWordMiss(win, hit, bundle, "null", 100, 50, 1000);
  clearWordMiss(win);
  assert.equal(readWordMiss(win, hit, bundle, 100, 50, 1001), null);
}

async function testRangeRectReuseContract() {
  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  assert.ok(source.includes("return { word, range, rangeRects };"));
  assert.ok(
    source.includes(
      "rangeRects: hit.rangeRects ?? rangeViewportRects(hit.range)",
    ),
    "locateWord must reuse the rects already read during DOM hit testing",
  );
}

async function testGapKeepInstanceGate() {
  const { gapKeep } = await loadTsModule("src/locate/word-locator.ts");
  const bundle = {};
  const located = {
    word: "alpha",
    rects: [[100, 100, 140, 112]],
    chars: [],
    bundle,
  };
  const node = { nodeType: 3, data: "alpha beta" };
  const hitA = { word: "alpha", range: fakeRange(node, 0, 5) };
  const hitB = { word: "beta", range: fakeRange(node, 6, 10) };
  const win = (applied) => ({
    __hteLastLocated: located,
    __hteLastAppliedHit: applied,
  });
  // 词 A 下缘外 2px 的间隙:同实例 → 保持(防闪烁)。
  assert.equal(
    gapKeep(win(hitA), bundle, 118, 114, hitA),
    located,
    "same instance near its own rect must be kept",
  );
  // 相邻词 B 落在 A 的保持窗口内 → 不得复用 A 的结果(粘滞根因)。
  assert.equal(
    gapKeep(win(hitA), bundle, 118, 114, hitB),
    null,
    "a different word instance must never inherit the previous located word",
  );
  // 同词文本、不同实例(另一处出现的 "alpha") → 不保持。
  const otherNode = { nodeType: 3, data: "alpha" };
  const hitA2 = { word: "alpha", range: fakeRange(otherNode, 0, 5) };
  assert.equal(gapKeep(win(hitA), bundle, 118, 114, hitA2), null);
  // 高亮已被清除(applied 为空)但残留 lastLocated → 不保持。
  assert.equal(gapKeep(win(null), bundle, 118, 114, hitA), null);
  // 无当前命中信息 → 无法验证归属,不保持。
  assert.equal(gapKeep(win(hitA), bundle, 118, 114), null);
}

// 换词同步失效:highlightHit 必须在首个 await locateWord 之前清掉旧高亮与上一词的 C 结果。
async function testHighlightHitInvalidatesBeforeAwait() {
  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  const start = source.indexOf("async function highlightHit(");
  assert.ok(start > 0, "highlightHit must exist");
  const firstAwait = source.indexOf("await locateWord(", start);
  assert.ok(firstAwait > start, "highlightHit must await locateWord");
  const gate = source.indexOf(
    "if (!isSameWordInstance(w.__hteLastAppliedHit, hit))",
    start,
  );
  assert.ok(
    gate > start && gate < firstAwait,
    "instance gate must run synchronously before the first await",
  );
  const block = source.slice(gate, firstAwait);
  for (const statement of [
    "clearHighlight(innerWin)",
    "w.__hteLastAppliedHit = null",
    "w.__hteLastLocated = null",
    "w.__hteCachedC = null",
  ]) {
    assert.ok(
      block.includes(statement),
      `sync invalidation must include "${statement}"`,
    );
  }
}

// 调整 A(2026-12-01 高亮粘滞修复):highlightHit 的 gap 分支不得调用
// clearPopup —— highlightHit 仅在 DOM 命中单词时被调用,弹窗属于该词;
// 离词清弹窗由 mousemove 的 !hit 分支 + 自动关闭计时器负责。实例门控后
// 词边缘更易落入 gap 分支,保留 clearPopup 会造成弹窗闪退。
async function testGapBranchKeepsPopup() {
  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  const fnStart = source.indexOf("async function highlightHit(");
  assert.ok(fnStart > 0, "highlightHit must exist");
  const gapBranch = source.indexOf(
    "(result as { gap?: boolean }).gap",
    fnStart,
  );
  assert.ok(gapBranch > fnStart, "gap branch must exist in highlightHit");
  const branchEnd = source.indexOf("return null;", gapBranch);
  assert.ok(branchEnd > gapBranch, "gap branch must return");
  const block = source.slice(gapBranch, branchEnd);
  assert.ok(
    !block.includes("clearPopup"),
    "gap branch must NOT clear the popup (popup flash-exit regression)",
  );
  assert.ok(
    block.includes("clearHighlight"),
    "gap branch must still clear the highlight",
  );
}

// 调整 B(2026-12-01 高亮粘滞修复):悬停取词管线(highlightHit)必须传
// allowLocateInGap: true;locateWord 的 gap 短路必须被该参数守卫;
// 注释同步(annotationSync)不得传 —— gap 语义保持不变。
async function testAllowLocateInGapContract() {
  const hov = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  const fnStart = hov.indexOf("async function highlightHit(");
  const firstAwait = hov.indexOf("await locateWord(", fnStart);
  assert.ok(
    fnStart > 0 && firstAwait > fnStart,
    "highlightHit must await locateWord",
  );
  const callEnd = hov.indexOf("});", firstAwait);
  const callBlock = hov.slice(fnStart, callEnd);
  assert.ok(
    callBlock.includes("allowLocateInGap: true"),
    "highlightHit must pass allowLocateInGap: true to locateWord",
  );

  const loc = await readFile(
    path.join(root, "src/locate/word-locator.ts"),
    "utf8",
  );
  const gapIdx = loc.indexOf("isInGap(bundle, px, py)");
  assert.ok(gapIdx > 0, "isInGap check must exist in locateWord");
  const guardIdx = loc.indexOf("if (!input.allowLocateInGap) {", gapIdx);
  assert.ok(
    guardIdx > gapIdx,
    "gap short-circuit must be guarded by allowLocateInGap",
  );
  const shortCircuit = loc.indexOf("return { gap: true };", gapIdx);
  assert.ok(
    shortCircuit > guardIdx,
    "gap short-circuit return must be inside the guard",
  );

  const ann = await readFile(
    path.join(root, "src/modules/annotationSync.ts"),
    "utf8",
  );
  assert.ok(
    !ann.includes("allowLocateInGap"),
    "annotationSync must not pass allowLocateInGap (gap semantics unchanged)",
  );
}

// 加词链路：popup.__hteLocated 随新弹窗锁定，有矩形且弹窗仍展示原词时
// 必须直接复用（复合词分段词形不同也不能重复定位）。只有缺矩形时才在
// src 生成前重新 locateWord；原文链接与注释始终共享 rects/pageIndex。
async function testAddWordCtxStaleSnapshotGuard() {
  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  const fnStart = source.indexOf("function buildAnnotationCtxFromButton(");
  assert.ok(fnStart > 0, "buildAnnotationCtxFromButton must exist");
  const fnEnd = source.indexOf("\nfunction ", fnStart + 10);
  const body = source.slice(fnStart, fnEnd);
  assert.ok(
    body.includes("popup?.dataset.word === word") &&
      body.includes("if (snapshotUsable) {") &&
      !body.includes("located!.word === word"),
    "a locked popup snapshot must take the fast path without comparing compound segments",
  );
  assert.ok(
    body.indexOf("if (snapshotUsable) {") < body.indexOf("await locateWord({"),
    "snapshot reuse must return before the fallback locate await",
  );
  assert.ok(
    !body.includes("domRectsToPdfRects"),
    "stale/empty snapshot must not bypass the C channel with early DOM conversion",
  );
  assert.ok(
    body.includes("findPageIndexFromRange(range)"),
    "page index fallback must use the anchored Range",
  );
  assert.ok(
    body.includes("await locateWord({") &&
      body.includes("pdfRects = loc.rects") &&
      body.includes("pageIndex = loc.bundle.pageIndex"),
    "a rejected snapshot must be freshly located before the source link is built",
  );
  assert.ok(
    body.includes("annotatedWord,"),
    "the fresh location and trustworthy snapshot must share annotatedWord handling",
  );
  // 定义 + 两处调用点,全部包含弹窗词参数。
  const parts = source.split("buildAnnotationCtxFromButton(");
  assert.equal(parts.length, 4, "one definition + two call sites");
  assert.equal(
    (source.match(/await buildAnnotationCtxFromButton\(/g) || []).length,
    1,
    "the automatic path directly awaits the shared source/annotation location",
  );
  assert.ok(
    source.includes("const annotationCtx = await annotationCtxPromise;"),
    "the manual path starts locating early and awaits it before saving",
  );
  for (const part of parts.slice(1)) {
    const head = part.slice(0, part.indexOf(")"));
    assert.ok(
      /\bword\b/.test(head),
      "definition and each call site must include the popup word",
    );
  }
  const annotationSource = await readFile(
    path.join(root, "src/modules/annotationSync.ts"),
    "utf8",
  );
  const locateIndex = annotationSource.indexOf("await locateWord({");
  const domFallbackIndex = annotationSource.indexOf(
    "domRectsToPdfRects(ctx.range, viewerWin)",
  );
  assert.ok(
    locateIndex > 0 && domFallbackIndex > locateIndex,
    "annotationSync must preserve v0.3.7 C-channel-before-DOM geometry priority",
  );
}

async function testAnnotationCChannelRectsForBothMarkTypes() {
  const locateInputs = [];
  const saved = [];
  const prefs = {
    enableAnnotationSync: true,
    annotationMarkType: "highlight",
  };
  const { syncWordAnnotation } = await loadTsModule(
    "src/modules/annotationSync.ts",
    {
      "../utils/prefs":
        "export function getPref(key) { return globalThis.__hteAnnotationPrefs[key]; }",
      "./hideNoteIcon": "export function recordAnnotationID() {}",
      "../utils/window":
        "export function sdtRangeToSourcePosition() { return null; }",
      "../locate/word-locator": `
        export async function locateWord(input) {
          globalThis.__hteAnnotationLocateInputs.push(input);
          return {
            word: input.word,
            rects: [[11, 22, 33, 44]],
            bundle: { pageIndex: 2 },
          };
        }
      `,
    },
  );
  const previousZotero = globalThis.Zotero;
  globalThis.__hteAnnotationPrefs = prefs;
  globalThis.__hteAnnotationLocateInputs = locateInputs;
  globalThis.Zotero = {
    debug() {},
    Annotations: {
      async saveFromJSON(_attachment, json) {
        saved.push(structuredClone(json));
        return { id: saved.length, key: json.key };
      },
    },
    DataObjectUtilities: {
      generateKey: () => `KEY${saved.length}`,
    },
    Items: {
      async getAsync(id) {
        return {
          id,
          libraryID: 1,
          isAttachment: () => true,
          isPDFAttachment: () => true,
        };
      },
    },
  };
  const viewerWin = { PDFViewerApplication: { pdfViewer: { _pages: [] } } };
  const reader = {
    _internalReader: { _primaryView: { _iframeWindow: viewerWin } },
  };
  const ctx = {
    attachmentID: 7,
    word: "alpha",
    translation: "",
    reader,
    range: {},
    mouseX: 100,
    mouseY: 200,
  };
  try {
    assert.equal(await syncWordAnnotation(ctx), true);
    prefs.annotationMarkType = "underline";
    assert.equal(await syncWordAnnotation(ctx), true);
    assert.equal(
      locateInputs.length,
      2,
      "both styles must use fresh C location",
    );
    assert.ok(
      locateInputs.every(
        (input) => input.mouseX === 100 && input.mouseY === 200,
      ),
      "the anchored location coordinates must reach the C channel",
    );
    assert.deepEqual(
      saved.map((json) => json.type),
      ["highlight", "underline"],
    );
    assert.deepEqual(
      saved.map((json) => json.position),
      [
        { pageIndex: 2, rects: [[11, 22, 33, 44]] },
        { pageIndex: 2, rects: [[11, 22, 33, 44]] },
      ],
      "highlight and underline must persist the exact v0.3.7 C-channel rects",
    );
    assert.equal(
      await syncWordAnnotation({
        attachmentID: 7,
        word: "selected",
        translation: "",
        pageIndex: 4,
        pdfRects: [[50, 60, 70, 80]],
        // Deliberately poison the context: selection rects must still win.
        mouseX: 999,
        mouseY: 999,
      }),
      true,
    );
    assert.equal(
      locateInputs.length,
      2,
      "selection must never relocate to the pointer word (issue #3)",
    );
    assert.deepEqual(
      saved[2].position,
      { pageIndex: 4, rects: [[50, 60, 70, 80]] },
      "the native selection position must be persisted verbatim",
    );
    viewerWin.PDFViewerApplication.pdfViewer._pages[4] = {
      viewport: { convertToPDFPoint: (x, y) => [x * 2, y * 2] },
    };
    viewerWin.document = {
      querySelector: () => ({ getBoundingClientRect: () => ({ left: 10, top: 20 }) }),
    };
    assert.equal(await syncWordAnnotation({
      attachmentID: 7,
      word: "legacy",
      translation: "",
      reader,
      pageIndex: 4,
      viewportRects: [{ left: 20, top: 30, width: 5, height: 10 }],
    }), true, "legacy convertToPDFPoint alias must be callable");
    assert.deepEqual(saved[3].position.rects, [[20, 20, 30, 40]]);
    const selectionSource = await readFile(
      path.join(root, "src/modules/selectionButton.ts"),
      "utf8",
    );
    assert.ok(
      !selectionSource.includes("mouseX") &&
        !selectionSource.includes("mouseY") &&
        (
          selectionSource.match(
            /annotationCtx = \{ attachmentID, reader, pdfRects, pageIndex \}/g,
          ) || []
        ).length === 2,
      "manual and terminology selection paths must share native selection rects",
    );
  } finally {
    if (previousZotero === undefined) delete globalThis.Zotero;
    else globalThis.Zotero = previousZotero;
    delete globalThis.__hteAnnotationPrefs;
    delete globalThis.__hteAnnotationLocateInputs;
  }
}

async function testHighlightSessionTickets() {
  const { beginHighlightSession, invalidateHighlightSession } =
    await loadTsModule("src/modules/highlightSession.ts");
  const win = {};
  const first = beginHighlightSession(win);
  assert.equal(first.isCurrent(), true);
  assert.equal(win.__hteHighlightSeq, first.seq);

  const second = beginHighlightSession(win);
  assert.equal(
    first.isCurrent(),
    false,
    "a newer word invalidates the old task",
  );
  assert.equal(second.isCurrent(), true);
  assert.ok(second.seq > first.seq);

  const invalidated = invalidateHighlightSession(win);
  assert.equal(
    second.isCurrent(),
    false,
    "leaving a word invalidates pending work",
  );
  assert.equal(win.__hteHighlightSeq, invalidated);
  const third = beginHighlightSession(win);
  assert.equal(third.isCurrent(), true);
  assert.ok(third.seq > invalidated);
}

async function testLocateCancellationResumeGate() {
  const pageBundleStub = `
    export function contextAroundWord() { throw new Error('stale context read'); }
    export function fullAnchorRect() { throw new Error('stale anchor read'); }
    export function getClosestWord() { throw new Error('stale closest-word read'); }
    export function getPageBundle() {
      globalThis.__hteLocatePageCalls++;
      return globalThis.__hteLocatePagePromise;
    }
    export function hasCharAtPoint() { throw new Error('stale gap read'); }
    export function normalizeWord(value) { return value; }
    export function rectsDist() { throw new Error('stale rect read'); }
    export function rectsForAnchors() { throw new Error('stale rect build'); }
  `;
  const { locateWord, isLocateCancelled } = await loadTsModule(
    "src/locate/word-locator.ts",
    {
      "./page-bundle": pageBundleStub,
      "./sentence-locator":
        "export function sentenceAtPoint() { throw new Error('stale sentence read'); }",
      "../modules/util":
        "export function expandLigatures(value) { return value; }",
    },
  );
  const page = {
    matches: () => true,
    getAttribute: () => "1",
    parentElement: null,
  };
  const range = { startContainer: { parentElement: page } };
  const input = {
    reader: {},
    innerWin: {},
    word: "alpha",
    range,
  };
  globalThis.__hteLocatePageCalls = 0;
  globalThis.__hteLocatePagePromise = new Promise((resolve) => {
    globalThis.__hteResolveLocatePage = resolve;
  });
  let current = true;
  try {
    const pending = locateWord({ ...input, isCurrent: () => current });
    assert.equal(globalThis.__hteLocatePageCalls, 1);
    current = false;
    const bundle = Object.create(null);
    for (const key of [
      "anchors",
      "chars",
      "words",
      "pageText",
      "normalizedText",
      "normalizedToOriginal",
      "viewBox",
    ]) {
      Object.defineProperty(bundle, key, {
        get() {
          throw new Error(`stale task accessed bundle.${key}`);
        },
      });
    }
    globalThis.__hteResolveLocatePage(bundle);
    const cancelled = await pending;
    assert.deepEqual(cancelled, { cancelled: true });
    assert.equal(isLocateCancelled(cancelled), true);

    globalThis.__hteLocatePagePromise = Promise.resolve(null);
    const active = await locateWord({ ...input, isCurrent: () => true });
    assert.equal(
      active,
      null,
      "an active not-ready page remains a normal miss",
    );
    assert.equal(isLocateCancelled(active), false);
  } finally {
    delete globalThis.__hteLocatePageCalls;
    delete globalThis.__hteLocatePagePromise;
    delete globalThis.__hteResolveLocatePage;
  }

  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  const awaitIndex = source.indexOf("await locateWord(");
  const callEnd = source.indexOf("});", awaitIndex);
  assert.ok(
    source.slice(awaitIndex, callEnd).includes("isCurrent: session.isCurrent"),
    "highlightHit must pass its session ticket into locateWord",
  );
  const cancelledIndex = source.indexOf(
    "isLocateCancelled(result)",
    awaitIndex,
  );
  const gapIndex = source.indexOf(
    "(result as { gap?: boolean }).gap",
    awaitIndex,
  );
  assert.ok(
    cancelledIndex > awaitIndex && cancelledIndex < gapIndex,
    "cancelled work must return before gap handling and cached fallback",
  );
}

async function testHighlightElementRegistry() {
  const {
    trackHighlightElement,
    clearTrackedHighlightElements,
    finishHighlightFallbackSweep,
  } = await loadTsModule("src/modules/highlightElements.ts");
  const win = {};
  assert.equal(
    clearTrackedHighlightElements(win),
    false,
    "the first clear must allow a legacy DOM sweep",
  );
  finishHighlightFallbackSweep(win);
  assert.equal(
    clearTrackedHighlightElements(win),
    true,
    "an empty registered window must not require a document query",
  );

  let removed = 0;
  const elements = [0, 1].map(() => ({
    remove() {
      removed += 1;
    },
  }));
  for (const element of elements) trackHighlightElement(win, element);
  assert.equal(clearTrackedHighlightElements(win), true);
  assert.equal(removed, 2, "all tracked elements must be removed directly");
  assert.equal(clearTrackedHighlightElements(win), true);
  assert.equal(removed, 2, "the registry must release cleared references");

  const otherWindow = {};
  assert.equal(
    clearTrackedHighlightElements(otherWindow),
    false,
    "one window's fallback state must not leak into another reader",
  );

  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  const clearStart = source.indexOf("function clearHighlight(");
  const clearEnd = source.indexOf("highlight self-heal", clearStart);
  const clearBody = source.slice(clearStart, clearEnd);
  assert.ok(
    clearBody.indexOf("clearTrackedHighlightElements(innerWin)") <
      clearBody.indexOf("querySelectorAll"),
    "the direct-reference path must run before the document fallback",
  );
  assert.ok(clearBody.includes("finishHighlightFallbackSweep(innerWin)"));
  const classMounts = source.match(/el\.className = HIGHLIGHT_CLASS;/g) ?? [];
  const trackedMounts =
    source.match(/trackHighlightElement\(innerWin, el\);/g) ?? [];
  assert.equal(
    trackedMounts.length,
    classMounts.length,
    "every class-based highlight mount must be tracked",
  );
  assert.ok(source.includes("trackHighlightElement(innerWin, overlay)"));
}

async function testSelectionPopupSingleQuery() {
  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  assert.equal(
    source.includes("isTranslatePopupVisible"),
    false,
    "Translate uses the same visible selection popup and needs no second query",
  );
  const calls = source.match(/isSelectionPopupActive\(/g) ?? [];
  assert.equal(
    calls.length,
    3,
    "one definition plus one mousemove check and one click check",
  );
  const moveStart = source.indexOf("function onReaderMouseMove(");
  const moveEnd = source.indexOf("function findSelectionPopupEl", moveStart);
  const moveBody = source.slice(moveStart, moveEnd);
  assert.equal(
    (moveBody.match(/isSelectionPopupActive\(/g) ?? []).length,
    1,
    "mousemove must query selection popup visibility once",
  );
}

async function testHotPathOptimizationContracts() {
  const source = await readFile(
    path.join(root, "src/modules/hoverTranslate.ts"),
    "utf8",
  );
  const pointStart = source.indexOf("function getWordAtPoint(");
  const pointEnd = source.indexOf("/* ----------------------------- highlight", pointStart);
  const pointBody = source.slice(pointStart, pointEnd);
  assert.ok(
    pointBody.indexOf("const directText =") <
      pointBody.indexOf("const layers = doc.querySelectorAll"),
    "ordinary text must hit before annotation-layer DOM/style work",
  );
  assert.ok(pointBody.includes("if (!directText) {"));

  const translateStart = source.indexOf("async function doTranslate(");
  const translateEnd = source.indexOf("function maybeAddWordButton(", translateStart);
  const translateBody = source.slice(translateStart, translateEnd);
  assert.ok(
    translateBody.indexOf("const wordbookDictPromise =") <
      translateBody.indexOf("tr = await"),
    "the full dictionary request must start before awaiting the short translation",
  );
  assert.ok(translateBody.includes("await wordbookDictPromise"));

  const clickStart = source.indexOf('btn.addEventListener("click", async () => {', translateStart);
  const clickEnd = source.indexOf("function maybeAddPronunciationButton(", clickStart);
  const clickBody = source.slice(clickStart, clickEnd);
  assert.ok(
    clickBody.indexOf("const annotationCtxPromise =") <
      clickBody.indexOf("const pending = (btn as any)._trPromise"),
    "source locating must overlap translation waits after a click",
  );
  assert.ok(clickBody.includes("btn.dataset.addState = \"loading\""));
  assert.ok(clickBody.includes("const translationDeadline ="));
  assert.ok(clickBody.includes("translationDeadline - Date.now()"));
  assert.equal(
    clickBody.includes("Promise.race(["),
    false,
    "translation and dictionary waits must use their shared absolute deadline",
  );
  assert.ok(clickBody.includes('btn.dataset.trReady !== "1"'));
  assert.ok(source.includes('settleWordButtonTranslation(wordBtn, "")'));
  assert.ok(source.includes("popup !== expectedPopup"));
  assert.ok(source.includes('if (event === "close")'));

  const fillStart = source.indexOf("async function fillDictionaryResult(");
  const fillEnd = source.indexOf("async function translateWord(", fillStart);
  const fillBody = source.slice(fillStart, fillEnd);
  assert.ok(fillBody.includes("await fetchDictResult(word, reader)"));
  assert.equal(
    fillBody.includes("await pdf.api.translate"),
    false,
    "the full dictionary popup must reuse the shared dictionary request",
  );
  assert.ok(source.includes('popup.querySelector(\n      "button[data-hte-word-btn]"'));
  assert.ok(source.includes('const cacheKey = `${word}|${dictSource}|${langto}`'));

  const annotation = await readFile(
    path.join(root, "src/modules/annotationSync.ts"),
    "utf8",
  );
  const tagStart = annotation.indexOf("async function addTagToAnnotation(");
  const tagBody = annotation.slice(tagStart);
  assert.ok(tagBody.includes("void (async () => {"));
  assert.ok(
    tagBody.indexOf("await apply();") < tagBody.indexOf("void (async () => {"),
    "the immediate tag save must finish before the background recheck starts",
  );
}

async function testDictionaryLookupCache() {
  const stubs = {
    "../utils/prefs": "export function getPref() { return ''; }",
    "../utils/locale": "export function getString(s) { return s; }",
    "../utils/wait": "export async function waitFor() { return false; }",
    "../utils/window": `
      export function getAllReaders() { return []; }
      export function getReaderByTabID() { return undefined; }
      export function getReaderInnerWindow() { return undefined; }
      export function getSDTViewWindows() { return []; }
    `,
    "./util": `
      export function wordRangeAtOffset() { return null; }
      export function snapWordAtOffset() { return null; }
      export function isSingleEnglishWord() { return true; }
      export function expandLigatures(s) { return s; }
      export function isWordChar() { return false; }
    `,
    "./lemmatize": "export function toLemma(s) { return s; }",
    "./eudic": "export function createEudicClientFromPrefs() { return null; }",
    "./maimemo": "export function createMaimemoClientFromPrefs() { return null; }",
    "./shanbay": "export function createShanbayClientFromPrefs() { return null; }",
    "./localWordbook": "export async function addWord() { return true; }",
    "./zoteroNote": "export async function addWordToNote() { return true; } export function getNoteTitle() { return ''; }",
    "./addWordShortcut": "export function setActiveAddBtn() {} export function installAddWordShortcut() { return () => {}; }",
    "./wordbookStorage": "export function hasWordbookStorage() { return false; }",
    "./pronunciation": `
      export function setActivePron() {}
      export function installPronunciationShortcut() { return () => {}; }
      export function playAudio() {}
      export function stopAudio() {}
      export function buildTtsFallbackUrls() { return []; }
      export function setPronPlaying() {}
    `,
    "../locate/word-locator": `
      export async function locateWord() { return null; }
      export function findPageIndexFromRange() { return -1; }
      export function pdfRectsToViewport() { return []; }
      export function wordAnchorFromLocated() { return null; }
      export function isInGap() { return false; }
      export function rangeViewportRects() { return []; }
      export function isLocateCancelled() { return false; }
    `,
    "../locate/pdf-access": "export function getPdfViewerApp() { return null; }",
    "../locate/page-bundle": `
      export function clearPageBundleCache() {}
      export async function getPageBundle() { return null; }
      export function pagePrewarmIndexes() { return []; }
      export async function prewarmPageBundles() {}
    `,
    "./popupRequestState": "export function finishPopupRequest() { return null; }",
    "./domMutations": "export function hasExternalHighlightMutation() { return false; } export function mutationsContainIframe() { return false; }",
    "./wordMissCache": "export function clearWordMiss() {} export function readWordMiss() { return false; } export function writeWordMiss() {}",
    "./wordbookPanel": "export async function refreshAllPanels() {} export function schedulePanelRefresh() {}",
    "./annotationSync": "export async function syncWordAnnotation() { return true; }",
  };
  const { fetchDictResult, cleanupAll } = await loadTsModule(
    "src/modules/hoverTranslate.ts",
    stubs,
  );
  let calls = 0;
  let apiImpl = async (word) => ({
    status: "success",
    result: `definition:${word}`,
    audio: [],
  });
  globalThis.Zotero = {
    Prefs: {
      get(key) {
        if (key.endsWith(".enableDict")) return true;
        if (key.endsWith(".dictSource")) return "testDict";
        if (key.endsWith(".targetLanguage")) return "zh-CN";
        return "";
      },
    },
    PDFTranslate: {
      api: {
        translate(word) {
          calls++;
          return apiImpl(word);
        },
      },
    },
    debug() {},
  };
  const reader = { itemID: 1 };
  const [left, right] = await Promise.all([
    fetchDictResult("shared", reader),
    fetchDictResult("shared", reader),
  ]);
  assert.equal(calls, 1, "concurrent dictionary lookups must share a Promise");
  assert.equal(left, right);

  cleanupAll();
  calls = 0;
  for (let i = 0; i < 256; i++) {
    await fetchDictResult(`word${i}`, reader);
  }
  await fetchDictResult("word0", reader); // LRU touch
  await fetchDictResult("word256", reader);
  assert.equal(calls, 257);
  await fetchDictResult("word0", reader);
  assert.equal(calls, 257, "a recently touched entry must survive eviction");
  await fetchDictResult("word1", reader);
  assert.equal(calls, 258, "the oldest untouched entry must be evicted");

  cleanupAll();
  calls = 0;
  apiImpl = async () => ({ status: "error", result: "temporary", audio: [] });
  await fetchDictResult("retry", reader);
  await fetchDictResult("retry", reader);
  assert.equal(calls, 2, "failed dictionary results must remain retryable");

  cleanupAll();
  calls = 0;
  apiImpl = () => {
    throw new Error("synchronous API failure");
  };
  assert.equal(await fetchDictResult("sync-failure", reader), null);
  assert.equal(await fetchDictResult("sync-failure", reader), null);
  assert.equal(calls, 2, "synchronous API errors must be isolated and retryable");

  cleanupAll();
  calls = 0;
  let releaseOld;
  let raceCalls = 0;
  apiImpl = async (word) => {
    if (word === "race" && ++raceCalls === 1) {
      return new Promise((resolve) => {
        releaseOld = resolve;
      });
    }
    return { status: "success", result: `definition:${word}`, audio: [] };
  };
  const oldRequest = fetchDictResult("race", reader);
  while (!releaseOld) await Promise.resolve();
  for (let i = 0; i < 256; i++) {
    await fetchDictResult(`other${i}`, reader);
  }
  const freshRequest = fetchDictResult("race", reader);
  await freshRequest;
  releaseOld({ status: "error", result: "old failure", audio: [] });
  await oldRequest;
  const beforeCachedRead = calls;
  await fetchDictResult("race", reader);
  assert.equal(
    calls,
    beforeCachedRead,
    "an old evicted failure must not delete the newer successful retry",
  );
  cleanupAll();
}

async function testReciteSentenceCache() {
  const mod = await loadTsModule("src/modules/reciteDialog.ts", {
    "./wordbookPanel": "export async function loadWords(){return {platform:null,words:[]};} export function refreshAllPanels(){}",
    "./recite": "export function buildQueue(){return [];} export async function grade(){} export function readRecitePrefs(){return {};} export function splitSyllables(w){return [w];}",
    "./reciteMemory": "export async function loadMemory(){} export async function mutateMemory(){} export function todayDueCount(){return 0;} export function localDate(){return '';}",
    "./pronunciation": "export function playAudio(){} export function stopAudio(){}",
    "../utils/prefs": "export function getPref(key){return key==='reciteDictSentenceSource'?'bing':'';} export function setPref(){}",
    "../utils/window": "export function getAllReaders(){return [];}",
  });
  let requests = 0;
  globalThis.Zotero = {
    HTTP: {
      async request(_method, url) {
        requests++;
        if (url.includes("cn.bing.com") || url.includes("missing")) return { status: 404, response: "" };
        return {
          status: 200,
          response: JSON.stringify({ blng_sents_part: { "sentence-pair": [{ sentence: "A short sentence.", "sentence-translation": "译文" }] } }),
        };
      },
    },
    debug() {},
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    for (let i = 0; i <= 256; i++) {
      const sentence = await mod.fetchDictSentence(`word-${i}`);
      assert.equal(sentence.en, "A short sentence.");
    }
    assert.equal(requests, 514);
    await mod.fetchDictSentence(" WORD-256 ");
    assert.equal(requests, 514, "newest cache entry and trimmed keys must hit");
    await mod.fetchDictSentence("word-0");
    assert.equal(requests, 516, "oldest entry beyond 256 must be evicted");

    assert.equal(await mod.fetchDictSentence("missing"), null);
    assert.equal(await mod.fetchDictSentence("missing"), null);
    const negativeRequests = requests;
    now += 60_001;
    assert.equal(await mod.fetchDictSentence("missing"), null, "negative cache should expire and retry");
    assert.equal(requests, negativeRequests + 2);

    const concurrentRequests = requests;
    await Promise.all([mod.fetchDictSentence("concurrent"), mod.fetchDictSentence("concurrent")]);
    assert.equal(requests, concurrentRequests + 2, "in-flight sentence requests must be shared");
  } finally {
    Date.now = realNow;
  }
}

async function testPanelOptimizationContracts() {
  const source = await readFile("src/modules/wordbookPanel.ts", "utf8");
  assert(source.includes("const SRC_ITEM_CACHE_LIMIT = 1024"));
  assert(source.includes("const PANEL_REFRESH_DEBOUNCE_MS = 40"));
  assert(source.includes("await deleteWordsFromNote(getNoteTitle()"));
  assert(source.includes("await deleteTerminologyEntries("));
  assert(source.includes("await forgetWords(targets.map"));
  assert(!source.includes("function confirmClear("), "unused clear path must stay removed");
  const selection = await readFile("src/modules/selectionButton.ts", "utf8");
  assert(selection.includes("if (showWordBtn && getPref(\"addWordMode\") === \"auto\")"));
  assert(selection.includes("let wordSubmission: Promise<boolean> | null"));
  assert(selection.includes("if (!mounted)"));
  const preferences = await readFile("src/modules/preferenceScript.ts", "utf8");
  const refreshFailure = preferences.match(/getCategories failed[\s\S]*?if \(!silent\)/)?.[0] || "";
  assert(refreshFailure && !refreshFailure.includes("setPref") && !refreshFailure.includes("removeChild"));
  assert(preferences.lastIndexOf("while (popup.firstChild)") > preferences.indexOf("got ${categories.length}"));
  assert(preferences.includes("!!win.document?.documentElement"));
  assert(!preferences.includes("const DEFAULTS"));
  const noteIcon = await readFile("src/modules/hideNoteIcon.ts", "utf8");
  assert(noteIcon.includes('return getPref("hideNoteIcon") ? JSON.stringify(getPatchParams()) : "off"'));
  assert(noteIcon.includes('if (!enabled && key !== "hideNoteIcon") return'));
  assert(noteIcon.includes("function backfillTaggedOnce()"));
}

async function testShanbayClientInputAndDecodedArrays() {
  const previousZotero = globalThis.Zotero;
  const requests = [];
  try {
    const { ShanbayClient } = await loadTsModule("src/modules/shanbay.ts", {
      "../utils/prefs": "export function getPref(){return '';}",
    });
    globalThis.Zotero = {
      debug() {},
      HTTP: { async request(method, url, options) {
        requests.push({ method, url, options });
        return method === "GET"
          ? { status: 200, responseText: '{"id":123}' }
          : { status: 200, responseText: '{"created_at":"now"}' };
      } },
    };
    const client = new ShanbayClient("initial");
    client.setToken("  replacement-token  ");
    assert.equal((await client.addWord("  delta  ")).success, true);
    assert.equal(requests[0].options.headers.Cookie, "auth_token=replacement-token");
    assert(requests[0].url.endsWith("vocabulary_content=delta"));
    assert.equal((await client.addWord("   ")).success, false);
    assert.equal(requests.length, 2, "blank words must not perform lookup or POST");
    assert.deepEqual(
      client._decodeExportResponse([{ vocabulary: { content: " alpha " } }, null]),
      [{ word: "alpha", phon: "", exp: "" }],
    );
  } finally {
    globalThis.Zotero = previousZotero;
  }
}

async function testShanbayExportNormalization() {
  const { parseExportResponse } = await loadTsModule("src/modules/shanbayDecode.ts");
  assert.deepEqual(
    parseExportResponse(JSON.stringify([{ vocabulary: { content: " alpha " } }, null, { word: "beta" }, { content: 42 }])),
    [{ content: "alpha" }, { content: "beta" }],
  );
  assert.deepEqual(
    parseExportResponse(JSON.stringify({ items: [{ vocabulary: { word: "gamma" } }] })),
    [{ content: "gamma" }],
  );
  assert.deepEqual(parseExportResponse("not-json"), []);
}

async function testEudicClientInputNormalization() {
  const previousZotero = globalThis.Zotero;
  const requests = [];
  try {
    const { EudicClient } = await loadTsModule("src/modules/eudic.ts", {
      "../utils/prefs": "export function getPref(){return '';}",
    });
    globalThis.Zotero = {
      debug() {},
      HTTP: { async request(_method, _url, options) {
        requests.push(options);
        return { status: 200, responseText: '{"message":"ok"}' };
      } },
    };
    const client = new EudicClient("NIS initial");
    client.setToken("  NIS replacement-token  ");
    assert.equal((await client.addWord("  delta  ", "0")).success, true);
    assert.equal(requests[0].headers.Authorization, "NIS replacement-token");
    assert.equal(JSON.parse(requests[0].body).word, "delta");
    assert.equal((await client.addWord("   ", "0")).success, false);
    assert.equal(requests.length, 1, "blank words must not reach the API");
  } finally {
    globalThis.Zotero = previousZotero;
  }
}

async function testEudicExportEscaping() {
  const previousZotero = globalThis.Zotero;
  let written = "";
  try {
    const { exportWordEntries } = await loadTsModule("src/modules/eudicExport.ts");
    globalThis.Zotero = {
      debug() {},
      File: { async putContentsAsync(_file, content) { written = content; } },
    };
    const outFile = { exists: () => false, leafName: "words.tsv", path: "words.tsv" };
    await exportWordEntries([{ word: "alpha\tbeta" }, { word: "line\nbreak" }], "tsv", { outFile, wordsOnly: true });
    assert.equal(written, '\uFEFFword\n"alpha\tbeta"\n"line\nbreak"');
  } finally {
    globalThis.Zotero = previousZotero;
  }
}

async function testServerTokenValidation() {
  const previousZotero = globalThis.Zotero;
  const saved = [];
  try {
    const mod = await loadTsModule("src/modules/server.ts", {
      "../utils/prefs": "export function setPref(key,value){ if(globalThis.__hteServerFail===key) throw new Error('disk'); globalThis.__hteServerSaved.push([key,value]); }",
    });
    globalThis.__hteServerSaved = saved;
    globalThis.__hteServerFail = "";
    globalThis.Zotero = { Server: { Endpoints: {} }, debug() {} };
    mod.registerServer();
    for (const [path, key] of [["/shanbay-token/token", "shanbayToken"], ["/maimemo-token/token", "maimemoToken"]]) {
      const Endpoint = globalThis.Zotero.Server.Endpoints[path];
      const endpoint = new Endpoint();
      let response;
      endpoint.init({ auth_token: "  token-value  " }, (...args) => { response = args; });
      assert.equal(response[0], 200);
      assert.deepEqual(saved.at(-1), [key, "token-value"]);
      endpoint.init({ auth_token: { value: "not-a-string" } }, (...args) => { response = args; });
      assert.equal(response[0], 400, "non-string token must not enter preferences");
      globalThis.__hteServerFail = key;
      endpoint.init(JSON.stringify({ auth_token: "next" }), (...args) => { response = args; });
      assert.equal(response[0], 500, "preference write failure must produce a response");
      globalThis.__hteServerFail = "";
    }
    mod.unregisterServer();
    assert.deepEqual(Object.keys(globalThis.Zotero.Server.Endpoints), []);
  } finally {
    globalThis.Zotero = previousZotero;
    delete globalThis.__hteServerSaved;
    delete globalThis.__hteServerFail;
  }
}

const tests = [
  ["Word boundary half-open ranges", testWordBoundaries],
  ["PDF concurrent page isolation", testPdfConcurrency],
  ["page bundle bounded LRU", testPageBundleLRU],
  ["wordbook storage platforms issue #5", testWordbookStoragePlatforms],
  ["Reader collection and iframe readiness guards", testWindowReaderGuards],
  ["Local CSV queue/cache/external edit", testLocalWordbook],
  ["terminology storage safety and batching", testTerminologyStorage],
  ["Zotero note queue/cache", testZoteroNoteQueueAndCache],
  ["Cloud surface-form contract", testCloudSurfaceFormContract],
  ["Maimemo queue/cache rollback", testMaimemoQueueAndFailure],
  ["mutation relevance filters", testMutationRelevanceFilters],
  ["word miss coordinate TTL", testWordMissCache],
  ["range rect reuse contract", testRangeRectReuseContract],
  ["gapKeep instance gate", testGapKeepInstanceGate],
  [
    "Highlight sync invalidation before await",
    testHighlightHitInvalidatesBeforeAwait,
  ],
  ["gap branch keeps popup", testGapBranchKeepsPopup],
  ["allowLocateInGap contract", testAllowLocateInGapContract],
  ["highlight session tickets", testHighlightSessionTickets],
  ["locate cancellation resume gate", testLocateCancellationResumeGate],
  ["highlight element registry", testHighlightElementRegistry],
  ["selection popup single query", testSelectionPopupSingleQuery],
  ["add-word ctx stale snapshot guard", testAddWordCtxStaleSnapshotGuard],
  [
    "annotation C-channel rects for both mark types",
    testAnnotationCChannelRectsForBothMarkTypes,
  ],
  ["hot-path optimization contracts", testHotPathOptimizationContracts],
  ["dictionary lookup bounded cache", testDictionaryLookupCache],
  ["wordbook panel optimization contracts", testPanelOptimizationContracts],
  ["recite sentence bounded and expiring cache", testReciteSentenceCache],
  ["Bridge token validation and failure response", testServerTokenValidation],
  ["words-only TSV export escaping", testEudicExportEscaping],
  ["Eudic token and word normalization", testEudicClientInputNormalization],
  ["Shanbay export response normalization", testShanbayExportNormalization],
  ["Shanbay token, blank word, and decoded arrays", testShanbayClientInputAndDecodedArrays],
];
for (const [name, test] of tests) {
  await test();
  console.log(`PASS  ${name}`);
}
console.log(`${tests.length}/${tests.length} runtime regression groups passed`);
