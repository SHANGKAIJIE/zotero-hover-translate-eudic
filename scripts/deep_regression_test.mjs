import assert from "node:assert/strict";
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
        name: "deep-regression-stubs",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (Object.hasOwn(stubs, args.path)) {
              return { path: args.path, namespace: "hte-deep-stub" };
            }
            return undefined;
          });
          build.onLoad(
            { filter: /.*/, namespace: "hte-deep-stub" },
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

function emptyMemory() {
  return {
    version: 1,
    words: {},
    stats: {
      streak: 0,
      lastStudyDay: "",
      todayCount: 0,
      todayScores: { good: 0, hard: 0, again: 0 },
    },
  };
}

async function testFsrsInitialState() {
  const { grade, nextInterval, buildQueue, retrievability } = await loadTsModule("src/modules/recite.ts", {
    "../utils/prefs": "export function getPref() { return 0.9; }",
    "./reciteMemory": `
      export function initWordMemory() { return { s:0,d:5,r:0,lastReview:null,due:'',reps:0,lapses:0,state:'new',lastRating:null }; }
      export function loadMemory() { return {}; }
      export async function mutateMemory(fn) { fn({ words:{}, stats:{ streak:0,lastStudyDay:'',todayCount:0,todayScores:{good:0,hard:0,again:0} } }); }
      export function updateStreak() {}
      export function introducedTodayCount() { return 0; }
      export function localDate(d = new Date()) { return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
      export function addDays(date) { return date; }
      export function daysSince() { return 0; }
    `,
  });
  const prefs = { desiredRetention: 0.9 };
  const cases = [
    ["good", 2.3065],
    ["hard", 1.2931],
    ["again", 0.212],
  ];
  for (const [rating, expected] of cases) {
    const memory = emptyMemory();
    const result = await grade("newword", rating, memory, prefs);
    assert.equal(
      result.s,
      expected,
      `${rating} must use the FSRS initial stability directly`,
    );
    assert.equal(result.reps, 1);
  }
  assert.equal(nextInterval(Number.NaN, Number.NaN), 1);
  assert.equal(retrievability(Number.NaN, Number.NaN), 0);

  const broken = emptyMemory();
  broken.words.alpha = {
    s: Number.NaN, d: Number.NaN, r: Number.NaN, lastReview: null,
    due: "invalid", reps: Number.NaN, lapses: Number.NaN,
    state: "review", lastRating: "invalid",
  };
  const queue = buildQueue(
    [{ word: " Alpha ", phon: "", exp: "甲", src: "" }],
    broken,
    { sentenceSource: "dict", dailyNew: Number.NaN, dailyLimit: Number.NaN, order: "reviewFirst" },
  );
  assert.equal(queue.length, 1, "invalid due dates must not hide review cards");
  const repaired = await grade(" Alpha ", "good", broken, { desiredRetention: Number.NaN });
  assert(Number.isFinite(repaired.s) && Number.isFinite(repaired.d));
  assert(Number.isFinite(repaired.r));
  assert.equal(repaired.reps, 1);
  assert(/^\d{4}-\d{2}-\d{2}$/.test(repaired.due));
  assert(broken.words.alpha, "word keys must be trimmed and lowercased");
}

async function testMemoryTransactions() {
  const { setWordCtx, loadMemory, forgetWords, mutateMemory } = await loadTsModule(
    "src/modules/reciteMemory.ts",
    {
      "../utils/prefs": "export function getPref() { return ''; }",
    },
  );
  const file = {
    path: "C:\\test\\memory.json",
    content: "",
    existsValue: false,
    mtime: 0,
    exists() {
      return this.existsValue;
    },
    append() {},
    get lastModifiedTime() { return this.mtime; },
    get fileSize() { return Buffer.byteLength(this.content, "utf8"); },
  };
  let reads = 0;
  let writes = 0;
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
        await new Promise((r) => setTimeout(r, 4));
        return file.content;
      },
      async putContentsAsync(_file, content) {
        writes++;
        await new Promise((r) => setTimeout(r, 4));
        file.content = content;
        file.existsValue = true;
        file.mtime++;
      },
    },
    debug() {},
  };
  await Promise.all([
    setWordCtx("alpha", "Alpha sentence", "alpha"),
    setWordCtx("beta", "Beta sentence", "beta"),
  ]);
  const memory = await loadMemory();
  assert.deepEqual(Object.keys(memory.words).sort(), ["alpha", "beta"]);
  assert.equal(memory.words.alpha.ctx, "Alpha sentence");
  assert.equal(memory.words.beta.ctx, "Beta sentence");
  assert.equal(reads, 0, "memory writes should keep the snapshot cache warm");

  memory.words.alpha.ctx = "UI-only mutation";
  const reloaded = await loadMemory();
  assert.equal(reloaded.words.alpha.ctx, "Alpha sentence", "loadMemory must return an isolated copy");

  const beforeForget = writes;
  await forgetWords(["alpha", " BETA ", "missing"]);
  assert.equal(writes, beforeForget + 1, "batch forget must write once");
  assert.deepEqual(Object.keys((await loadMemory()).words), []);
  await forgetWords(["missing"]);
  assert.equal(writes, beforeForget + 1, "missing memories must not write");

  file.content = "{broken-json";
  file.mtime++;
  assert.deepEqual((await loadMemory()).words, {}, "UI may show an empty state for damaged JSON");
  await assert.rejects(() => mutateMemory(() => true), /JSON|Unexpected|position|property/i);
  assert.equal(file.content, "{broken-json", "a damaged memory file must never be overwritten by a transaction");
  assert.equal(writes, beforeForget + 1);
}

