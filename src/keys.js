/*
 * Shortcuts as this computer writes them: ⌘I on a Mac, Ctrl+I on Windows
 * and Linux (Obsidian's Mod is Ctrl there, and ⌥ is Alt).
 */

import { Platform } from "obsidian";

const NAMES = { "⌘": "Ctrl", "⌃": "Ctrl", "⌥": "Alt", "⇧": "Shift" };

function keys(text, mac = Platform.isMacOS) {
  if (mac || !text) return text;
  return String(text)
    .replace(/⌃G/g, "Alt+J") // select the next match: ⌃G on a Mac, Alt+J elsewhere (as in JetBrains)
    .replace(/([⌘⌃⌥⇧]+)(-click|↩|F\d+|[A-Z0-9/↑↓←→])/g, (m, mods, key) => {
      const held = [...mods].map((c) => NAMES[c]).join("+");
      return key === "-click" ? `${held}-click` : `${held}+${key === "↩" ? "Enter" : key}`;
    })
    .replace(/[⌘⌃⌥⇧]/g, (c) => NAMES[c]);
}

// Select the next match's key for CodeMirror.
const SELECT_NEXT_KEY = () => (Platform.isMacOS ? "Ctrl-g" : "Alt-j");

export { keys, SELECT_NEXT_KEY };
