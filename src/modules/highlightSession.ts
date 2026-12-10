/**
 * Per-window highlight session tickets.
 *
 * The legacy __hteHighlightSeq value remains as a compatibility mirror for
 * pending-hit de-duplication. New code must use these helpers so invalidation
 * and asynchronous resume checks share the same source of truth.
 */
export interface HighlightSession {
  seq: number;
}

export interface HighlightTicket {
  seq: number;
  isCurrent: () => boolean;
}

const sessions = new WeakMap<Window, HighlightSession>();

function legacySeq(innerWin: Window): number {
  const value = (innerWin as any).__hteHighlightSeq;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function getSession(innerWin: Window): HighlightSession {
  const legacy = legacySeq(innerWin);
  let session = sessions.get(innerWin);
  if (!session) {
    session = { seq: legacy };
    sessions.set(innerWin, session);
  } else if (legacy > session.seq) {
    // Preserve compatibility with an older caller that still increments the
    // mirrored value directly. A lower stale mirror never rewinds the ticket.
    session.seq = legacy;
  }
  return session;
}

function advance(innerWin: Window): number {
  const session = getSession(innerWin);
  session.seq += 1;
  (innerWin as any).__hteHighlightSeq = session.seq;
  return session.seq;
}

/** Start a new highlight operation and synchronously invalidate older work. */
export function beginHighlightSession(innerWin: Window): HighlightTicket {
  const seq = advance(innerWin);
  return {
    seq,
    isCurrent: () => isHighlightSessionCurrent(innerWin, seq),
  };
}

/** Invalidate in-flight highlight work without starting a replacement. */
export function invalidateHighlightSession(innerWin: Window): number {
  return advance(innerWin);
}

export function isHighlightSessionCurrent(
  innerWin: Window,
  seq: number,
): boolean {
  return getSession(innerWin).seq === seq && legacySeq(innerWin) === seq;
}