async function testLocalMultilineCsv() {
  const {
    getWords,
    addWord,
    updateWordByIndex,
    deleteWordByIndex,
    deleteWordsByIndexes,
    retryFailedLocalWords,
  } = await loadTsModule("src/modules/localWordbook.ts", {
    "../utils/prefs": "export function getPref() { return ''; }",
    "./zoteroNote":
      "export async function translateWordStandalone(word) { return globalThis.__hteTranslateLocal(word); }",
  });
  const file = {
    content:
      '\uFEFFword,phon,exp,add_time,status,tries,src\nmultiline,,"第一行\n第二行",2026-01-01,,,\n',
    existsValue: true,
    mtime: 1,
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
  let writes = 0;
  let failReads = false;
  globalThis.Zotero = {
    File: {
      async getContentsAsync() {
        if (failReads) throw new Error("temporary read failure");
        return file.content;
      },
      async putContentsAsync(_file, content) {
        writes++;
        file.content = content;
        file.existsValue = true;
        file.mtime++;
      },
    },
    debug() {},
  };
  let rows = await getWords();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].exp, "第一行 第二行");
  assert.equal(await addWord({ word: "beta", exp: "测试" }), true);
  rows = await getWords();
  assert.deepEqual(
    rows.map((r) => r.word),
    ["multiline", "beta"],
  );
  assert.equal(rows[0].exp, "第一行 第二行");
  assert.equal(await deleteWordByIndex(0), true);
  assert.deepEqual(
    (await getWords()).map((r) => r.word),
    ["beta"],
  );

  file.content = 'legacy,,"旧词",2026-01-01,,,\n';
  file.mtime++;
  rows = await getWords();
  assert.equal(rows.length, 1, "headerless legacy CSV must remain readable");
  assert.equal(rows[0].word, "legacy");

  file.content =
    "\uFEFFword,phon,exp,add_time,status,tries,src\na,,A,t,,,\nb,,B,t,,,\nc,,C,t,,,\n";
  file.mtime++;
  assert.equal((await getWords()).length, 3);
  assert.equal(
    await deleteWordsByIndexes([0, 0, 2]),
    true,
    "bulk delete must accept duplicate indexes safely",
  );
  assert.deepEqual(
    (await getWords()).map((r) => r.word),
    ["b"],
  );

  const beforeNoOp = writes;
  assert.equal(
    await updateWordByIndex(0, { word: "b", phon: "", exp: "B", src: "" }),
    true,
  );
  assert.equal(writes, beforeNoOp, "an unchanged panel edit must not rewrite CSV");

  file.content =
    '\uFEFFword,phon,exp,add_time,status,tries,src\noffline,,,t,failed,1,\n';
  file.mtime++;
  assert.equal((await getWords()).length, 1);
  assert.equal(
    await addWord({ word: "offline", phon: "/recovered/", exp: "恢复" }),
    true,
  );
  rows = await getWords();
  assert.equal(rows[0].exp, "恢复");
  assert.equal(rows[0].status, "");
  assert.equal(rows[0].tries, 0);

  const preserved = file.content;
  failReads = true;
  file.mtime++;
  assert.equal(
    await addWord({ word: "must-not-overwrite", exp: "危险" }),
    false,
    "an unreadable existing CSV must not be treated as a new file",
  );
  failReads = false;
  assert.equal(file.content, preserved);

  file.content =
    '\uFEFFword,phon,exp,add_time,status,tries,src\nalpha,,,t,failed,1,\nbeta,,,t,failed,1,\ngamma,,,t,,0,\n';
  file.mtime++;
  let injectedExternal = false;
  globalThis.__hteTranslateLocal = async (word) => {
    if (word === "alpha" && !injectedExternal) {
      injectedExternal = true;
      file.content += "external,,外部编辑,t,,,\n";
      file.mtime++;
    }
    if (word === "beta") return { ok: false, result: "", phon: "" };
    return { ok: true, result: `释义-${word}`, phon: `/${word}/` };
  };
  const beforeRetry = writes;
  assert.equal(await retryFailedLocalWords(), 2);
  assert.equal(writes, beforeRetry + 1, "all retries must share one CSV write");
  rows = await getWords();
  assert.equal(rows.find((r) => r.word === "alpha").exp, "释义-alpha");
  assert.equal(rows.find((r) => r.word === "gamma").exp, "释义-gamma");
  assert.equal(rows.find((r) => r.word === "beta").tries, 2);
  assert.equal(
    rows.find((r) => r.word === "external").exp,
    "外部编辑",
    "batch retry must preserve external edits made during translation",
  );
  const betaIndex = rows.findIndex((r) => r.word === "beta");
  assert.equal(
    await updateWordByIndex(betaIndex, { exp: "人工补全" }),
    true,
  );
  rows = await getWords();
  assert.equal(rows[betaIndex].status, "");
  assert.equal(
    rows[betaIndex].tries,
    0,
    "manual recovery must remove the entry from future automatic retries",
  );
}

async function testPopupRequestState() {
  const { finishPopupRequest } = await loadTsModule(
    "src/modules/popupRequestState.ts",
  );
  const popup = {
    __hteTranslating: true,
    __htePending: { word: "new", range: "new-range" },
  };
  const pending = finishPopupRequest(popup, "old");
  assert.equal(
    popup.__hteTranslating,
    false,
    "stale completion must release the translating lock",
  );
  assert.equal(pending.word, "new", "pending new word must be returned");
  assert.equal(
    popup.__htePending,
    null,
    "consumed pending work must not run twice",
  );
  popup.__htePending = { word: "same" };
  assert.equal(
    finishPopupRequest(popup, "same"),
    null,
    "same-word pending work is redundant",
  );
  assert.equal(popup.__htePending, null);
}

