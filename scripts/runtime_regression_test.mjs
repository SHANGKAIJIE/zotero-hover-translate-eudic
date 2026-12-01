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

async function testZoteroNoteQueueAndCache() {
  const { addWordToNote, getWordsFromNote } = await loadTsModule(
    "src/modules/zoteroNote.ts",
    {
      "./lemmatize": "export function toLemma(word) { return word; }",
    },
  );
  const notes = new Map();
  let nextID = 1;
  let searches = 0;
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
}

async function testMaimemoQueueAndFailure() {
  const { MaimemoClient } = await loadTsModule("src/modules/maimemo.ts", {
    "../utils/prefs": "export function getPref() { return ''; }",
  });
  let content = "//";
  const posts = [];
  let failNext = false;
  globalThis.Zotero = {
    debug() {},
    HTTP: {
      async request(method, _url, options) {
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
}

async function testWordBoundaries() {
  const { wordAtOffset, wordRangeAtOffset } = await loadTsModule(
    "src/modules/util.ts",
  );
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

const tests = [
  ["Word boundary half-open ranges", testWordBoundaries],
  ["PDF concurrent page isolation", testPdfConcurrency],
  ["Local CSV queue/cache/external edit", testLocalWordbook],
  ["Zotero note queue/cache", testZoteroNoteQueueAndCache],
  ["Cloud surface-form contract", testCloudSurfaceFormContract],
  ["Maimemo queue/cache rollback", testMaimemoQueueAndFailure],
];
for (const [name, test] of tests) {
  await test();
  console.log(`PASS  ${name}`);
}
console.log(`${tests.length}/${tests.length} runtime regression groups passed`);
