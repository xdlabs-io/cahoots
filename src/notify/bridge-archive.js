import fs from 'node:fs';
import path from 'node:path';
import { parseBridgeMarkdown } from './bridge.js';

export const DEFAULT_KEEP_MIN_ENTRIES = 10;
export const DEFAULT_STALE_LOCK_MS = 60_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
export const ARCHIVE_DIR_NAME = 'Bridge Archive';
export const ARCHIVE_POINTER_LINE =
  '- **Archive**: Older months are archived in `Bridge Archive/claude-antigravity-bridge-YYYY-MM.md`';

const ENTRY_HEADING_RE = /^## \[([^\]]+)\](?:\s+\[(B-\d{6,})\s+(h_[0-9a-f]{8})\])?\s+(From [^:]+): (.*)$/gm;
const YEAR_MONTH_RE = /^(\d{4}-\d{2})\b/;
const DIGEST_HEADING = '## Decisions & State Digest';

export function formatYearMonth(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().slice(0, 7);
}

export function extractEntryMonth(ts) {
  if (!ts) return null;
  const m = YEAR_MONTH_RE.exec(String(ts).trim());
  return m ? m[1] : null;
}

/**
 * Parse a bridge markdown file into its header and exact raw entry blocks
 * so rollover preserves original entry text and order byte-for-byte.
 */
export function parseBridgeDocument(raw) {
  const text = String(raw || '');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const re = new RegExp(ENTRY_HEADING_RE.source, 'gm');
  const matches = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    matches.push({
      idx: m.index,
      endHead: m.index + m[0].length,
      heading: m[0].replace(/\r$/, '').trim(),
      ts: m[1].trim(),
      entryId: m[2] ? m[2].trim().toUpperCase() : null,
      hash: m[3] ? m[3].trim().toLowerCase() : null,
      sender: m[4].trim(),
      title: m[5].trim()
    });
  }

  if (matches.length === 0) {
    return { header: text, entries: [], eol };
  }

  const header = text.slice(0, matches[0].idx);
  const entries = matches.map((cur, i) => {
    const nextIdx = i + 1 < matches.length ? matches[i + 1].idx : text.length;
    const rawBlock = text.slice(cur.idx, nextIdx).trimEnd();
    const body = text.slice(cur.endHead, nextIdx).trim();
    const bot = /From Claude/i.test(cur.sender)
      ? 'claude'
      : /From Antigravity/i.test(cur.sender)
        ? 'gemini'
        : 'cahoots';
    const key = `bridge:${cur.ts}:${bot}`;
    const month = extractEntryMonth(cur.ts);
    return {
      key,
      entryId: cur.entryId,
      hash: cur.hash,
      ts: cur.ts,
      month,
      sender: cur.sender,
      bot,
      title: cur.title,
      heading: cur.heading,
      body,
      rawBlock
    };
  });

  return { header, entries, eol };
}

export function ensureArchiveHeaderPointer(header, eol = '\n') {
  const trimmed = String(header || '').trimEnd();
  if (/Bridge Archive\/claude-antigravity-bridge-YYYY-MM\.md/i.test(trimmed) || /^-\s+\*\*Archive\*\*:/im.test(trimmed)) {
    return trimmed ? `${trimmed}${eol}${eol}` : '';
  }

  if (!trimmed) {
    return `# Claude <-> Antigravity Shared Bridge${eol}${eol}${ARCHIVE_POINTER_LINE}${eol}${eol}`;
  }

  const lines = trimmed.split(/\r?\n/);
  if (/^#\s+/.test(lines[0])) {
    const title = lines[0];
    let restStart = 1;
    while (restStart < lines.length && lines[restStart].trim() === '') {
      restStart++;
    }
    const rest = lines.slice(restStart);
    const out = [title, '', ARCHIVE_POINTER_LINE, ...rest];
    return `${out.join(eol)}${eol}${eol}`;
  }

  return `${ARCHIVE_POINTER_LINE}${eol}${eol}${trimmed}${eol}${eol}`;
}