async function testTerminologyQueueAndMultiline() {
  const { addTerm, getTerms } = await loadTsModule(
    "src/modules/terminology.ts",
    {
      "../utils/prefs": "export function getPref() { return ''; }",
      "./zoteroNote": `
      export function buildSourceLink() { return ''; }
      export function readNoteAttr() { return ''; }
      export function noteVisibleLines() { return []; }
      export function noteMarkedWord() { return ''; }
      export function noteFirstVisibleWord() { return ''; }
      export function noteDecodeHtmlDeep(s) { return s || ''; }
    `,
    },
  );
  const file = {
    content: "",
    existsValue: false,
    exists() {
      return this.existsValue;
    },
    append() {},
  };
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
        await new Promise((r) => setTimeout(r, 3));
        return file.content;
      },
      async putContentsAsync(_file, content) {
        await new Promise((r) => setTimeout(r, 3));
        file.content = content;
        file.existsValue = true;
      },
    },
    debug() {},
  };
  await Promise.all([
    addTerm({ term: "alpha", exp: "甲" }),
    addTerm({ term: "beta", exp: "乙" }),
    addTerm({ term: "gamma", exp: "丙" }),
  ]);
  assert.deepEqual(
    (await getTerms()).map((r) => r.term),
    ["alpha", "beta", "gamma"],
  );

  file.content =
    '\uFEFFterm,abbr,exp,add_time,status,tries,src\nmultiline,ML,"第一行\n第二行",2026-01-01,,,\n';
  const rows = await getTerms();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].exp, "第一行\n第二行");
}

async function testExportKeepsPreviousFile() {
  const { exportWordEntries } = await loadTsModule(
    "src/modules/eudicExport.ts",
    {
      "./eudic": "export class EudicClient {}",
    },
  );
  const outFile = {
    leafName: "book.csv",
    path: "C:\\test\\book.csv",
    originalContent: "previous export",
    removeCount: 0,
    exists() {
      return true;
    },
    remove() {
      this.removeCount++;
      this.originalContent = "";
    },
  };
  let firstWrite = true;
  let fallbackContent = "";
  globalThis.Zotero = {
    File: {
      async putContentsAsync(file, content) {
        if (firstWrite) {
          firstWrite = false;
          throw new Error("locked");
        }
        fallbackContent = content;
      },
    },
    debug() {},
  };
  await exportWordEntries(
    [{ word: "alpha", phon: "", exp: "甲", add_time: "" }],
    "csv",
    { outFile },
  );
  assert.equal(
    outFile.removeCount,
    0,
    "export must not delete the old file first",
  );
  assert.equal(outFile.originalContent, "previous export");
  assert.match(outFile.leafName, /^book-\d+\.csv$/);
  assert.match(fallbackContent, /alpha/);
}

async function testSelectionObserverLifecycle() {
  const { registerSelectionButton, unregisterSelectionButton } =
    await loadTsModule("src/modules/selectionButton.ts", {
      "./lemmatize": "export function toLemma(w) { return w; }",
      "./eudic":
        "export function createEudicClientFromPrefs() { return null; }",
      "./maimemo":
        "export function createMaimemoClientFromPrefs() { return null; }",
      "./shanbay":
        "export function createShanbayClientFromPrefs() { return null; }",
      "./localWordbook": "export async function addWord() { return true; }",
      "./addWordShortcut": "export function setActiveAddBtn() {}",
      "./hoverTranslate":
        "export async function fetchDictResult() { return {}; } export function extractPhonetic() { return ''; } export function stripAudioText(s) { return s; } export async function addWordToEudic() { return true; }",
      "./terminology":
        "export function suggestAbbr() { return ''; } export async function addTermToTerminology() { return true; }",
      "./annotationSync":
        "export async function syncTermAnnotation() { return true; }",
      "./zoteroNote": "export function buildSourceLink() { return ''; }",
      "./wordbookPanel":
        "export async function loadWords() { return { words:[] }; } export function refreshAllPanels() {}",
      "./wordbookStorage":
        "export function hasWordbookStorage() { return false; }",
      "./termDialogStyle": "export function injectTermDialogStyle() {}",
    });
  const observers = new Map();
  let readerRegistrations = 0;
  let readerUnregistrations = 0;
  const prefs = { enableEudicSync: false, enableTerminology: false };
  globalThis.Zotero = {
    Prefs: {
      get(key) {
        return prefs[key.split(".").pop()];
      },
      registerObserver(key, handler) {
        const symbol = Symbol(key);
        observers.set(symbol, handler);
        return symbol;
      },
      unregisterObserver(symbol) {
        observers.delete(symbol);
      },
    },
    Reader: {
      registerEventListener() {
        readerRegistrations++;
      },
      unregisterEventListener() {
        readerUnregistrations++;
      },
    },
  };
  registerSelectionButton();
  assert.equal(observers.size, 2);
  assert.equal(readerRegistrations, 0);
  prefs.enableTerminology = true;
  [...observers.values()].forEach((handler) => handler(true));
  assert.equal(readerRegistrations, 1);
  registerSelectionButton();
  assert.equal(
    observers.size,
    2,
    "repeated setup must not duplicate pref observers",
  );
  assert.equal(readerRegistrations, 1);
  unregisterSelectionButton();
  assert.equal(
    observers.size,
    0,
    "shutdown must unregister both pref observers",
  );
  assert.equal(readerUnregistrations, 1);
  unregisterSelectionButton();
  assert.equal(readerUnregistrations, 1);
}

