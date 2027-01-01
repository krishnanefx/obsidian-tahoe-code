/*
 * ⇧⌥F: format the code block. On the Mac a real formatter runs when one is
 * installed (clang-format, swift-format, Black or Ruff, gofmt, rustfmt…, see
 * desktop/tools.js). Otherwise, and on iPhone, Tahoe tidies: trailing spaces
 * go, tabs and spaces settle on the block's style, and languages whose
 * indentation is only for show (MATLAB, Ruby, Lua, Julia, the shell, braces)
 * are re-indented. Python and YAML keep their indentation — it's meaning.
 */

import { Notice } from "obsidian";
import { blockAt, splitLine, indentUnitOf } from "./blocks";
import { lexCached } from "./lexer";
import { codeOf, opensLevel, makeIndent, unitWidth, width } from "./editing";

const MEANINGFUL_INDENT = new Set(["python", "yaml", "haskell"]);

// Whether the "/" at text[i] begins a regular expression (after an operator or an
// opening bracket, or at the start of the line, or after return/typeof...) rather than
// being a division (after a name, a number or a closing bracket).
function startsRegex(text, i) {
  const before = text.slice(0, i).trimEnd();
  if (!before) return true;
  if (/(\+\+|--)$/.test(before)) return false; // i++ / 2: a postfix operator, then a division
  return /[(,=:[!&|?{};+\-*%<>~^]$/.test(before) || /(^|[^\w$.])(return|typeof|case|in|of|void|yield|await)$/.test(before);
}

// Which multi-line string is still open at the end of the line: "`" (a JavaScript
// template literal, a Go raw string), '"""' (a Java, Kotlin, C#, Swift, Scala or Dart
// text block) or "" for none. A backtick inside a "string", a 'string' or a comment
// doesn't start one. `open` is what the line begins inside ("" for code).
function stringOpen(text, open, escapes, triple, regex) {
  let q = open;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && q !== "" && !q.startsWith("raw:") && q !== "verbatim" && (escapes || q === '"' || q === "'")) { i++; continue; } // Go: escapes in "" and '', none in a raw string
    if (q) {
      if (q === "verbatim") {
        if (c === '"') { if (text[i + 1] === '"') i++; else q = ""; } // a C# @"…" string: no escapes, and "" is a quote
      } else if (q.startsWith("raw:")) {
        const close = q.slice(4); // a Rust raw string: r"…" or r#"…"#, with no escapes
        if (text.startsWith(close, i)) { i += close.length - 1; q = ""; }
      } else if (q === '"""' || q === "'''") {
        if (text.startsWith(q, i)) { q = ""; i += 2; }
      } else if (q[0] === "]") {
        if (text.startsWith(q, i)) { i += q.length - 1; q = ""; } // Lua: [[ ... ]] or [==[ ... ]==]
      } else if (c === q) q = "";
      continue;
    }
    if (regex && c === "/" && text[i + 1] !== "/" && text[i + 1] !== "*" && startsRegex(text, i)) {
      // A regular expression literal: /`/ has a backtick that isn't a template literal.
      let cls = false;
      for (i++; i < text.length && (cls || text[i] !== "/"); i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === "[") cls = true;
        else if (text[i] === "]") cls = false;
      }
    }
    else if (triple === "lua" && c === "-" && text[i + 1] === "-") break; // a Lua comment: a [[ in it isn't a string
    else if (triple === "lua" && c === "[" && /^\[=*\[/.test(text.slice(i))) { const eq = /^\[(=*)\[/.exec(text.slice(i))[1]; q = "]" + eq + "]"; i += eq.length + 1; }
    else if (triple === "rust" && c === "r" && !/[\w$]/.test(text[i - 1] || "") && /^r#*"/.test(text.slice(i))) { const h = /^r(#*)"/.exec(text.slice(i))[1]; q = 'raw:"' + h; i += h.length + 1; }
    else if (triple === "cpp" && c === "R" && text[i + 1] === '"' && (!/[\w$]/.test(text[i - 1] || "") || /(?:^|[^\w$])(?:u8|u|U|L)$/.test(text.slice(0, i))) && /^R"[^()\\\s]{0,16}\(/.test(text.slice(i))) { const d = /^R"([^()\\\s]{0,16})\(/.exec(text.slice(i)); q = "raw:)" + d[1] + '"'; i += d[0].length - 1; } // a C++ raw string: R"x(…)x", with no escapes
    else if (triple === "csharp" && c === "@" && text[i + 1] === '"' && !text.startsWith('@"""', i)) { q = "verbatim"; i += 1; }
    else if (triple && triple !== "lua" && triple !== "rust" && triple !== "cpp" && c === '"' && text.startsWith('"""', i)) { q = '"""'; i += 2; }
    else if (triple === "dart" && c === "'" && text.startsWith("'''", i)) { q = "'''"; i += 2; } // Dart also writes '''…'''
    else if (c === "`" || c === '"' || c === "'") q = c;
    else if (c === "/" && text[i + 1] === "/") break;
    else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
    }
  }
  return q === "`" || q === "verbatim" || q.startsWith("raw:") || q === '"""' || q === "'''" || q[0] === "]" ? q : "";
}

function reindent(lines, def, unit) {
  const u = unitWidth(unit);
  let prevCol = 0;
  let prevBody = null;
  // Inside a /* */ comment or a JavaScript template literal the text is content, not code.
  const cStyle = def.block && def.block[0] === "/*" && def.block[1] === "*/";
  const template = def.id === "javascript" || def.id === "typescript" || def.id === "go" || def.id === "lua" || def.id === "rust" || def.id === "cpp" || !!def.triple;
  const triple = def.id === "lua" ? "lua" : def.id === "rust" ? "rust" : def.id === "cpp" ? "cpp" : def.triple ? (def.id === "dart" ? "dart" : def.id === "csharp" ? "csharp" : true) : false;
  const regex = def.id === "javascript" || def.id === "typescript";
  const escapes = def.id !== "go";
  let commentCol = -1;
  let inTemplate = "";
  let heredoc = null; // a shell here-document: its lines are text, up to the line that is just the word
  return lines.map((text) => {
    const body = text.trimStart();
    if (heredoc) {
      if (heredoc.php ? body.startsWith(heredoc.word) && !/^\w/.test(body.slice(heredoc.word.length)) : (heredoc.dash ? body : text) === heredoc.word) heredoc = null;
      return text;
    }
    if (inTemplate) {
      inTemplate = stringOpen(text, inTemplate, escapes, triple, regex);
      return text;
    }
    if (!body) return "";
    if (commentCol >= 0) {
      // " * text" lines hang one space in from the comment's opening.
      if (body.includes("*/")) {
        const col = commentCol;
        commentCol = -1;
        prevBody = body;
        return /^\*/.test(body) ? makeIndent(unit, col) + " " + body : text;
      }
      return /^\*/.test(body) ? makeIndent(unit, commentCol) + " " + body : text;
    }
    let col = 0;
    if (prevBody != null) {
      col = prevCol;
      const prevOpens = opensLevel(def, codeOf(def, prevBody));
      if (prevOpens) col += u;
      else if (def.dedentAfter && def.dedentAfter.test(prevBody)) col -= u;
      if (def.dedents && def.dedents.test(body)) {
        const firstCase = prevOpens && /^(case|otherwise|when)\b/.test(body) && /^(switch|match|case)\b/.test(prevBody);
        if (!firstCase) col -= u;
      }
    }
    col = Math.max(0, col);
    prevCol = col;
    prevBody = body;
    if (cStyle) {
      // A /* that opens a comment which this line doesn't close (not one inside a string or after a //).
      const last = lexCached(body, def).tokens.filter((t) => t.type === "comment").pop();
      if (last && body.startsWith("/*", last.from) && body.indexOf("*/", last.from + 2) < 0) commentCol = col;
    }
    if (def.id === "shell") {
      const h = /(?:^|[^<])<<(?!<)(-?)\s*(?:"([^"]+)"|'([^']+)'|\\?([\w.-]+))/.exec(body);
      if (h) heredoc = { dash: !!h[1], word: h[2] || h[3] || h[4] };
    }
    // PHP's <<<EOT and Perl's and Ruby's <<EOT, <<~EOT and <<-EOT here-documents.
    if (def.id === "php") {
      const h = /<<<\s*(?:"([^"]+)"|'([^']+)'|(\w+))/.exec(body);
      if (h) heredoc = { php: true, word: h[1] || h[2] || h[3] };
    } else if (def.id === "perl" || def.id === "ruby") {
      const h = /(?:^|[^<])<<([~-]?)(?:"([^"]+)"|'([^']+)'|([A-Z_][A-Z0-9_]*)\b)/.exec(body);
      if (h) heredoc = { dash: !!h[1], word: h[2] || h[3] || h[4] };
    }
    if (template) inTemplate = stringOpen(body, "", escapes, triple, regex);
    if (inTemplate.startsWith("raw:)")) prevBody = body.replace(/\($/, ""); // the ( that ends R"x( belongs to the string, it opens no level
    if (inTemplate[0] === "]") prevBody = body.slice(0, body.lastIndexOf("[" + inTemplate.slice(1, -1) + "[")); // the [[ that opens a Lua string isn't a bracket that opens a level
    return makeIndent(unit, col) + body;
  });
}

function tidy(lines, def, unit) {
  const trimmed = lines.map((l) => l.replace(/[ \t]+$/, ""));
  if (MEANINGFUL_INDENT.has(def.id)) {
    // Keep each line's depth, but in one style.
    return trimmed.map((l) => {
      const ws = /^[ \t]*/.exec(l)[0];
      return ws ? makeIndent(unit, width(ws)) + l.slice(ws.length) : l;
    });
  }
  return reindent(trimmed, def, unit);
}

async function formatBlock(plugin, view) {
  const state = view.state;
  const block = blockAt(state, state.selection.main.head);
  if (!block || block.firstLine > block.lastLine) return;
  const def = block.def;
  const unit = indentUnitOf(state, block);
  const rows = [];
  for (let n = block.firstLine; n <= block.lastLine; n++) {
    const line = state.doc.line(n);
    const sp = splitLine(block, line.text);
    rows.push({ prefix: sp.prefix, text: line.text.slice(sp.prefix.length) });
  }
  const source = rows.map((r) => r.text).join("\n");
  let formatted = null;
  let how = "Tidied";
  if (plugin.desktop && plugin.settings.format) {
    try {
      const r = await plugin.desktop.format(def, source, unit);
      if (r && typeof r.text === "string") {
        formatted = r.text.replace(/\n+$/, "");
        how = `Formatted with ${r.tool}`;
      }
    } catch (e) {
      new Notice(`Couldn't format: ${String(e.message || e).split("\n")[0]}`, 6000);
      return;
    }
  }
  if (formatted == null) formatted = tidy(source.split("\n"), def, unit).join("\n");
  if (formatted === source) {
    new Notice(`${how.replace(/^Formatted/, "Already formatted")} — nothing to change`, 2500);
    return;
  }
  // Put each line's callout prefix back.
  const prefix = rows[0] ? rows[0].prefix : "";
  const out = formatted
    .split("\n")
    .map((l) => (block.quoted ? (prefix || "> ") + l : prefix + l))
    .join("\n");
  const from = state.doc.line(block.firstLine).from;
  const to = state.doc.line(block.lastLine).to;
  // Keep the cursor on the same line (and near the same text).
  const head = state.selection.main.head;
  const curLine = state.doc.lineAt(head).number - block.firstLine;
  const outLines = out.split("\n");
  let pos = from;
  for (let i = 0; i < Math.min(curLine, outLines.length - 1); i++) pos += outLines[i].length + 1;
  const col = Math.min(head - state.doc.lineAt(head).from, (outLines[Math.min(curLine, outLines.length - 1)] || "").length);
  view.dispatch({ changes: { from, to, insert: out }, selection: { anchor: pos + col }, userEvent: "input.format" });
  new Notice(how, 2000);
}

export { formatBlock, tidy, reindent };
