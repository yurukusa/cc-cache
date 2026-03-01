#!/usr/bin/env node
/**
 * cc-cache — How effective is Claude Code's prompt caching?
 * Shows cache hit ratio and illustrative API cost savings.
 */

import { readdirSync, statSync, createReadStream } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { createInterface } from 'readline';

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const showHelp = args.includes('--help') || args.includes('-h');
const includeSubagents = args.includes('--all');

if (showHelp) {
  console.log(`cc-cache — Claude Code cache efficiency analyzer

Usage:
  npx cc-cache              # Cache hit ratio and illustrative savings
  npx cc-cache --all        # Include subagent session files
  npx cc-cache --json       # JSON output
`);
  process.exit(0);
}

const claudeDir = join(homedir(), '.claude', 'projects');

// Claude API pricing per million tokens (illustrative — Max plan is flat rate)
const PRICING = {
  // model prefix → { input, output, cacheWrite, cacheRead } in $/MTok
  'claude-opus':   { input: 15.00, output: 75.00, cacheWrite: 18.75, cacheRead: 1.50 },
  'claude-sonnet': { input:  3.00, output: 15.00, cacheWrite:  3.75, cacheRead: 0.30 },
  'claude-haiku':  { input:  0.80, output:  4.00, cacheWrite:  1.00, cacheRead: 0.08 },
};

function getPrice(model) {
  if (!model) return PRICING['claude-opus']; // default to opus
  const m = model.toLowerCase();
  if (m.includes('opus'))   return PRICING['claude-opus'];
  if (m.includes('sonnet')) return PRICING['claude-sonnet'];
  if (m.includes('haiku'))  return PRICING['claude-haiku'];
  return PRICING['claude-opus'];
}

function calcCost(inputTok, cachWriteTok, cacheReadTok, outputTok, price) {
  return (
    (inputTok    * price.input      / 1e6) +
    (cachWriteTok * price.cacheWrite / 1e6) +
    (cacheReadTok * price.cacheRead  / 1e6) +
    (outputTok   * price.output     / 1e6)
  );
}

function calcCostNoCache(inputTok, cachWriteTok, cacheReadTok, outputTok, price) {
  // Without cache, all input tokens charged at full rate
  const totalInput = inputTok + cachWriteTok + cacheReadTok;
  return (
    (totalInput * price.input  / 1e6) +
    (outputTok  * price.output / 1e6)
  );
}

function humanSize(bytes) {
  if (bytes >= 1e12) return (bytes / 1e12).toFixed(1) + 'T';
  if (bytes >= 1e9)  return (bytes / 1e9).toFixed(1) + 'B';
  if (bytes >= 1e6)  return (bytes / 1e6).toFixed(1) + 'M';
  if (bytes >= 1e3)  return (bytes / 1e3).toFixed(1) + 'K';
  return bytes.toString();
}

function humanCost(usd) {
  if (usd >= 1000) return '$' + (usd / 1000).toFixed(1) + 'K';
  if (usd >= 1)    return '$' + usd.toFixed(0);
  return '$' + usd.toFixed(2);
}