async function testSelectionAddWordShortcut() {
  const mod = await loadTsModule("src/modules/addWordShortcut.ts");
  assert.equal(mod.parseKeybinding("Hyper+A"), null);
  assert.equal(mod.parseKeybinding("ctrl"), null);
  assert.equal(mod.parseKeybinding("Control+A")?.ctrl, true);
  const prefs = { addWordShortcut: "A" };
  globalThis.Zotero = {
    Prefs: {
      get(key) {
        return prefs[key.split(".").pop()];
      },
    },
  };
  const handlers = [];
  const appWin = {};
  const rawKeyWin = { parent: appWin };
  const keyWin = {
    wrappedJSObject: rawKeyWin,
    parent: appWin,
    addEventListener(type, handler) {
      if (type === "keydown") handlers.push(handler);
    },
    removeEventListener() {},
  };
  const uninstall = mod.installAddWordShortcut(keyWin);
  let clicks = 0;
  const btn = {
    isConnected: false,
    ownerDocument: { defaultView: keyWin },
    click() {
      clicks++;
    },
  };
  mod.setActiveAddBtn(btn);
  const event = {
    key: "a",
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    target: null,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {},
  };
  handlers[0](event);
  assert.equal(clicks, 0, "a detached button must not be clicked");
  assert.equal(event.prevented, undefined);
  // Late attach: the handler re-checks isConnected on every key press, so a
  // button that becomes attached after registration is still clickable.
  btn.isConnected = true;
  handlers[0](event);
  assert.equal(
    clicks,
    1,
    "a selection button attached after registration must be shortcut-clickable",
  );
  assert.equal(event.prevented, true);
  // Zotero dispatches selection events through wrappedJSObject. The button's
  // raw content window and the listener's chrome wrapper can represent the
  // same native window while failing a raw === comparison.
  btn.ownerDocument = { defaultView: rawKeyWin };
  handlers[0]({ ...event, prevented: undefined });
  assert.equal(
    clicks,
    2,
    "chrome/content wrappers of the same Reader window must be equivalent",
  );
  // The selection popup and the key listener can also be in different frames
  // of the same Reader, so normalize every step of the parent chain.
  btn.ownerDocument = { defaultView: { parent: rawKeyWin } };
  handlers[0]({ ...event, prevented: undefined });
  assert.equal(
    clicks,
    3,
    "a selection popup in the same Reader hierarchy must be shortcut-clickable",
  );
  // Reader tabs can share the same top-level Zotero window. Their popup
  // hierarchies must nevertheless remain isolated from one another.
  const otherReaderWin = { parent: appWin };
  btn.ownerDocument = { defaultView: { parent: otherReaderWin } };
  handlers[0]({ ...event, prevented: undefined });
  assert.equal(clicks, 3, "another Reader's active button must not be clicked");
  btn.ownerDocument = { defaultView: keyWin };
  handlers[0]({
    ...event,
    prevented: undefined,
    target: { nodeType: 1, closest: () => ({ contenteditable: "plaintext-only" }) },
  });
  assert.equal(clicks, 3, "editable plaintext-only targets must suppress shortcuts");
  mod.setActiveAddBtn(null);
  handlers[0](event);
  assert.equal(clicks, 3, "cleared active button must not receive a shortcut");
  uninstall();
  delete globalThis.Zotero;
}

