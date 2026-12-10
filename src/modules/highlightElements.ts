/**
 * Direct references to mounted highlight elements, scoped by reader window.
 * A one-time fallback sweep remains necessary after an in-place plugin update
 * because elements mounted by the older implementation have no tracked refs.
 */
interface HighlightElementState {
  elements: Set<HTMLElement>;
  legacySweepNeeded: boolean;
}

const states = new WeakMap<Window, HighlightElementState>();

function getState(innerWin: Window): HighlightElementState {
  let state = states.get(innerWin);
  if (!state) {
    state = { elements: new Set(), legacySweepNeeded: true };
    states.set(innerWin, state);
  }
  return state;
}

export function trackHighlightElement(
  innerWin: Window,
  element: HTMLElement,
): void {
  getState(innerWin).elements.add(element);
}

/**
 * Clear without a document query once this window has completed its initial
 * legacy sweep. Returns false only when the caller must perform that sweep.
 */
export function clearTrackedHighlightElements(innerWin: Window): boolean {
  const state = states.get(innerWin);
  if (!state || state.legacySweepNeeded) return false;
  for (const element of state.elements) {
    try {
      element.remove();
    } catch {
      /* A detached or cross-document element is already harmless. */
    }
  }
  state.elements.clear();
  return true;
}

/** Mark the document fallback as complete and release any pre-sweep refs. */
export function finishHighlightFallbackSweep(innerWin: Window): void {
  const state = getState(innerWin);
  state.elements.clear();
  state.legacySweepNeeded = false;
}
