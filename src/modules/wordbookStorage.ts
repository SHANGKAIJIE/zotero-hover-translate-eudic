/**
 * Wordbook storage availability.
 *
 * Whether the currently-selected wordbook platform has a usable storage
 * backend (API token for cloud platforms, always-available for local CSV and
 * the Zotero-note wordbook). Used by both the hover "+" button and the
 * selection "+" button so their visibility logic stays in sync.
 *
 * v0.3.8 (issue #5): the Zotero-note platform previously fell through to the
 * eudic-token check, so the "+" button never appeared for it.
 */
import { getPref } from "../utils/prefs";

export function hasWordbookStorage(): boolean {
  const platform = getPref("wordbookPlatform") as string;
  const hasToken = (key: "maimemoToken" | "shanbayToken" | "eudicToken") =>
    !!String(getPref(key) || "").trim();
  switch (platform) {
    case "maimemo":
      return hasToken("maimemoToken");
    case "shanbay":
      return hasToken("shanbayToken");
    case "local":
    case "zotero":
      // Local CSV / Zotero-note wordbook: no token required.
      return true;
    default:
      // eudic (and any unknown platform) needs the Eudic API token.
      return hasToken("eudicToken");
  }
}