function getISOMonth(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function projectName(dirName) {
  const stripped = dirName.replace(/^-home-[^-]+/, '').replace(/^-/, '');
  return stripped || '~/ (home)';
}

// Accumulator structure
const totals = {
  inputTokens: 0,
  cacheWriteTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  costWithCache: 0,
  costNoCache: 0,
  sessions: 0,
};
const byMonth = {};
const byProject = {};

// Read project dirs
let projectDirs;
try {
  projectDirs = readdirSync(claudeDir);
} catch {
  console.error(`Cannot read ${claudeDir}`);
  process.exit(1);
}

// Parse a single jsonl file and accumulate token data
async function processFile(filePath, projDir) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
    const mtime = new Date(statSync(filePath).mtime);
    const month = getISOMonth(mtime);
    const projLabel = projectName(projDir);

    let fileInput = 0, fileCacheWrite = 0, fileCacheRead = 0, fileOutput = 0;
    let fileCostWith = 0, fileCostNo = 0;

    rl.on('line', (line) => {
      if (!line.includes('"input_tokens"')) return;
      // Fast regex extraction to avoid full JSON parse on every line
      const inputMatch   = line.match(/"input_tokens":(\d+)/);
      const cwMatch      = line.match(/"cache_creation_input_tokens":(\d+)/);
      const crMatch      = line.match(/"cache_read_input_tokens":(\d+)/);
      const outputMatch  = line.match(/"output_tokens":(\d+)/);
      const modelMatch   = line.match(/"model":"([^"]+)"/);

      if (!inputMatch) return;

      const input    = parseInt(inputMatch[1], 10);
      const cw       = cwMatch    ? parseInt(cwMatch[1],   10) : 0;
      const cr       = crMatch    ? parseInt(crMatch[1],   10) : 0;
      const output   = outputMatch ? parseInt(outputMatch[1], 10) : 0;
      const model    = modelMatch  ? modelMatch[1] : '';
      const price    = getPrice(model);

      fileInput      += input;
      fileCacheWrite += cw;
      fileCacheRead  += cr;
      fileOutput     += output;
      fileCostWith   += calcCost(input, cw, cr, output, price);
      fileCostNo     += calcCostNoCache(input, cw, cr, output, price);
    });

    rl.on('close', () => {
      totals.inputTokens      += fileInput;
      totals.cacheWriteTokens += fileCacheWrite;
      totals.cacheReadTokens  += fileCacheRead;
      totals.outputTokens     += fileOutput;
      totals.costWithCache    += fileCostWith;
      totals.costNoCache      += fileCostNo;
      totals.sessions++;

      if (!byMonth[month]) byMonth[month] = { input: 0, cw: 0, cr: 0, output: 0, costWith: 0, costNo: 0 };
      byMonth[month].input   += fileInput;
      byMonth[month].cw      += fileCacheWrite;
      byMonth[month].cr      += fileCacheRead;
      byMonth[month].output  += fileOutput;
      byMonth[month].costWith += fileCostWith;
      byMonth[month].costNo  += fileCostNo;

      if (!byProject[projDir]) byProject[projDir] = { input: 0, cw: 0, cr: 0, output: 0, costWith: 0, costNo: 0, name: projLabel };
      byProject[projDir].input   += fileInput;
      byProject[projDir].cw      += fileCacheWrite;
      byProject[projDir].cr      += fileCacheRead;
      byProject[projDir].output  += fileOutput;
      byProject[projDir].costWith += fileCostWith;
      byProject[projDir].costNo  += fileCostNo;

      resolve();
    });
  });
}

// Collect all files first
const filesToProcess = [];
for (const projDir of projectDirs) {
  const projPath = join(claudeDir, projDir);
  let stat;
  try {
    stat = statSync(projPath);
    if (!stat.isDirectory()) continue;
  } catch { continue; }

  let entries;
  try { entries = readdirSync(projPath); } catch { continue; }

  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    if (!includeSubagents && entry.includes('subagent')) continue;
    const filePath = join(projPath, entry);
    try {
      if (!statSync(filePath).isFile()) continue;
    } catch { continue; }
    filesToProcess.push({ filePath, projDir });
  }
}

if (!filesToProcess.length) {
  console.error('No session files found.');
  process.exit(1);
}

if (!jsonMode) {
  process.stderr.write(`Scanning ${filesToProcess.length} sessions...\r`);
}

// Process all files (concurrency-limited for memory)
const CONCURRENCY = 8;
for (let i = 0; i < filesToProcess.length; i += CONCURRENCY) {
  const batch = filesToProcess.slice(i, i + CONCURRENCY);
  await Promise.all(batch.map(({ filePath, projDir }) => processFile(filePath, projDir)));
}

if (!jsonMode) process.stderr.write(' '.repeat(40) + '\r');

// Computed metrics
const totalAllInput = totals.inputTokens + totals.cacheWriteTokens + totals.cacheReadTokens;
const cacheHitRatio = totalAllInput > 0 ? (totals.cacheReadTokens / totalAllInput * 100) : 0;
const savedCost = totals.costNoCache - totals.costWithCache;
const savedPct = totals.costNoCache > 0 ? (savedCost / totals.costNoCache * 100) : 0;

function monthHitRatio(m) {
  const total = m.input + m.cw + m.cr;
  return total > 0 ? (m.cr / total * 100) : 0;
}

function projHitRatio(p) {
  const total = p.input + p.cw + p.cr;
  return total > 0 ? (p.cr / total * 100) : 0;
}