async function testAudioLifecycleAndFailure() {
  const { playAudio, stopAudio, installPronunciationShortcut, setActivePron, buildTtsFallbackUrls } =
    await loadTsModule("src/modules/pronunciation.ts");
  assert.deepEqual(buildTtsFallbackUrls("   "), []);
  let mode = "resolve";
  const audios = [];
  const makeAudio = () => {
    let resolvePlay;
    const audio = {
      src: "",
      style: {},
      playbackRate: 1,
      onerror: null,
      onabort: null,
      onended: null,
      parentNode: null,
      pause() {
        this.paused = true;
      },
      play() {
        this.paused = false;
        if (mode === "reject") return Promise.reject(new Error("rejected"));
        if (mode === "pending")
          return new Promise((r) => {
            resolvePlay = r;
          });
        return Promise.resolve();
      },
      resolvePlay: () => resolvePlay?.(),
    };
    audios.push(audio);
    return audio;
  };
  const win = {
    document: {
      head: {
        append(node) {
          node.parentNode = { removeChild() {} };
        },
      },
      documentElement: {
        append(node) {
          node.parentNode = { removeChild() {} };
        },
      },
      body: {
        append(node) {
          node.parentNode = { removeChild() {} };
        },
      },
      createElement(tag) {
        return tag === "audio" ? makeAudio() : { style: {}, append() {} };
      },
    },
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  const events = [];
  let failures = 0;
  mode = "resolve";
  playAudio(
    ["https://example.test/normal"],
    win,
    undefined,
    (playing) => events.push(playing),
    1,
    () => {
      failures++;
    },
  );
  await tick();
  assert.deepEqual(events, [true]);
  audios.at(-1).onended();
  assert.deepEqual(events, [true, false]);
  assert.equal(
    failures,
    0,
    "normal ended must not invoke the failure fallback",
  );

  mode = "reject";
  playAudio(["https://example.test/fail"], win, undefined, undefined, 1, () => {
    failures++;
  });
  await tick();
  assert.equal(
    failures,
    1,
    "all rejected sources must invoke failure exactly once",
  );

  mode = "pending";
  const oldEvents = [];
  playAudio(["https://example.test/old"], win, undefined, (playing) =>
    oldEvents.push(playing),
  );
  mode = "resolve";
  playAudio(["https://example.test/new"], undefined, win);
  audios.at(-2).resolvePlay();
  await tick();
  assert.deepEqual(
    oldEvents,
    [false],
    "stale play() resolution must not revive old audio",
  );
  stopAudio();

  const beforeReplay = audios.length;
  playAudio(["https://example.test/normal"], win, undefined, undefined, 10);
  assert.equal(audios.length, beforeReplay + 1, "stopAudio must reset same-URL debounce");
  assert.equal(audios.at(-1).playbackRate, 2, "playback rate must be bounded");
  await tick();
  stopAudio();

  const shortcutPrefs = { pronunciationShortcut: "A", addWordShortcut: "A" };
  globalThis.Zotero = {
    Prefs: {
      get(key) {
        return shortcutPrefs[key.split(".").pop()];
      },
    },
  };
  let keyHandler;
  const keyWin = {
    addEventListener(type, handler) {
      if (type === "keydown") keyHandler = handler;
    },
    removeEventListener() {},
  };
  setActivePron({ audioUrls: ["https://example.test/a"], win: keyWin });
  const uninstall = installPronunciationShortcut(keyWin);
  let prevented = false;
  keyHandler({
    key: "a",
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    target: null,
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {},
  });
  assert.equal(
    prevented,
    false,
    "pronunciation must not run when add-word owns the same shortcut",
  );
  uninstall();
  setActivePron(null);
}

async function testSpatialIndexEquivalence() {
  const {
    buildPageBundle,
    closestAnchorIndex,
    contextAroundWord,
    hasCharAtPoint,
    wordContainingAnchor,
    rectsDist,
  } = await loadTsModule("src/locate/page-bundle.ts");
  const { maxRowHeight, snapToTextRow } = await loadTsModule(
    "src/locate/word-locator.ts",
  );
  let seed = 0x5eed;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const chars = [];
  for (let i = 0; i < 900; i++) {
    const x = (i % 30) * 17 + random() * 3;
    const y = Math.floor(i / 30) * 19 + random() * 2;
    const w = 7 + random() * 6;
    const h = 9 + random() * 5;
    chars.push({
      c: "x",
      offset: i,
      rect: [x, y, x + w, y + h],
      baseline: y,
      fontSize: h,
      rotation: 0,
      spaceAfter: true,
      lineBreakAfter: i % 30 === 29,
      wordBreakAfter: true,
    });
  }
  // 超大 rect 走 overflow，也必须参与精确最近邻和覆盖判断。
  chars.push({
    c: "H",
    offset: 900,
    rect: [1200, 1200, 1500, 1500],
    baseline: 1200,
    fontSize: 300,
    rotation: 0,
    spaceAfter: false,
    lineBreakAfter: false,
    wordBreakAfter: true,
  });
  const bundle = buildPageBundle(0, chars, [0, 0, 600, 800]);
  assert(bundle);
  assert.ok(bundle.words.every((word, index) => word.wordIndex === index));
  assert.ok(
    bundle.wordRows.every(
      (row, index, rows) =>
        index === 0 ||
        rows[index - 1].cy < row.cy ||
        (rows[index - 1].cy === row.cy &&
          rows[index - 1].wordIndex <= row.wordIndex),
    ),
    "word rows must be ordered by center Y then stable word index",
  );
  const contextWord = bundle.words[Math.floor(bundle.words.length / 2)];
  const originalIndexOf = bundle.words.indexOf;
  bundle.words.indexOf = () => {
    throw new Error("wordIndex lookup must not scan the page");
  };
  assert.deepEqual(contextAroundWord(bundle, contextWord, 2), {
    before: `${bundle.words[contextWord.wordIndex - 2].text} ${
      bundle.words[contextWord.wordIndex - 1].text
    }`.toLowerCase(),
    after: `${bundle.words[contextWord.wordIndex + 1].text} ${
      bundle.words[contextWord.wordIndex + 2].text
    }`.toLowerCase(),
  });
  bundle.words.indexOf = originalIndexOf;
  assert.equal(
    wordContainingAnchor(bundle, contextWord.startAnchor),
    contextWord,
    "wordContainingAnchor must use the ordered word ranges",
  );
  assert.equal(wordContainingAnchor(bundle, -1), null);
  assert.equal(wordContainingAnchor(bundle, bundle.anchors.length), null);

  const fontBundle = buildPageBundle(0, [
    { c: "A", offset: 0, rect: [0, 0, 10, 10], fontSize: 10, wordBreakAfter: false },
    { c: "B", offset: 1, rect: [10.7, 0, 11, 10], fontSize: 1, wordBreakAfter: true },
  ], [0, 0, 20, 20]);
  assert(fontBundle);
  const mixedFontPoint = [11.2, 5, 11.2, 5];
  assert(
    rectsDist(fontBundle.chars[1].rect, mixedFontPoint) <
      rectsDist(fontBundle.chars[0].rect, mixedFontPoint),
    "fixture must make the wrong raw-rect neighbor closer",
  );
  assert.equal(
    hasCharAtPoint(fontBundle, 11.2, 5),
    true,
    "expanded hit rects, not the nearest raw rect, decide gap coverage",
  );

  for (let i = 0; i < 500; i++) {
    const point = { x: random() * 1800 - 150, y: random() * 1800 - 150 };
    let expectedRow = null;
    let rowDistance = Infinity;
    const rowHeights = [];
    for (const word of bundle.words) {
      const cy = (word.rect[1] + word.rect[3]) / 2;
      const height = Math.max(1, word.rect[3] - word.rect[1]);
      const distance = Math.abs(point.y - cy);
      if (distance < rowDistance) {
        rowDistance = distance;
        expectedRow = { cy, height };
      }
      if (distance <= 80) rowHeights.push(height);
    }
    rowHeights.sort((a, b) => a - b);
    assert.deepEqual(
      snapToTextRow(bundle, point.y),
      expectedRow,
      `row snap mismatch at y=${point.y}`,
    );
    assert.equal(
      maxRowHeight(bundle, point.y),
      rowHeights.length ? rowHeights[Math.floor(rowHeights.length / 2)] : 16,
      `row height mismatch at y=${point.y}`,
    );
    let expected = null;
    let best = Infinity;
    bundle.anchors.forEach((a, index) => {
      const d = rectsDist(
        [a.x, a.y, a.x + a.width, a.y + a.height],
        [point.x, point.y, point.x, point.y],
      );
      if (d < best) {
        best = d;
        expected = index;
      }
    });
    assert.equal(
      closestAnchorIndex(bundle, point),
      expected,
      `nearest anchor mismatch at ${point.x},${point.y}`,
    );
    const oldGap = !bundle.chars.some((ch) => {
      const r = ch.rect;
      const tol = Math.max(1, ch.fontSize || r[3] - r[1]) * 0.15;
      return (
        point.x >= r[0] - tol &&
        point.x <= r[2] + tol &&
        point.y >= r[1] - tol &&
        point.y <= r[3] + tol
      );
    });
    assert.equal(
      hasCharAtPoint(bundle, point.x, point.y),
      !oldGap,
      `gap mismatch at ${point.x},${point.y}`,
    );
  }
}

async function testAsyncPageBundleEquivalence() {
  const {
    buildPageBundle,
    buildPageBundleAsync,
    closestAnchorIndex,
    hasCharAtPoint,
  } = await loadTsModule("src/locate/page-bundle.ts");
  const chars = [];
  for (let i = 0; i < 600; i++) {
    const x = (i % 30) * 12;
    const y = Math.floor(i / 30) * 16;
    chars.push({
      c: i % 113 === 0 ? "\ufb01" : "x",
      offset: i,
      rect: [x, y, x + 8, y + 10],
      inlineRect: [x, y, x + 8, y + 10],
      baseline: y,
      fontSize: 10,
      rotation: 0,
      spaceAfter: i % 5 === 4,
      lineBreakAfter: i % 30 === 29,
      wordBreakAfter: i % 6 === 5,
      paragraphBreakAfter: false,
      ignorable: i % 101 === 0,
    });
  }
  const sync = buildPageBundle(0, chars, [0, 0, 600, 800]);
  let yields = 0;
  const asyncBundle = await buildPageBundleAsync(0, chars, [0, 0, 600, 800], {
    quantumBudget: 1,
    yieldControl: async () => {
      yields++;
    },
  });
  assert.deepEqual(
    asyncBundle,
    sync,
    "cooperative construction must preserve the exact page model",
  );
  assert.ok(
    yields >= 5,
    "large text, word and spatial-index phases must all yield cooperatively",
  );
  const reversed = buildPageBundle(
    1,
    chars.slice(0, 300).reverse(),
    [0, 0, 600, 800],
  );
  assert.ok(
    reversed.chars.every(
      (ch, i, all) => i === 0 || all[i - 1].offset <= ch.offset,
    ),
    "the rare out-of-order input must still be sorted by offset",
  );
  for (const point of [
    { x: 15, y: 20 },
    { x: 150, y: 90 },
    { x: 500, y: 500 },
  ]) {
    assert.equal(
      closestAnchorIndex(asyncBundle, point),
      closestAnchorIndex(sync, point),
    );
    assert.equal(
      hasCharAtPoint(asyncBundle, point.x, point.y),
      hasCharAtPoint(sync, point.x, point.y),
    );
  }
}

async function testMultiWindowRateLimit() {
  const { createRateLimiter } = await loadTsModule("src/modules/rateLimit.ts");
  let now = 100000;
  const waits = [];
  const wait = createRateLimiter(
    [
      { windowMs: 1000, max: 2 },
      { windowMs: 10000, max: 2 },
    ],
    {
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    },
  );
  await wait();
  await wait();
  now = 101100; // 短窗口已过期，长窗口仍必须保留两次请求。
  await wait();
  assert.deepEqual(waits, [9000]);
  assert.equal(now, 110100);
}

async function testPageBundleRetry() {
  globalThis.__hteTestPageCalls = 0;
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const mod = await loadTsModule("src/locate/page-bundle.ts", {
      "./pdf-access": `export async function fetchPageDataCompact() {
        globalThis.__hteTestPageCalls++;
        if (globalThis.__hteTestPageCalls === 1) return null;
        return { viewBox: [0,0,100,100], chars: [{ c: 'a', rect: [0,0,10,10], inlineRect: [0,0,10,10], origin: [0,0], fontName: 'f', fontSize: 10, wordBreakAfter: true }] };
      }
      export function rawCharToWordChar(raw, i) { return { ...raw, offset: i }; }`,
    });
    const reader = {};
    const win = {};
    const failed = mod.getPageBundle(reader, win, 0);
    assert.strictEqual(
      mod.getPageBundle(reader, win, 0),
      failed,
      "concurrent callers must share the in-flight page request",
    );
    assert.equal(await failed, null);
    assert.strictEqual(
      mod.getPageBundle(reader, win, 0),
      failed,
      "failure backoff must reuse the settled null instead of refetching",
    );
    assert.equal(globalThis.__hteTestPageCalls, 1);

    now += mod.PAGE_BUNDLE_FAILURE_RETRY_MS + 1;
    const readyPromise = mod.getPageBundle(reader, win, 0);
    assert.notStrictEqual(
      readyPromise,
      failed,
      "an expired failure must become retryable",
    );
    const ready = await readyPromise;
    assert.equal(ready.pageText, "a");
    assert.equal(globalThis.__hteTestPageCalls, 2);
    assert.strictEqual(
      mod.getPageBundle(reader, win, 0),
      readyPromise,
      "successful pages remain cached",
    );
    assert.equal(await readyPromise, ready);
    assert.equal(globalThis.__hteTestPageCalls, 2);
  } finally {
    Date.now = realNow;
    delete globalThis.__hteTestPageCalls;
  }
}

