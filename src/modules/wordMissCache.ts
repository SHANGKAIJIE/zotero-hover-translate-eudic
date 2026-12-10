export type WordMissReason = "gap" | "null" | "error";

export interface WordMissHit {
  word: string;
  range: Range;
}

interface WordMissEntry {
  hit: WordMissHit;
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
  bundle: object;
  x: number;
  y: number;
  reason: WordMissReason;
  expiresAt: number;
  errorCount: number;
}

const MISS_TTL_MS = 180;
const ERROR_BASE_MS = 250;
const ERROR_MAX_MS = 800;

function sameHit(entry: WordMissEntry, hit: WordMissHit): boolean {
  try {
    return (
      entry.hit.word === hit.word &&
      entry.startContainer === hit.range.startContainer &&
      entry.startOffset === hit.range.startOffset &&
      entry.endContainer === hit.range.endContainer &&
      entry.endOffset === hit.range.endOffset
    );
  } catch {
    return false;
  }
}

function coordinates(x?: number, y?: number): { x: number; y: number } | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x as number), y: Math.round(y as number) };
}

export function readWordMiss(
  win: Window,
  hit: WordMissHit,
  bundle: object,
  mouseX?: number,
  mouseY?: number,
  now = Date.now(),
): WordMissReason | null {
  const point = coordinates(mouseX, mouseY);
  if (!point) return null;
  const entry = (win as any).__hteLastMiss as WordMissEntry | null | undefined;
  if (
    !entry ||
    entry.expiresAt <= now ||
    entry.bundle !== bundle ||
    entry.x !== point.x ||
    entry.y !== point.y ||
    !sameHit(entry, hit)
  ) {
    return null;
  }
  return entry.reason;
}

export function writeWordMiss(
  win: Window,
  hit: WordMissHit,
  bundle: object,
  reason: WordMissReason,
  mouseX?: number,
  mouseY?: number,
  now = Date.now(),
): void {
  const point = coordinates(mouseX, mouseY);
  if (!point) return;
  const previous = (win as any).__hteLastMiss as
    WordMissEntry | null | undefined;
  const errorCount =
    reason === "error" &&
    previous?.reason === "error" &&
    previous.bundle === bundle &&
    sameHit(previous, hit)
      ? previous.errorCount + 1
      : 1;
  const ttl =
    reason === "error"
      ? Math.min(ERROR_MAX_MS, ERROR_BASE_MS * 2 ** (errorCount - 1))
      : MISS_TTL_MS;
  (win as any).__hteLastMiss = {
    hit,
    startContainer: hit.range.startContainer,
    startOffset: hit.range.startOffset,
    endContainer: hit.range.endContainer,
    endOffset: hit.range.endOffset,
    bundle,
    x: point.x,
    y: point.y,
    reason,
    expiresAt: now + ttl,
    errorCount,
  } satisfies WordMissEntry;
}

export function clearWordMiss(win: Window): void {
  try {
    (win as any).__hteLastMiss = null;
  } catch {
    /* ignore */
  }
}