function extractExistingDigestMonths(header) {
  const months = new Map();
  const re = /^\s*-\s+`(\d{4}-\d{2})`:\s+(\d+)\s+entries\b/gm;
  let m;
  while ((m = re.exec(String(header || ''))) !== null) {
    months.set(m[1], parseInt(m[2], 10));
  }
  return months;
}

function collectPendingItems(entries, maxItems = 8) {
  const pending = [];
  const seen = new Set();
  for (const entry of entries) {
    const lines = String(entry.body || '').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^-\s+\[\s\]\s+/.test(line) || /^(?:PENDING|TODO|OPEN|NEXT)\s*:/i.test(line)) {
        const cleaned = line.replace(/^-\s+\[\s\]\s+/, '').trim();
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          pending.push(cleaned);
          if (pending.length >= maxItems) return pending;
        }
      }
    }
  }
  return pending;
}

/**
 * Write or update a concise `## Decisions & State Digest` section in the live
 * bridge header so cold sessions immediately see archived months, key titles,
 * and open/pending items.
 */
export function updateDecisionsAndStateDigest(
  header,
  { archivedMonthTotals = new Map(), archivedEntries = [], keptEntries = [], updatedAt = new Date(), eol = '\n' } = {}
) {
  const rawHeader = String(header || '');
  const mergedMonths = extractExistingDigestMonths(rawHeader);
  for (const [month, count] of archivedMonthTotals.entries()) {
    mergedMonths.set(month, count);
  }

  // Strip any existing digest block so repeated rollovers update in-place
  const digestIdx = rawHeader.search(/^## Decisions & State Digest\b/m);
  const baseHeader = (digestIdx === -1 ? rawHeader : rawHeader.slice(0, digestIdx)).trimEnd();

  const sortedMonths = [...mergedMonths.keys()].sort();
  const recentDecisions = archivedEntries
    .slice(-8)
    .map(e => `- [${e.month || 'unknown'}] ${e.title}`);
  const pendingItems = collectPendingItems([...archivedEntries, ...keptEntries], 8);
  const stamp = (updatedAt instanceof Date ? updatedAt : new Date(updatedAt)).toISOString().slice(0, 10);

  const digestLines = [
    DIGEST_HEADING,
    `_Auto-updated on rollover (${stamp}). Cold sessions should read this digest before scanning full history._`,
    '',
    '### Archived Months',
    ...(sortedMonths.length > 0
      ? sortedMonths.map(
          m => `- \`${m}\`: ${mergedMonths.get(m)} entries (\`${ARCHIVE_DIR_NAME}/claude-antigravity-bridge-${m}.md\`)`
        )
      : ['- None yet']),
    '',
    '### Key Archived Decisions & Titles',
    ...(recentDecisions.length > 0 ? recentDecisions : ['- None']),
    '',
    '### Open / Pending Items',
    ...(pendingItems.length > 0 ? pendingItems.map(item => `- [ ] ${item}`) : ['- None'])
  ];

  const digestBlock = digestLines.join(eol);
  if (!baseHeader) {
    return `${digestBlock}${eol}${eol}`;
  }
  return `${baseHeader}${eol}${eol}${digestBlock}${eol}${eol}`;
}

export function formatBridgeDocument(header, entries, eol = '\n') {
  const head = header || '';
  if (!entries || entries.length === 0) {
    return head.endsWith(eol) ? head : `${head}${eol}`;
  }
  const normalizedHead = head
    ? head.replace(/(\r?\n)*$/, `${eol}${eol}`)
    : '';
  const body = entries.map(e => e.rawBlock).join(`${eol}${eol}`);
  return `${normalizedHead}${body}${eol}`;
}

function getArchiveStatePath(stateDir) {
  return path.join(stateDir, '.cahoots', 'state', 'bridge-archive.json');
}

function getBridgeStatePath(stateDir) {
  return path.join(stateDir, '.cahoots', 'state', 'bridge.json');
}

export function readArchiveState(stateDir) {
  const stateFile = getArchiveStatePath(stateDir);
  try {
    if (!fs.existsSync(stateFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return null;
}

function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function writeArchiveState(stateDir, state) {
  const stateFile = getArchiveStatePath(stateDir);
  atomicWriteFileSync(stateFile, JSON.stringify(state, null, 2) + '\n');
}

function recordKeysInBridgeState(stateDir, keys) {
  if (!keys || keys.length === 0) return false;
  const stateFile = getBridgeStatePath(stateDir);
  if (!fs.existsSync(stateFile)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!parsed || !Array.isArray(parsed.seenKeys)) return false;
    const seen = new Set(parsed.seenKeys);
    let dirty = false;
    for (const k of keys) {
      if (!seen.has(k)) {
        seen.add(k);
        dirty = true;
      }
    }
    if (dirty) {
      atomicWriteFileSync(
        stateFile,
        JSON.stringify({ seenKeys: [...seen], updatedAt: new Date().toISOString() }, null, 2) + '\n'
      );
    }
    return true;
  } catch {
    return false;
  }
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquireLock(lockPath, { staleLockMs = DEFAULT_STALE_LOCK_MS, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + lockTimeoutMs;
  let backoff = 25;

  while (true) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY
      );
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n',
          'utf8'
        );
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;

      // Check for stale lock
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleLockMs) {
          try {
            fs.unlinkSync(lockPath);
            continue;
          } catch {}
        }
      } catch (statErr) {
        if (statErr && statErr.code === 'ENOENT') continue;
      }

      if (Date.now() >= deadline) {
        return false;
      }

      await sleepMs(backoff);
      backoff = Math.min(backoff * 2, 250);
    }
  }
}