if (jsonMode) {
  const sortedMonths = Object.entries(byMonth).sort((a, b) => a[0].localeCompare(b[0]));
  const sortedProjects = Object.entries(byProject).sort((a, b) => b[1].costNo - a[1].costNo);
  console.log(JSON.stringify({
    sessions: totals.sessions,
    total_tokens: {
      input: totals.inputTokens,
      cache_write: totals.cacheWriteTokens,
      cache_read: totals.cacheReadTokens,
      output: totals.outputTokens,
    },
    cache_hit_ratio_pct: Math.round(cacheHitRatio * 10) / 10,
    illustrative_api_cost: {
      with_cache: Math.round(totals.costWithCache),
      without_cache: Math.round(totals.costNoCache),
      saved: Math.round(savedCost),
      saved_pct: Math.round(savedPct * 10) / 10,
    },
    by_month: Object.fromEntries(sortedMonths.map(([m, d]) => [m, {
      cache_hit_pct: Math.round(monthHitRatio(d) * 10) / 10,
      cost_with: Math.round(d.costWith),
      cost_no:   Math.round(d.costNo),
    }])),
    by_project: sortedProjects.slice(0, 10).map(([, d]) => ({
      project: d.name,
      cache_hit_pct: Math.round(projHitRatio(d) * 10) / 10,
      cost_with: Math.round(d.costWith),
      cost_no:   Math.round(d.costNo),
    })),
  }, null, 2));
  process.exit(0);
}

// Terminal display
const BAR_WIDTH = 24;

function pctBar(pct) {
  const filled = Math.round((pct / 100) * BAR_WIDTH);
  return '█'.repeat(filled) + '░'.repeat(BAR_WIDTH - filled);
}

function rpad(str, len) {
  return str + ' '.repeat(Math.max(0, len - str.length));
}

const now = new Date();
const curMonth = getISOMonth(now);

console.log('cc-cache — Claude Code cache efficiency\n');

// Token breakdown
const totalTok = totalAllInput + totals.outputTokens;
console.log(`  Sessions:       ${totals.sessions.toLocaleString()}`);
console.log(`  Total tokens:   ${humanSize(totalTok)}`);
console.log(`  Input (fresh):  ${humanSize(totals.inputTokens).padStart(7)} tokens (${(totals.inputTokens / totalTok * 100).toFixed(1)}%)`);
console.log(`  Cache write:    ${humanSize(totals.cacheWriteTokens).padStart(7)} tokens (${(totals.cacheWriteTokens / totalTok * 100).toFixed(1)}%)`);
console.log(`  Cache read:     ${humanSize(totals.cacheReadTokens).padStart(7)} tokens (${(totals.cacheReadTokens / totalTok * 100).toFixed(1)}%)`);
console.log(`  Output:         ${humanSize(totals.outputTokens).padStart(7)} tokens (${(totals.outputTokens / totalTok * 100).toFixed(1)}%)`);

console.log();
const pct = cacheHitRatio.toFixed(1);
console.log(`  Cache hit ratio:  ${pct}%`);
console.log(`  ${pctBar(cacheHitRatio)}`);

// Cost section
console.log();
console.log(`  At API rates (illustrative):`);
console.log(`    Without cache:  ${humanCost(totals.costNoCache).padStart(8)}`);
console.log(`    With cache:     ${humanCost(totals.costWithCache).padStart(8)}`);
console.log(`    Saved:          ${humanCost(savedCost).padStart(8)}  (${savedPct.toFixed(1)}% saved)`);
console.log();
console.log(`  ⓘ  Claude Max plan is flat-rate. Costs above are illustrative API equivalents.`);

// Monthly efficiency chart
const sortedMonths = Object.entries(byMonth).sort((a, b) => a[0].localeCompare(b[0])).slice(-12);
console.log('\n' + '─'.repeat(56));
console.log('  Monthly cache efficiency\n');
for (const [month, data] of sortedMonths) {
  const hitPct = monthHitRatio(data);
  const tag = month === curMonth ? ' (in progress)' : '';
  console.log(`  ${month}  ${pctBar(hitPct)}  ${hitPct.toFixed(1)}%${tag}`);
}

// Project chart
const sortedProjects = Object.entries(byProject).sort((a, b) => b[1].costNo - a[1].costNo).slice(0, 8);
if (sortedProjects.length) {
  console.log('\n' + '─'.repeat(56));
  console.log('  By project (top 8)\n');
  const maxLabel = Math.max(...sortedProjects.map(([, d]) => d.name.length));
  for (const [, data] of sortedProjects) {
    const hitPct = projHitRatio(data);
    const label = rpad(data.name, maxLabel);
    console.log(`  ${label}  ${pctBar(hitPct)}  ${hitPct.toFixed(1)}%`);
  }
}