async function testZoteroNoteReadWriteQueue() {
  const mod = await loadTsModule("src/modules/zoteroNote.ts", {
    "./lemmatize": "export function toLemma(w) { return w.toLowerCase(); }",
  });
  let nextID = 1;
  let createCount = 0;
  const items = new Map();
  globalThis.Zotero = {
    Libraries: { userLibraryID: 1 },
    Prefs: {
      get() {
        return "";
      },
    },
    Notifier: { async notify() {} },
    debug() {},
    Items: {
      get(id) {
        return items.get(Number(id)) || false;
      },
      async search() {
        return [...items.values()];
      },
    },
    Search: class {
      addCondition() {}
      async search() {
        return [...items.keys()];
      }
    },
    Item: class {
      constructor() {
        this.id = null;
        this.title = "";
        this.html = "";
        this.tags = [];
        this.libraryID = 1;
        this.parentItem = false;
      }
      isNote() {
        return true;
      }
      setField(key, value) {
        if (key === "title") this.title = value;
      }
      getField(key) {
        return key === "title" ? this.title : "";
      }
      getNoteTitle() {
        return this.title;
      }
      setNote(value) {
        this.html = value;
        this.title = value.match(/<h1>([\s\S]*?)<\/h1>/i)?.[1] || this.title;
      }
      getNote() {
        return this.html;
      }
      addTag(tag) {
        this.tags.push({ tag });
      }
      getTags() {
        return this.tags;
      }
      async reload() {}
      async saveTx() {
        await new Promise((r) => setTimeout(r, 3));
        if (!this.id) {
          this.id = nextID++;
          createCount++;
        }
        items.set(this.id, this);
      }
      async eraseTx() {
        items.delete(this.id);
      }
    },
  };
  await Promise.all([
    mod.createNoteWordbook("生词本"),
    mod.addWordToNote({ title: "生词本", word: "Alpha", exp: "甲" }),
  ]);
  const words = await mod.getWordsFromNote("生词本");
  assert.equal(
    createCount,
    1,
    "concurrent create/add must not create duplicate notes",
  );
  assert.equal(
    words.length,
    1,
    "a read queued behind an add must observe the committed entry",
  );
  assert.equal(words[0].word, "Alpha");
  delete globalThis.Zotero;
}