function releaseLock(lockPath) {
  try {
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  } catch {}
}

/**
 * Partition entries into { toArchive, toKeep } while keeping:
 * - all entries from currentMonth (or newer / unparseable)
 * - at least the last keepMinEntries entries overall
 */
export function partitionEntries(entries, currentMonth, keepMinEntries = DEFAULT_KEEP_MIN_ENTRIES) {
  const total = entries.length;
  const minKeepStart = Math.max(0, total - Math.max(0, keepMinEntries));
  const toArchive = [];
  const toKeep = [];

  for (let i = 0; i < total; i++) {
    const entry = entries[i];
    const inTailWindow = i >= minKeepStart;
    const isOlderMonth = Boolean(entry.month && entry.month < currentMonth);

    if (isOlderMonth && !inTailWindow) {
      toArchive.push(entry);
    } else {
      toKeep.push(entry);
    }
  }

  return { toArchive, toKeep };
}

function findConcurrentAppends(entriesBefore, entriesLatest) {
  if (entriesLatest.length <= entriesBefore.length) {
    // Check if any entry in latest is missing from before by signature
    const beforeCounts = new Map();
    for (const e of entriesBefore) {
      const sig = `${e.key}\n${e.rawBlock}`;
      beforeCounts.set(sig, (beforeCounts.get(sig) || 0) + 1);
    }
    const added = [];
    for (const e of entriesLatest) {
      const sig = `${e.key}\n${e.rawBlock}`;
      const count = beforeCounts.get(sig) || 0;
      if (count > 0) {
        beforeCounts.set(sig, count - 1);
      } else {
        added.push(e);
      }
    }
    return added;
  }

  // Fast path: check if entriesLatest starts with entriesBefore
  let prefixMatches = true;
  for (let i = 0; i < entriesBefore.length; i++) {
    if (
      entriesLatest[i].key !== entriesBefore[i].key ||
      entriesLatest[i].rawBlock !== entriesBefore[i].rawBlock
    ) {
      prefixMatches = false;
      break;
    }
  }
  if (prefixMatches) {
    return entriesLatest.slice(entriesBefore.length);
  }

  // General fallback: multiset difference preserving order
  const beforeCounts = new Map();
  for (const e of entriesBefore) {
    const sig = `${e.key}\n${e.rawBlock}`;
    beforeCounts.set(sig, (beforeCounts.get(sig) || 0) + 1);
  }
  const added = [];
  for (const e of entriesLatest) {
    const sig = `${e.key}\n${e.rawBlock}`;
    const count = beforeCounts.get(sig) || 0;
    if (count > 0) {
      beforeCounts.set(sig, count - 1);
    } else {
      added.push(e);
    }
  }
  return added;
}

