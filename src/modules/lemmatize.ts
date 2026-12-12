/**
 * English word lemmatization — converts inflected forms to dictionary headwords.
 *
 * Why this exists:
 *   The Eudic OpenAPI stores words as-is and matches them against its internal
 *   dictionary by exact headword. Adding "models" (plural) results in no phon/exp;
 *   adding "model" (lemma) fills phon/exp correctly. This module normalises
 *   English inflectional forms before they reach the API.
 *
 * Strategy (v0.3.9, SPECIALIST 2026):
 *   1. Dictionary exact-match — form→lemma mappings built directly from the
 *      hash-locked SPECIALIST inflVars.data. EUI-grouped spelling variants are
 *      resolved at build time; reviewed compatibility policies preserve the
 *      plugin's established one-word/one-lemma behaviour.
 *   2. Validated suffix rules — only for words outside the dictionary
 *      (compounds, neologisms). A stripped candidate is accepted only if it is
 *      a known headword, so unknown words are never blindly stripped into
 *      non-words. Build reports audit conflicts and independent-source diffs.
 *
 * All processing is local (pure JS + embedded JSON), zero network calls.
 */

import LEMMA_MAP from "../data/lemma_dict.json";
import KNOWN_RAW from "../data/lemma_known.json";

// ── Data ───────────────────────────────────────────────────────────────
// lemma_dict.json : {inflected form → lemma}, only forms that must change.
// lemma_known.json : space-joined headwords + stand-alone forms, used to
//                    validate suffix stripping for out-of-vocabulary words.

const lemmaMap = LEMMA_MAP as Record<string, string>;
const hasLemmaMapping = (word: string): boolean =>
  Object.prototype.hasOwnProperty.call(lemmaMap, word);

let knownSet: Set<string> | null = null;
function isKnown(word: string): boolean {
  if (hasLemmaMapping(word)) return true;
  if (!knownSet) knownSet = new Set((KNOWN_RAW as string).split(" "));
  return knownSet.has(word);
}

// 空闲分片预热 knownSet：2.2MB 词表约 28 万词条，一次性 split + Set 构建
// 在首次取词时会造成数百毫秒的主线程冻结。启动后延迟 3s 在后台分片构建
// （每片 2 万词，片间让出事件循环）；构建完成前 isKnown 仍走上面的同步
// 兜底，词形还原行为与旧版完全一致。
function prewarmKnownSet(): void {
  if (knownSet) return;
  const tokens = (KNOWN_RAW as string).split(" ");
  const set = new Set<string>();
  let i = 0;
  const CHUNK = 20000;
  const step = () => {
    if (knownSet) return; // 同步兜底已构建，放弃预热
    const end = Math.min(i + CHUNK, tokens.length);
    for (; i < end; i++) set.add(tokens[i]);
    if (i < tokens.length) {
      setTimeout(step, 0);
    } else {
      knownSet = set;
    }
  };
  setTimeout(step, 0);
}
const prewarmTimer = setTimeout(prewarmKnownSet, 3000);
// Node 测试环境（lemma_probe 等脚本）中不让该定时器阻止进程退出。
(prewarmTimer as unknown as { unref?: () => void })?.unref?.();

// ── Validated suffix rules (OOV only) ───────────────────────────────────
// Every rule returns a candidate *only* if that candidate is a known headword.
// Rules are tried in order; the first hit wins.

const VOWELS = "aeiou";
const isConsonant = (ch: string) =>
  !!ch && !VOWELS.includes(ch) && !"wy".includes(ch);

/** stressed-short-vowel pattern: C V C  (hop, mak, plan) */
function isCVC(stem: string): boolean {
  if (stem.length < 3) return false;
  const c = stem[stem.length - 1];
  const v = stem[stem.length - 2];
  const p = stem[stem.length - 3];
  return isConsonant(c) && VOWELS.includes(v) && isConsonant(p);
}

/** true if the stem ends with a doubled consonant (stopp, runn) */
function isDoubled(stem: string): boolean {
  return (
    stem.length >= 3 &&
    stem[stem.length - 1] === stem[stem.length - 2] &&
    isConsonant(stem[stem.length - 1])
  );
}

function ruleIes(w: string): string | null {
  if (!w.endsWith("ies") || w.length < 5) return null;
  const stem = w.slice(0, -3);
  // studies → study; calories → calorie (ie-form nouns have no "calory")
  for (const c of [stem + "y", stem + "ie"]) {
    if (isKnown(c)) return c;
  }
  return null;
}

function ruleIed(w: string): string | null {
  if (!w.endsWith("ied") || w.length < 5) return null;
  const c = w.slice(0, -3) + "y";
  return isKnown(c) ? c : null;
}

function ruleVes(w: string): string | null {
  if (!w.endsWith("ves") || w.length < 5) return null;
  const stem = w.slice(0, -3);
  for (const c of [stem + "f", stem + "fe"]) {
    if (isKnown(c)) return c;
  }
  return null;
}

