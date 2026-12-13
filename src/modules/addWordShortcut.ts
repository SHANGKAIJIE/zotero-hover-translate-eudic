/**
 * Add-word shortcut module.
 *
 * Lets the user press a configurable shortcut (single letter or modifier
 * combination) in the PDF reader while the translation popup / "+生词本"
 * button is visible, to add the current word to the selected wordbook.
 *
 * Key design: the shortcut handler simply calls `activeBtn.click()`, so the
 * button state transitions (+ → ✓/✗ → restore) are EXACTLY the same as a
 * manual click — no duplicated state machine.
 *
 * Reference implementation: zotero-sentence-translator
 *   - src/translate/keybinding.ts  (parseKeybinding / matchesKeybinding)
 *   - src/hooks.ts                 (isEditableEventTarget, keydown capture)
 */

import { getPref } from "../utils/prefs";

/* ----------------------------- keybinding ----------------------------- */

export interface Keybinding {
  key: string;
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
}

/** Parse "Ctrl+Shift+A" / "A" / "Alt+T" → Keybinding. Empty input → null. */
export function parseKeybinding(input: string): Keybinding | null {
  const parts = (input || "")
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const key = parts[parts.length - 1];
  const modifierNames = new Set(["shift", "ctrl", "control", "alt", "option", "meta", "cmd", "command"]);
  if (!key || modifierNames.has(key.toLowerCase())) return null;
  const rawMods = parts.slice(0, -1).map((p) => p.toLowerCase());
  if (rawMods.some((mod) => !modifierNames.has(mod))) return null;
  const mods = new Set(rawMods);
  return {
    key,
    shift: mods.has("shift"),
    ctrl: mods.has("ctrl") || mods.has("control"),
    alt: mods.has("alt") || mods.has("option"),
    meta: mods.has("meta") || mods.has("cmd") || mods.has("command"),
  };
}

/** Case-insensitive key comparison (so "A" matches KeyboardEvent.key "a"). */
export function matchesKeybinding(
  ev: Pick<
    KeyboardEvent,
    "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey"
  >,
  kb: Keybinding,
): boolean {
  return (
    String(ev.key).toLowerCase() === kb.key.toLowerCase() &&
    ev.shiftKey === kb.shift &&
    ev.ctrlKey === kb.ctrl &&
    ev.altKey === kb.alt &&
    ev.metaKey === kb.meta
  );
}

/** True when the event target is an editable field (never trigger shortcuts). */
function isEditableEventTarget(target: EventTarget | null): boolean {
  const element =
    target && (target as { nodeType?: number }).nodeType === 1
      ? (target as Element)
      : null;
  return !!element?.closest(
    'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
  );
}

/* ------------------------- active button tracking ------------------------- */

let activeBtn: HTMLButtonElement | null = null;

/** Register the currently actionable add-word button (null to clear). */
export function setActiveAddBtn(btn: HTMLButtonElement | null): void {
  activeBtn = btn;
}

/** For debugging / tests. */
export function getActiveAddBtn(): HTMLButtonElement | null {
  return activeBtn;
}

/* --------------------------- shortcut listener --------------------------- */

/** Unwrap Firefox chrome/content wrappers before comparing window identity. */
function unwrapWindow(win: Window): Window {
  try {
    return ((win as any).wrappedJSObject ?? win) as Window;
  } catch {
    return win;
  }
}

/** True when `candidate` is the Reader window or one of its nested frames. */
function isWindowInReader(candidate: Window, readerRoot: Window): boolean {
  const root = unwrapWindow(readerRoot);
  let current: Window | null = unwrapWindow(candidate);
  const visited = new Set<Window>();
  while (current && !visited.has(current)) {
    if (current === root) return true;
    visited.add(current);
    try {
      const parent: Window | null = current.parent;
      if (!parent || parent === current) break;
      current = unwrapWindow(parent);
    } catch {
      break;
    }
  }
  return false;
}

/**
 * Install a keydown (capture) listener on `win` that triggers the active
 * add-word button when the configured shortcut is pressed.
 * @param readerRoot outer Reader window shared by its PDF and popup frames.
 * @returns cleanup function.
 */
export function installAddWordShortcut(
  win: Window,
  readerRoot: Window = win,
): () => void {
  const handler = (ev: KeyboardEvent) => {
    try {
      const raw = getPref("addWordShortcut") as string;
      if (!raw) return; // empty = disabled
      const kb = parseKeybinding(raw);
      if (!kb || !matchesKeybinding(ev, kb)) return;
      if (isEditableEventTarget(ev.target)) return; // typing in inputs
      if (!activeBtn || !activeBtn.isConnected) return; // popup gone
      const buttonWin = activeBtn.ownerDocument?.defaultView;
      // The selection popup may live in the outer Reader document while the
      // key event comes from its nested PDF frame. Compare Reader ancestry,
      // not raw window identity; sibling Readers under one Zotero window stay
      // isolated.
      if (buttonWin && !isWindowInReader(buttonWin, readerRoot)) return;
      ev.preventDefault();
      ev.stopPropagation();
      activeBtn.click();
    } catch {
      /* never break the event chain */
    }
  };
  win.addEventListener("keydown", handler, true);
  return () => win.removeEventListener("keydown", handler, true);
}