async function testMaimemoReadWriteQueue() {
  const { MaimemoClient } = await loadTsModule("src/modules/maimemo.ts", {
    "../utils/prefs": "export function getPref() { return ''; }",
  });
  let serverContent = "//";
  let holdNextGet = false;
  globalThis.Zotero = {
    debug() {},
    HTTP: {
      async request(method, _url, options) {
        const body = options?.body ? JSON.parse(options.body) : null;
        if (method === "POST") {
          serverContent = body.notepad.content;
          return {
            status: 200,
            responseText: JSON.stringify({ success: true }),
          };
        }
        const snapshot = serverContent;
        if (holdNextGet) {
          holdNextGet = false;
          await new Promise((r) => setTimeout(r, 10));
        }
        return {
          status: 200,
          responseText: JSON.stringify({
            success: true,
            data: {
              notepad: {
                content: snapshot,
                status: "PUBLISHED",
                title: "book",
                brief: "",
                tags: [],
              },
            },
          }),
        };
      },
    },
  };
  const client = new MaimemoClient("token");
  assert.equal((await client.addWord("alpha", "book")).success, true);
  holdNextGet = true;
  await Promise.all([client.getWords("book"), client.addWord("beta", "book")]);
  assert.equal((await client.addWord("gamma", "book")).success, true);
  assert.deepEqual(
    serverContent.split("\n").slice(1),
    ["alpha", "beta", "gamma"],
    "a stale refresh must not overwrite a newer append cache",
  );
  delete globalThis.Zotero;
}

async function testLemmaPrototypeKeys() {
  const { toLemma, isInflected } = await loadTsModule(
    "src/modules/lemmatize.ts",
  );
  for (const word of ["constructor", "toString", "valueOf", "__proto__"]) {
    assert.equal(
      toLemma(word),
      word.toLowerCase(),
      `${word} must not hit Object.prototype`,
    );
    assert.equal(isInflected(word), false);
  }
  assert.equal(toLemma("MODELS"), "MODEL");
  assert.equal(toLemma("children"), "child");
}

async function testShanbayInvalidTrieInput() {
  const { shanbayDecode } = await loadTsModule(
    "src/modules/shanbayDecode.ts",
  );
  assert.equal(shanbayDecode("   "), "");
  assert.throws(
    () => shanbayDecode("AAAA!"),
    /Invalid Shanbay Trie payload/,
    "an unknown Trie character must fail instead of spinning forever",
  );
}

async function testCompoundNonContiguousOffsets() {
  const { locateWordOnPage } = await loadTsModule(
    "src/locate/word-locator.ts",
    {
      "./page-bundle": `
        export function contextAroundWord() { throw new Error('unused'); }
        export function fullAnchorRect() { throw new Error('unused'); }
        export function getClosestWord() { throw new Error('unused'); }
        export function getPageBundle() { throw new Error('unused'); }
        export function hasCharAtPoint() { return true; }
        export function normalizeWord(value) { return value; }
        export function rectsDist() { throw new Error('unused'); }
        export function rectsForAnchors() { return []; }
      `,
      "./sentence-locator":
        "export function sentenceAtPoint() { throw new Error('unused'); }",
      "../modules/util":
        "export function expandLigatures(value) { return value; }",
    },
  );
  const text = "geometry-limited";
  const chars = [...text].map((c, i) => ({
    c,
    offset: i < 8 ? 10 + i : i === 8 ? 20 : 30 + i - 9,
  }));
  const anchors = chars.map((ch, i) => ({
    charIndex: ch.offset,
    x: i * 10,
    y: 0,
    width: 10,
    height: 10,
  }));
  const word = {
    text,
    startAnchor: 0,
    endAnchor: anchors.length - 1,
    rect: [0, 0, 160, 10],
    wordIndex: 0,
  };
  const bundle = {
    chars,
    anchors,
    words: [word],
    viewBox: [0, 0, 1000, 1000],
  };
  const located = locateWordOnPage(bundle, "geometry", {}, {}, 25);
  assert.equal(located?.word, "geometry");
  assert.equal(
    located?.chars.map((ch) => ch.c).join(""),
    "geometry",
    "anchor.charIndex is a source offset, not a compacted array index",
  );
  const second = locateWordOnPage(bundle, "limited", {}, {}, 145);
  assert.equal(second?.word, "limited", "cached word index must preserve compound segment lookup");
  assert.equal(second?.chars.map((ch) => ch.c).join(""), "limited");
}