/**
 * Archive entries older than currentMonth from bridgeFile into
 * <bridgeDir>/Bridge Archive/claude-antigravity-bridge-YYYY-MM.md.
 */
export async function archiveBridge({
  bridgeFile,
  stateDir = process.cwd(),
  now = new Date(),
  keepMinEntries = DEFAULT_KEEP_MIN_ENTRIES,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  onBeforeSwap = null
} = {}) {
  if (!bridgeFile || !fs.existsSync(bridgeFile)) {
    return { archived: 0, kept: 0, skipped: true, reason: 'missing_bridge_file' };
  }

  const resolvedBridge = path.resolve(bridgeFile);
  const bridgeDir = path.dirname(resolvedBridge);
  const archiveDir = path.join(bridgeDir, ARCHIVE_DIR_NAME);
  const lockPath = `${resolvedBridge}.lock`;
  const currentMonth = formatYearMonth(now);

  const locked = await acquireLock(lockPath, { staleLockMs, lockTimeoutMs });
  if (!locked) {
    return { archived: 0, kept: 0, skipped: true, reason: 'lock_timeout' };
  }

  try {
    const rawBefore = fs.readFileSync(resolvedBridge, 'utf8');
    const docBefore = parseBridgeDocument(rawBefore);
    const { toArchive, toKeep } = partitionEntries(docBefore.entries, currentMonth, keepMinEntries);

    if (toArchive.length === 0) {
      return {
        archived: 0,
        kept: docBefore.entries.length,
        skipped: true,
        reason: 'nothing_to_archive',
        currentMonth
      };
    }

    // Group entries to archive by YYYY-MM preserving order
    const byMonth = new Map();
    for (const entry of toArchive) {
      if (!byMonth.has(entry.month)) byMonth.set(entry.month, []);
      byMonth.get(entry.month).push(entry);
    }

    const sortedMonths = [...byMonth.keys()].sort();
    const archiveFiles = [];
    const archivedMonthTotals = new Map();
    let newlyArchivedCount = 0;
    let alreadyArchivedCount = 0;

    for (const month of sortedMonths) {
      const batch = byMonth.get(month);
      const archivePath = path.join(archiveDir, `claude-antigravity-bridge-${month}.md`);
      let existingHeader = `# Claude <-> Antigravity Shared Bridge Archive (${month})${docBefore.eol}${docBefore.eol}`;
      let existingEntries = [];
      let eol = docBefore.eol;

      if (fs.existsSync(archivePath)) {
        const existingRaw = fs.readFileSync(archivePath, 'utf8');
        const existingDoc = parseBridgeDocument(existingRaw);
        existingHeader = existingDoc.header || existingHeader;
        existingEntries = existingDoc.entries;
        eol = existingDoc.eol || eol;
      }

      const existingKeys = new Set(existingEntries.map(e => e.key));
      const toAppend = [];
      for (const entry of batch) {
        if (existingKeys.has(entry.key)) {
          alreadyArchivedCount++;
        } else {
          existingKeys.add(entry.key);
          toAppend.push(entry);
          newlyArchivedCount++;
        }
      }

      const nextArchiveEntries = [...existingEntries, ...toAppend];
      const nextArchiveContent = formatBridgeDocument(existingHeader, nextArchiveEntries, eol);

      atomicWriteFileSync(archivePath, nextArchiveContent);

      // Verify archive file parsed cleanly and contains every entry in batch
      const verifiedArchive = parseBridgeMarkdown(fs.readFileSync(archivePath, 'utf8'));
      const verifiedArchiveKeys = new Set(verifiedArchive.map(e => e.key));
      for (const entry of batch) {
        if (!verifiedArchiveKeys.has(entry.key)) {
          throw new Error(
            `Archive verification failed for ${archivePath}: missing entry ${entry.key}`
          );
        }
      }

      archivedMonthTotals.set(month, verifiedArchive.length);
      archiveFiles.push(archivePath);
    }

    // Test / instrumentation hook right before final re-read and swap
    if (typeof onBeforeSwap === 'function') {
      await onBeforeSwap({ bridgeFile: resolvedBridge, archiveFiles, currentMonth });
    }

    // Re-read live bridge right before swapping to capture any concurrent appends
    const rawLatest = fs.readFileSync(resolvedBridge, 'utf8');
    const docLatest = parseBridgeDocument(rawLatest);
    const concurrentAppends = findConcurrentAppends(docBefore.entries, docLatest.entries);

    const finalLiveEntries = [...toKeep, ...concurrentAppends];
    const headerWithPointer = ensureArchiveHeaderPointer(docLatest.header, docLatest.eol);
    const headerWithDigest = updateDecisionsAndStateDigest(headerWithPointer, {
      archivedMonthTotals,
      archivedEntries: toArchive,
      keptEntries: finalLiveEntries,
      updatedAt: now,
      eol: docLatest.eol
    });
    const nextLiveContent = formatBridgeDocument(headerWithDigest, finalLiveEntries, docLatest.eol);

    // Entry conservation check BEFORE swapping live file
    const verifiedLiveEntries = parseBridgeMarkdown(nextLiveContent);
    const expectedTotal = docLatest.entries.length;
    const archivedAccounted = newlyArchivedCount + alreadyArchivedCount;

    if (
      verifiedLiveEntries.length !== finalLiveEntries.length ||
      archivedAccounted !== toArchive.length ||
      verifiedLiveEntries.length + archivedAccounted !== expectedTotal
    ) {
      throw new Error(
        `Bridge rollover entry conservation check failed: liveAfter=${verifiedLiveEntries.length}, newlyArchived=${newlyArchivedCount}, alreadyArchived=${alreadyArchivedCount}, expectedTotal=${expectedTotal}`
      );
    }

    // Atomically swap live bridge
    atomicWriteFileSync(resolvedBridge, nextLiveContent);

    // Record all pre-rollover kept & archived keys in bridge.json (if state exists)
    // Intentionally excludes newly appended concurrent entries so they still sync to Slack
    recordKeysInBridgeState(
      stateDir,
      [...toArchive.map(e => e.key), ...toKeep.map(e => e.key)]
    );

    // Persist rollover state
    writeArchiveState(stateDir, {
      lastRolloverMonth: currentMonth,
      updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
      lastArchivedCount: newlyArchivedCount,
      archiveFiles
    });

    return {
      archived: newlyArchivedCount,
      alreadyArchived: alreadyArchivedCount,
      kept: verifiedLiveEntries.length,
      concurrentAppends: concurrentAppends.length,
      months: sortedMonths,
      archiveFiles,
      currentMonth,
      skipped: false
    };
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * Run monthly rollover if due (currentMonth differs from lastRolloverMonth
 * and bridgeFile has archivable entries older than currentMonth).
 */
export async function maybeArchiveBridge({
  bridgeFile,
  stateDir = process.cwd(),
  now = new Date(),
  keepMinEntries = DEFAULT_KEEP_MIN_ENTRIES,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  onBeforeSwap = null
} = {}) {
  if (!bridgeFile || !fs.existsSync(bridgeFile)) {
    return { archived: 0, kept: 0, skipped: true, reason: 'missing_bridge_file' };
  }

  const currentMonth = formatYearMonth(now);
  const state = readArchiveState(stateDir);
  if (state && state.lastRolloverMonth === currentMonth) {
    return {
      archived: 0,
      skipped: true,
      reason: 'already_rolled_over',
      currentMonth
    };
  }

  const raw = fs.readFileSync(bridgeFile, 'utf8');
  const doc = parseBridgeDocument(raw);
  const { toArchive } = partitionEntries(doc.entries, currentMonth, keepMinEntries);
  if (toArchive.length === 0) {
    return {
      archived: 0,
      kept: doc.entries.length,
      skipped: true,
      reason: 'nothing_to_archive',
      currentMonth
    };
  }

  return archiveBridge({
    bridgeFile,
    stateDir,
    now,
    keepMinEntries,
    staleLockMs,
    lockTimeoutMs,
    onBeforeSwap
  });
}
