#!/usr/bin/env node
"use strict";

/**
 * Claude Code Stop hook.
 *
 * Scans the conversation transcript for every file Claude created, edited, or
 * deleted in response to the latest prompt, and prints a git-style stat block
 * (aligned columns, colored +/- bars, one summary line).
 *
 * Everything is computed from the transcript itself — no git, no repository
 * required. Created/edited files show line counts; deleted files (via `rm`)
 * are shown as "deleted" since there is no content left to count.
 *
 * Manual run for testing:  node git-diff-stat.js <path-to-transcript.jsonl>
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

function main() {
  const input = readHookInput();
  const transcriptPath = input.transcript_path || process.argv[2];
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return;

  const entries = changesFrom(transcriptPath);
  if (entries.length === 0) return;

  entries.sort((a, b) => a.path.localeCompare(b.path));

  process.stdout.write(
    JSON.stringify({ systemMessage: "Files changed:\n" + render(entries) })
  );
}

function readHookInput() {
  try {
    if (process.stdin.isTTY) return {};
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

// --- helpers ---------------------------------------------------------------

// Count lines in a string, not counting a trailing newline (git convention).
function lineCount(s) {
  if (typeof s !== "string" || s === "") return 0;
  return s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
}

// A genuine user prompt — not a tool-result message (which is also type "user").
function isUserPrompt(obj) {
  if (!obj || obj.type !== "user" || !obj.message) return false;
  const content = obj.message.content;
  if (typeof content === "string") return true;
  if (Array.isArray(content)) {
    return content.some((c) => !c || typeof c !== "object" || c.type !== "tool_result");
  }
  return false;
}

// Split a shell fragment into tokens, respecting single and double quotes.
function tokenizeShell(s) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return tokens;
}

// Best-effort: extract the file paths an `rm` command deletes. Covers plain
// `rm`/`rm -rf` in `;`/`&&`/`|`-joined commands. Globs are skipped.
function rmTargetsFrom(command) {
  const targets = [];
  for (const part of command.split(/\|\||&&|[;\n|]/)) {
    const tokens = tokenizeShell(part.trim());
    if (tokens.length === 0) continue;
    const cmd = tokens[0];
    if (cmd !== "rm" && !cmd.endsWith("/rm")) continue;
    for (const tok of tokens.slice(1)) {
      if (tok.startsWith("-")) continue; // flags
      if (/[*?[\]]/.test(tok)) continue; // globs
      targets.push(tok);
    }
  }
  return targets;
}

// --- transcript scanning ---------------------------------------------------

// Walk the transcript (scoped to the latest prompt) and tally, per file, the
// lines added/removed by editing tools and whether it was deleted by `rm`.
function changesFrom(transcriptPath) {
  const records = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      /* skip malformed lines */
    }
  }

  // Start at the last user prompt so only this turn's changes are reported.
  let start = 0;
  for (let i = records.length - 1; i >= 0; i--) {
    if (isUserPrompt(records[i])) {
      start = i;
      break;
    }
  }

  const cwd = process.cwd();
  const abs = (p) => {
    if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
    return path.isAbsolute(p) ? p : path.resolve(cwd, p);
  };

  const stats = new Map(); // absolute path -> { added, removed, deleted }
  const at = (p) => {
    const key = abs(p);
    if (!stats.has(key)) stats.set(key, { added: 0, removed: 0, deleted: false });
    return stats.get(key);
  };

  const walk = (node) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== "object") return;

    if (node.type === "tool_use" && node.input) {
      const inp = node.input;
      if (node.name === "Write" && typeof inp.file_path === "string") {
        const e = at(inp.file_path);
        e.added += lineCount(inp.content);
        e.deleted = false;
      } else if (node.name === "Edit" && typeof inp.file_path === "string") {
        const e = at(inp.file_path);
        e.removed += lineCount(inp.old_string);
        e.added += lineCount(inp.new_string);
        e.deleted = false;
      } else if (node.name === "MultiEdit" && typeof inp.file_path === "string") {
        const e = at(inp.file_path);
        for (const ed of inp.edits || []) {
          e.removed += lineCount(ed.old_string);
          e.added += lineCount(ed.new_string);
        }
        e.deleted = false;
      } else if (node.name === "NotebookEdit" && typeof inp.notebook_path === "string") {
        const e = at(inp.notebook_path);
        e.added += lineCount(inp.new_source);
        e.deleted = false;
      } else if (node.name === "Bash" && typeof inp.command === "string") {
        for (const tgt of rmTargetsFrom(inp.command)) at(tgt).deleted = true;
      }
    }

    for (const key of Object.keys(node)) walk(node[key]);
  };
  for (let i = start; i < records.length; i++) walk(records[i]);

  const entries = [];
  for (const [absPath, e] of stats) {
    if (!e.deleted && e.added === 0 && e.removed === 0) continue; // no-op
    let display = path.relative(cwd, absPath);
    if (!display || display.startsWith("..")) display = path.basename(absPath);
    entries.push({ path: display, added: e.added, removed: e.removed, deleted: e.deleted });
  }
  return entries;
}

// --- git-style --stat rendering --------------------------------------------

function render(entries) {
  const TERM_WIDTH = 80;
  const label = (e) => (e.deleted ? "deleted" : String(e.added + e.removed));
  const maxPath = Math.max(...entries.map((e) => e.path.length));
  const maxLabel = Math.max(...entries.map((e) => label(e).length));
  const maxTotal = Math.max(1, ...entries.map((e) => (e.deleted ? 0 : e.added + e.removed)));
  const graphWidth = Math.max(10, TERM_WIDTH - 1 - maxPath - 3 - maxLabel - 1);
  const scale = maxTotal > graphWidth ? graphWidth / maxTotal : 1;

  let totalAdded = 0;
  let totalRemoved = 0;
  let deletedCount = 0;
  const lines = [];

  for (const e of entries) {
    const namePart = " " + e.path.padEnd(maxPath) + " | ";

    if (e.deleted) {
      deletedCount++;
      lines.push(namePart + RED + "deleted".padStart(maxLabel) + RESET);
      continue;
    }

    totalAdded += e.added;
    totalRemoved += e.removed;

    let plus = e.added === 0 ? 0 : Math.max(1, Math.round(e.added * scale));
    let minus = e.removed === 0 ? 0 : Math.max(1, Math.round(e.removed * scale));
    if (plus + minus > graphWidth) {
      if (plus >= minus) plus = graphWidth - minus;
      else minus = graphWidth - plus;
    }

    const bar = GREEN + "+".repeat(plus) + RED + "-".repeat(minus) + RESET;
    const count = String(e.added + e.removed).padStart(maxLabel);
    lines.push(namePart + count + " " + bar);
  }

  lines.push(summaryLine(entries.length, totalAdded, totalRemoved, deletedCount));
  return lines.join("\n");
}

function summaryLine(fileCount, added, removed, deleted) {
  let s = ` ${fileCount} ${fileCount === 1 ? "file" : "files"} changed`;
  if (added) s += `, ${added} ${added === 1 ? "insertion" : "insertions"}(+)`;
  if (removed) s += `, ${removed} ${removed === 1 ? "deletion" : "deletions"}(-)`;
  if (deleted) s += `, ${deleted} ${deleted === 1 ? "file" : "files"} deleted`;
  return s;
}

try {
  main();
} catch {
  /* never let a hook break the session */
}
