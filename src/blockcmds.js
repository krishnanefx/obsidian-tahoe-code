/*
 * Whole-block commands: select, copy, duplicate, sort, tidy, convert
 * indentation, jump between blocks. The line logic is plain functions on text
 * (no editor), so it can be tested; the commands apply it to the code block
 * around the cursor and leave a callout's > or a list's indent alone.
 */

import { EditorView } from "@codemirror/view";
import { blocksOf, splitLine, blockCode, getIndentWidth } from "./blocks";
import { selectedLines } from "./editing";

/* ---------- pure line logic ---------- */

// Natural order, ignoring case: item2 before item10, "b" after "A".
function sortLines(lines, descending = false) {
  const sorted = lines.slice().sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
  return descending ? sorted.reverse() : sorted;
}

// Indexes of the lines that repeat an earlier line exactly (blank lines are never counted as repeats).
function repeatedLines(lines) {
  const seen = new Set();
  const out = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    if (seen.has(line)) out.push(i);
    else seen.add(line);
  });
  return out;
}

const trimEnd = (line) => line.replace(/[ \t]+$/, "");

// A line's leading whitespace as tabs or as spaces, `tab` columns to a tab.
function convertIndent(line, to, tab) {
  const lead = /^[ \t]*/.exec(line)[0];
  if (!lead) return line;
  let cols = 0;
  for (const ch of lead) cols += ch === "\t" ? tab - (cols % tab) : 1;
  const next = to === "tabs" ? "\t".repeat(Math.floor(cols / tab)) + " ".repeat(cols % tab) : " ".repeat(cols);
  return next + line.slice(lead.length);
}

// The block to jump to from `line`: the next block's first line, or the previous one's.
function neighbourBlock(blocks, line, dir) {
  if (dir > 0) return blocks.find((b) => b.firstLine > line) || null;
  const before = blocks.filter((b) => b.firstLine < line);
  return before.length ? before[before.length - 1] : null;
}

/* ---------- commands ---------- */

// Replace the body of each line in `numbers` (keeping its prefix) with fn(body, index).
function rewriteLines(view, block, numbers, fn) {
  const { state } = view;
  const changes = [];
  numbers.forEach((n, i) => {
    const line = state.doc.line(n);
    const sp = splitLine(block, line.text);
    const rest = line.text.slice(sp.prefix.length);
    const next = fn(rest, i);
    if (next !== rest) changes.push({ from: line.from + sp.prefix.length, to: line.to, insert: next });
  });
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: "input.tidy" });
  return true;
}

const allLines = (block) => Array.from({ length: block.lastLine - block.firstLine + 1 }, (_, i) => block.firstLine + i);

function selectBlock(view, block) {
  if (block.lastLine < block.firstLine) return false;
  view.dispatch({ selection: { anchor: block.from, head: block.to }, scrollIntoView: true });
  return true;
}

function blockText(view, block) {
  return blockCode(view.state, block).text;
}

function duplicateBlock(view, block) {
  const { doc } = view.state;
  if (block.closeLine > doc.lines) return false; // no closing fence yet
  const text = doc.sliceString(doc.line(block.fenceLine).from, doc.line(block.closeLine).to);
  const at = doc.line(block.closeLine).to;
  view.dispatch({ changes: { from: at, insert: "\n\n" + text }, userEvent: "input.duplicate" });
  return true;
}

// Sort the selected lines, or the whole block with nothing selected.
function sortSelected(view, block, descending) {
  const sel = view.state.selection.main;
  const numbers = sel.empty ? allLines(block) : selectedLines(view.state, block);
  const bodies = numbers.map((n) => view.state.doc.line(n).text.slice(splitLine(block, view.state.doc.line(n).text).prefix.length));
  const sorted = sortLines(bodies, descending);
  return rewriteLines(view, block, numbers, (_, i) => sorted[i]);
}

function trimBlock(view, block) {
  return rewriteLines(view, block, allLines(block), trimEnd);
}

// Every blank line of the block goes (the closing fence follows, so each has a line break to take).
function removeBlankLines(view, block) {
  const { doc } = view.state;
  const changes = [];
  for (let n = block.firstLine; n <= block.lastLine && n < doc.lines; n++) {
    const line = doc.line(n);
    if (!splitLine(block, line.text).body.trim()) changes.push({ from: line.from, to: line.to + 1 });
  }
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: "delete.tidy" });
  return true;
}

// Drop every repeat of an earlier line, in the selected lines or (with nothing selected) the whole block; the first of each stays.
function removeDuplicateLines(view, block) {
  const { doc, selection } = view.state;
  const numbers = selection.main.empty ? allLines(block) : selectedLines(view.state, block);
  const bodies = numbers.map((n) => doc.line(n).text.slice(splitLine(block, doc.line(n).text).prefix.length));
  const changes = repeatedLines(bodies)
    .map((i) => numbers[i])
    .filter((n) => n < doc.lines) // the closing fence follows, so each has a line break to take
    .map((n) => ({ from: doc.line(n).from, to: doc.line(n).to + 1 }));
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: "delete.tidy" });
  return true;
}

function convertBlock(view, block, to) {
  const def = block.def;
  const tab = getIndentWidth() || (typeof def.unit === "number" ? def.unit : 4);
  return rewriteLines(view, block, allLines(block), (rest) => convertIndent(rest, to, tab));
}

// Move the cursor to the first line of the next or previous block.
function jumpBlock(view, dir) {
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  const b = neighbourBlock(blocksOf(view.state.doc).filter((x) => x.firstLine <= x.lastLine), line, dir);
  if (!b) return false;
  view.dispatch({ selection: { anchor: view.state.doc.line(b.firstLine).from }, effects: EditorView.scrollIntoView(view.state.doc.line(b.firstLine).from, { y: "center" }) });
  return true;
}

export { sortLines, repeatedLines, trimEnd, convertIndent, neighbourBlock, selectBlock, blockText, duplicateBlock, sortSelected, trimBlock, removeBlankLines, removeDuplicateLines, convertBlock, jumpBlock };