async function testSentenceSplitterBoundaries() {
  const { splitSentences } = await loadTsModule("src/locate/sentence-splitter.ts");
  const cases = [
    ['He said "Hello." Next sentence.', ['He said "Hello."', 'Next sentence.']],
    ["Really?! Yes.", ["Really?!", "Yes."]],
    ["Fig. 1 shows the result. Next sentence.", ["Fig. 1 shows the result.", "Next sentence."]],
    ["Value 3.14 is stable. Next sentence.", ["Value 3.14 is stable.", "Next sentence."]],
    ['"U.S.A." results differ. Next sentence.', ['"U.S.A." results differ.', 'Next sentence.']],
    ["E. coli grows. Next sentence.", ["E. coli grows.", "Next sentence."]],
  ];
  for (const [text, expected] of cases) {
    const spans = splitSentences(text);
    assert.deepEqual(spans.map((span) => span.text), expected);
    for (const span of spans) {
      assert.equal(text.slice(span.start, span.end), span.text, "span offsets must round-trip");
    }
  }
  const custom = splitSentences("var. Next sentence.", { exceptions: ["VAR"] });
  assert.deepEqual(custom.map((span) => span.text), ["var. Next sentence."]);
}

async function testSentenceAnchorBinarySearch() {
  const { sentenceSegmentsForPage, sentenceAtPoint } = await loadTsModule(
    "src/locate/sentence-locator.ts",
    {
      "./page-bundle": `
        export function closestAnchorIndex() { return globalThis.__hteSentenceAnchor; }
        export function getPageBundle() { throw new Error('unused'); }
        export function rectsForAnchors() { return [[0, 0, 1, 1]]; }
      `,
    },
  );
  const pageText = "One. \n\n Two. Three!";
  const anchors = [...pageText].map((_, index) => ({
    startOffset: index, endOffset: index + 1,
    x: index * 2, y: 0, width: 1, height: 10,
    lineBreakAfter: false, paragraphBreakAfter: false, wordBreakAfter: false,
  }));
  const bundle = { pageText, anchors, words: [] };
  const segments = sentenceSegmentsForPage(bundle);
  assert(segments.length >= 3);
  for (let anchorIndex = 0; anchorIndex < anchors.length; anchorIndex++) {
    const expected = segments.find((entry) =>
      anchorIndex >= entry.startAnchor && anchorIndex <= entry.endAnchor
    ) ?? segments.reduce((best, entry) => {
      const distance = Math.max(0, entry.startAnchor - anchorIndex, anchorIndex - entry.endAnchor);
      return !best || distance < best.distance ? { entry, distance } : best;
    }, null)?.entry;
    globalThis.__hteSentenceAnchor = anchorIndex;
    const actual = sentenceAtPoint(bundle, { x: 0, y: 0 });
    assert.equal(
      actual?.startAnchor,
      expected?.startAnchor,
      `binary sentence lookup mismatch at anchor ${anchorIndex}`,
    );
    assert.equal(actual?.endAnchor, expected?.endAnchor);
  }
  const upper = sentenceSegmentsForPage(bundle, { exceptions: ["One"] });
  const lower = sentenceSegmentsForPage(bundle, { exceptions: ["one"] });
  assert.equal(upper, lower, "exception cache keys must use splitter-compatible casing");
  delete globalThis.__hteSentenceAnchor;
}

const tests = [
  ["FSRS initial state", testFsrsInitialState],
  ["memory transaction queue", testMemoryTransactions],
  ["local multiline and headerless CSV", testLocalMultilineCsv],
  ["terminology queue and multiline CSV", testTerminologyQueueAndMultiline],
  ["export preserves previous file", testExportKeepsPreviousFile],
  ["selection observer lifecycle", testSelectionObserverLifecycle],
  ["selection add-word shortcut late attach", testSelectionAddWordShortcut],
  ["audio lifecycle and failure separation", testAudioLifecycleAndFailure],
  ["popup pending request state", testPopupRequestState],
  ["multi-window API rate limiting", testMultiWindowRateLimit],
  ["page bundle shared failure backoff and retry", testPageBundleRetry],
  ["spatial index equivalence", testSpatialIndexEquivalence],
  ["async page bundle equivalence", testAsyncPageBundleEquivalence],
  ["Zotero note read/write transaction queue", testZoteroNoteReadWriteQueue],
  ["Maimemo read/write transaction queue", testMaimemoReadWriteQueue],
  ["lemma Object.prototype keys", testLemmaPrototypeKeys],
  ["Shanbay invalid Trie input", testShanbayInvalidTrieInput],
  ["compound non-contiguous offsets", testCompoundNonContiguousOffsets],
  ["sentence anchor binary search equivalence", testSentenceAnchorBinarySearch],
  ["sentence splitter punctuation boundaries", testSentenceSplitterBoundaries],
];
for (const [name, test] of tests) {
  await test();
  console.log(`PASS  ${name}`);
}
console.log(`${tests.length}/${tests.length} deep regression groups passed`);