function ruleEs(w: string): string | null {
  if (!w.endsWith("es") || w.length < 4) return null;
  const stem = w.slice(0, -2);
  // boxes / batches / buzzes / goes → box / batch / buzz / go
  if (/(ss|sh|ch|x|z|o)$/.test(stem) && isKnown(stem)) return stem;
  return null;
}

function ruleS(w: string): string | null {
  if (!w.endsWith("s") || w.endsWith("ss") || w.length < 4) return null;
  const c = w.slice(0, -1);
  return c.length >= 2 && isKnown(c) ? c : null;
}

function ruleEd(w: string): string | null {
  if (!w.endsWith("ed") || w.length < 5) return null;
  const stem = w.slice(0, -2);
  if (isDoubled(stem) && isKnown(stem.slice(0, -1))) return stem.slice(0, -1);
  // hop→hoped, mak→(un)known: short-vowel stem that also exists with a final e
  if (isKnown(stem)) {
    if (isCVC(stem) && isKnown(stem + "e")) return stem + "e";
    return stem;
  }
  if (isConsonant(stem[stem.length - 1]) && isKnown(stem + "e"))
    return stem + "e";
  return null;
}

function ruleIng(w: string): string | null {
  if (!w.endsWith("ing") || w.length < 6) return null;
  const stem = w.slice(0, -3);
  if (isDoubled(stem) && isKnown(stem.slice(0, -1))) return stem.slice(0, -1);
  if (isKnown(stem)) {
    // "singing"/"hoping": stem exists, but so does stem+e with a short vowel
    if (isCVC(stem) && isKnown(stem + "e")) return stem + "e";
    return stem;
  }
  if (isKnown(stem + "e")) return stem + "e";
  return null;
}

const RULES: Array<(w: string) => string | null> = [
  ruleIes,
  ruleIed,
  ruleVes,
  ruleEs,
  ruleS,
  ruleEd,
  ruleIng,
];

// ── Public API ─────────────────────────────────────────────────────────

/**
 * Convert an inflected English word to its dictionary headword (lemma).
 *
 *   models      → model       (dictionary)
 *   children    → child       (dictionary, irregular plural)
 *   ground      → ground      (homograph, kept)
 *   axes        → axis        (hand-tuned override)
 *   calorified  → calorified  (unknown stem → never produces a non-word)
 *   NASA        → NASA        (acronyms keep their casing)
 *
 * @param word  The English word (any capitalisation; case-insensitive matching)
 * @returns     The lemma in canonical lowercase (unless original is all-caps),
 *              or the lower-cased original word if no transformation applies
 */
export function toLemma(word: string): string {
  if (!word || word.length < 2) {
    return word;
  }
  const lower = word.toLowerCase();

  // Non-alphabetic input (phrases, hyphenated compounds, numbers) passes through.
  if (!/^[a-z]+$/.test(lower)) {
    return preserveCase(word, lower);
  }

  // Layer 1: dictionary exact match (fastest & most reliable)
  const dictLemma = hasLemmaMapping(lower) ? lemmaMap[lower] : undefined;
  if (typeof dictLemma === "string" && dictLemma) {
    return preserveCase(word, dictLemma);
  }

  // Known headword or stand-alone form (meeting, news, physics): keep as is.
  if (isKnown(lower)) {
    return preserveCase(word, lower);
  }

  // Layer 2: validated suffix rules — only produce a known headword
  for (const rule of RULES) {
    const result = rule(lower);
    if (result !== null && result.length >= 2) {
      return preserveCase(word, result);
    }
  }

  // Already a base form (or unknown): down-case sentence-case, keep acronyms.
  return preserveCase(word, lower);
}

// ── Helpers ────────────────────────────────────────────────────────────

/**
 * Preserve the capitalisation pattern of the original word.
 *
 * Only all-uppercase words (acronyms / abbreviations) retain their casing
 * so that e.g. "NASA" stays "NASA" after lemmatization. Title-case and
 * sentence-case are downcased so that vocabulary lists receive the canonical
 * lowercase headword (e.g. "The" → "the", "Went" → "go").
 *
 *   "models"  + "model"  → "model"
 *   "Models"  + "model"  → "model"
 *   "The"     + "the"    → "the"
 *   "Went"    + "go"     → "go"
 *   "MODELS"  + "model"  → "MODEL"
 */
function preserveCase(original: string, lemma: string): string {
  if (lemma.length === 0) return original;
  if (original === original.toUpperCase() && original.length > 1) {
    return lemma.toUpperCase();
  }
  return lemma;
}

/**
 * Quick check: would this word benefit from lemmatisation?
 * Returns true if the word appears to be an inflected form (not base).
 */
export function isInflected(word: string): boolean {
  return toLemma(word).toLowerCase() !== word.toLowerCase();
}
