import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const LONG_ENTRY_THRESHOLD = 512;
export const DEFAULT_STALE_LOCK_MS = 60_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
export const BRIDGE_DATA_BEGIN = '<<<BRIDGE_DATA_BEGIN>>>';
export const BRIDGE_DATA_END = '<<<BRIDGE_DATA_END>>>';

const ENTRY_HEADING_RE =
  /^## \[([^\]]+)\](?:\s+\[(B-\d{6,})\s+(h_[0-9a-f]{8})\])?\s+(From [^:]+): (.*)$/gm;

const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

export function formatEntryId(num) {
  const n = Math.max(1, Math.floor(Number(num) || 1));
  return `B-${String(n).padStart(6, '0')}`;
}

export function parseEntryIdNum(id) {
  if (id === null || id === undefined) return null;
  const m = /^B-(\d+)$/i.exec(String(id).trim());
  if (!m) return null;
  return parseInt(m[1], 10);
}

export function normalizeBodyForHash(body) {
  return String(body || '').replace(/\r\n/g, '\n').trim();
}

export function computeEntryHash(body) {
  const normalized = normalizeBodyForHash(body);
  const digest = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
  return `h_${digest}`;
}

export function stripBidiChars(text) {
  return String(text ?? '').replace(BIDI_CONTROL_RE, '');
}

export function escapeInstructionTags(text) {
  let out = String(text ?? '');
  // Escape XML-style system/instructions tags
  out = out.replace(/<\s*(\/?\s*(?:system|instructions))\s*>/gi, '&lt;$1&gt;');
  // Escape Llama-style [INST] / [/INST] and <<SYS>> / <</SYS>>
  out = out.replace(/\[(\/?INST)\]/gi, '&#91;$1&#93;');
  out = out.replace(/<<(\/?SYS)>>/gi, '&lt;&lt;$1&gt;&gt;');
  // Escape ChatML-style <|im_start|> / <|im_end|>
  out = out.replace(/<\|(im_start|im_end)\|>/gi, '&lt;|$1|&gt;');
  // Prevent untrusted content from spoofing our data-only delimiter
  out = out.replace(/<<<BRIDGE_DATA_(BEGIN|END)>>>/g, '&lt;&lt;&lt;BRIDGE_DATA_$1&gt;&gt;&gt;');
  return out;
}

export function sanitizeBridgeBody(text) {
  const cleaned = escapeInstructionTags(stripBidiChars(text));
  return `${BRIDGE_DATA_BEGIN}\n${cleaned}\n${BRIDGE_DATA_END}`;
}

export function defaultWatermarkFile(bridgeFile) {
  const resolved = path.resolve(bridgeFile);
  return path.join(path.dirname(resolved), 'claude-antigravity-bridge.watermarks.json');
}

function extractDigestSection(header) {
  const text = String(header || '');
  const idx = text.search(/^## Decisions & State Digest\b/m);
  if (idx === -1) return null;
  return text.slice(idx).trim();
}

/**
 * Parse bridge markdown into header, digest, and versioned entries.
 * Legacy unstamped entries receive deterministic positional B-XXXXXX IDs and
 * SHA-256 content hashes in memory without mutating the file.
 */
export function parseBridgeEntries(raw) {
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
      stampedId: m[2] ? m[2].trim().toUpperCase() : null,
      stampedHash: m[3] ? m[3].trim().toLowerCase() : null,
      sender: m[4].trim(),
      title: m[5].trim()
    });
  }

  if (matches.length === 0) {
    return {
      header: text,
      digest: extractDigestSection(text),
      entries: [],
      headId: null,
      headNum: 0,
      eol
    };
  }

  const header = text.slice(0, matches[0].idx);
  let nextUnstampedNum = 1;
  let maxNum = 0;

  const entries = matches.map((cur, i) => {
    const nextIdx = i + 1 < matches.length ? matches[i + 1].idx : text.length;
    const rawBlock = text.slice(cur.idx, nextIdx).trimEnd();
    const rawBody = text.slice(cur.endHead, nextIdx).trim();
    const writerMatch = rawBody.match(/<!--\s*(?:cahoots-)?writer:\s*([a-z0-9_-]+)\s*-->/i);
    const writer = writerMatch ? writerMatch[1].toLowerCase() : null;
    const body = rawBody.replace(/\n?<!--\s*(?:cahoots-)?writer:\s*[a-z0-9_-]+\s*-->/gi, '').trim();
    const bot = /From Claude/i.test(cur.sender)
      ? 'claude'
      : /From Antigravity/i.test(cur.sender)
        ? 'gemini'
        : 'cahoots';

    let num;
    let id;
    if (cur.stampedId) {
      const parsedNum = parseEntryIdNum(cur.stampedId);
      num = parsedNum !== null ? parsedNum : nextUnstampedNum;
      id = formatEntryId(num);
    } else {
      num = nextUnstampedNum;
      id = formatEntryId(num);
    }
    nextUnstampedNum = Math.max(nextUnstampedNum + 1, num + 1);
    if (num > maxNum) maxNum = num;

    const hash = computeEntryHash(body);
    const key = `bridge:${cur.ts}:${bot}`;

    return {
      id,
      num,
      hash,
      stamped: Boolean(cur.stampedId),
      stampedHash: cur.stampedHash,
      key,
      ts: cur.ts,
      sender: cur.sender,
      author: cur.sender,
      bot,
      writer,
      title: cur.title,
      heading: cur.heading,
      body,
      length: body.length,
      rawBlock
    };
  });

  const headEntry = entries[entries.length - 1];
  return {
    header,
    digest: extractDigestSection(header),
    entries,
    headId: headEntry ? headEntry.id : null,
    headNum: maxNum,
    eol
  };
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

export function readWatermarks(watermarkFile) {
  try {
    if (!watermarkFile || !fs.existsSync(watermarkFile)) return { readers: {} };
    const parsed = JSON.parse(fs.readFileSync(watermarkFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.readers && typeof parsed.readers === 'object') {
      return parsed;
    }
  } catch {}
  return { readers: {} };
}

function normalizeReader(reader) {
  if (reader === undefined || reader === null || String(reader).trim() === '') return null;
  return String(reader).trim().toLowerCase();
}

/**
 * Advance a reader's persistent watermark atomically.
 * Records content hashes for all entries up to entryId so later edits are detected.
 */
export function markBridgeRead({
  bridgeFile,
  watermarkFile,
  reader,
  entryId,
  now = new Date()
} = {}) {
  const normalizedReader = normalizeReader(reader);
  if (!normalizedReader) {
    throw new Error('reader is required for markBridgeRead');
  }
  if (!bridgeFile && !watermarkFile) {
    throw new Error('bridgeFile or watermarkFile is required for markBridgeRead');
  }

  const wmPath = watermarkFile ? path.resolve(watermarkFile) : defaultWatermarkFile(bridgeFile);
  const state = readWatermarks(wmPath);
  const prevReader = state.readers[normalizedReader] || { lastReadId: null, seenHashes: {}, updatedAt: null };
  const nextSeenHashes = { ...(prevReader.seenHashes || {}) };

  let parsed = { entries: [], headId: null, headNum: 0 };
  if (bridgeFile && fs.existsSync(bridgeFile)) {
    parsed = parseBridgeEntries(fs.readFileSync(bridgeFile, 'utf8'));
  }

  let resolvedEntryId = entryId ? String(entryId).trim().toUpperCase() : parsed.headId;
  const targetNum = resolvedEntryId ? parseEntryIdNum(resolvedEntryId) : null;
  if (resolvedEntryId && targetNum === null) {
    throw new Error(`Invalid entryId format: ${entryId} (expected B-XXXXXX)`);
  }
  if (targetNum !== null) {
    resolvedEntryId = formatEntryId(targetNum);
  }

  let recordedHashes = 0;
  if (targetNum !== null) {
    for (const entry of parsed.entries) {
      if (entry.num <= targetNum) {
        nextSeenHashes[entry.id] = entry.hash;
        recordedHashes++;
      }
    }
  }

  const updatedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  state.readers[normalizedReader] = {
    lastReadId: resolvedEntryId || prevReader.lastReadId || null,
    seenHashes: nextSeenHashes,
    updatedAt
  };

  atomicWriteFileSync(wmPath, JSON.stringify(state, null, 2) + '\n');

  return {
    ok: true,
    reader: normalizedReader,
    lastReadId: state.readers[normalizedReader].lastReadId,
    recordedHashes,
    updatedAt,
    watermarkFile: wmPath
  };
}

/**
 * Read the bridge with optional stateful delta semantics.
 * - With NO reader and NO since: backward-compatible full raw markdown read.
 * - With reader and/or since: returns entries after effective since, plus any older
 *   entries whose hash changed (updated@h_<new>). Does NOT advance the watermark.
 */
export function readBridgeDelta({
  bridgeFile,
  watermarkFile,
  reader,
  since,
  includeContext = false,
  longEntryThreshold = LONG_ENTRY_THRESHOLD
} = {}) {
  if (!bridgeFile) {
    throw new Error('bridgeFile is required for readBridgeDelta');
  }
  const resolvedBridge = path.resolve(bridgeFile);
  const raw = fs.existsSync(resolvedBridge) ? fs.readFileSync(resolvedBridge, 'utf8') : '';
  const parsed = parseBridgeEntries(raw);

  const normalizedReader = normalizeReader(reader);
  const cleanSince = since !== undefined && since !== null && String(since).trim() !== ''
    ? String(since).trim().toUpperCase()
    : null;

  // Backward-compatible raw read when neither reader nor since is specified
  if (!normalizedReader && !cleanSince) {
    return {
      mode: 'raw',
      raw,
      text: raw,
      headId: parsed.headId,
      totalEntries: parsed.entries.length
    };
  }

  const wmPath = watermarkFile ? path.resolve(watermarkFile) : defaultWatermarkFile(resolvedBridge);
  const watermarks = readWatermarks(wmPath);
  const readerState = normalizedReader && watermarks.readers[normalizedReader]
    ? watermarks.readers[normalizedReader]
    : { lastReadId: null, seenHashes: {} };
  const seenHashes = readerState.seenHashes || {};

  const effectiveSince = cleanSince || readerState.lastReadId || null;
  let sinceNum = 0;
  if (effectiveSince) {
    const n = parseEntryIdNum(effectiveSince);
    if (n === null) {
      throw new Error(`Invalid since format: ${effectiveSince} (expected B-XXXXXX)`);
    }
    sinceNum = n;
  }

  const outputEntries = [];
  let newCount = 0;
  let updatedCount = 0;
  let pointerCount = 0;
  let stubCount = 0;

  for (const entry of parsed.entries) {
    const prevHash = seenHashes[entry.id];
    const alreadyReadUnchanged = Boolean(prevHash && prevHash === entry.hash);

    if (entry.num > sinceNum) {
      if (alreadyReadUnchanged && entry.length >= longEntryThreshold) {
        pointerCount++;
        outputEntries.push({
          id: entry.id,
          hash: entry.hash,
          status: `unchanged@${entry.hash}`,
          length: entry.length,
          pointer: true
        });
      } else {
        newCount++;
        outputEntries.push({
          id: entry.id,
          hash: entry.hash,
          ts: entry.ts,
          author: entry.author,
          bot: entry.bot,
          title: entry.title,
          heading: entry.heading,
          status: 'new',
          length: entry.length,
          body: sanitizeBridgeBody(entry.body)
        });
      }
      continue;
    }

    // Older entry (entry.num <= sinceNum)
    if (prevHash && prevHash !== entry.hash) {
      updatedCount++;
      outputEntries.push({
        id: entry.id,
        hash: entry.hash,
        previousHash: prevHash,
        ts: entry.ts,
        author: entry.author,
        bot: entry.bot,
        title: entry.title,
        heading: entry.heading,
        status: `updated@${entry.hash}`,
        length: entry.length,
        body: sanitizeBridgeBody(entry.body)
      });
      continue;
    }

    if (includeContext) {
      if (alreadyReadUnchanged && entry.length >= longEntryThreshold) {
        pointerCount++;
        outputEntries.push({
          id: entry.id,
          hash: entry.hash,
          author: entry.author,
          heading: entry.heading,
          status: `unchanged@${entry.hash}`,
          length: entry.length,
          pointer: true
        });
      } else {
        stubCount++;
        outputEntries.push({
          id: entry.id,
          hash: entry.hash,
          author: entry.author,
          heading: entry.heading,
          status: `unchanged@${entry.hash}`,
          length: entry.length
        });
      }
    }
  }

  return {
    mode: 'delta',
    reader: normalizedReader,
    since: effectiveSince,
    headId: parsed.headId,
    totalEntries: parsed.entries.length,
    newCount,
    updatedCount,
    pointerCount,
    stubCount,
    digest: parsed.digest,
    entries: outputEntries
  };
}

/**
 * Format a delta read result into a compact, readable text payload for MCP responses.
 */
export function formatBridgeDeltaText(result) {
  if (!result) return '';
  if (result.mode === 'raw') return result.raw;

  const lines = [];
  lines.push(
    `[Bridge Delta] reader=${result.reader || 'none'} since=${result.since || 'BEGIN'} head=${result.headId || 'EMPTY'} total=${result.totalEntries} new=${result.newCount} updated=${result.updatedCount}`
  );

  if (result.digest && (!result.since || result.newCount > 0 || result.updatedCount > 0)) {
    lines.push('');
    lines.push(result.digest);
  }

  if (result.entries.length === 0) {
    lines.push('');
    lines.push('(No new or updated bridge entries since watermark.)');
    return lines.join('\n');
  }

  for (const item of result.entries) {
    lines.push('');
    if (item.pointer) {
      lines.push(`- ${item.id} (${item.status}, ${item.length} chars, pointer)`);
    } else if (item.status && item.status.startsWith('unchanged@')) {
      lines.push(`- ${item.id} | ${item.author} | ${item.heading} (${item.status})`);
    } else {
      lines.push(`### [${item.id} ${item.hash}] (${item.status}) ${item.author}: ${item.title} [${item.ts}]`);
      lines.push(item.body);
    }
  }

  return lines.join('\n');
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquireLock(
  lockPath,
  { staleLockMs = DEFAULT_STALE_LOCK_MS, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}
) {
  const deadline = Date.now() + lockTimeoutMs;
  let backoff = 20;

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
      backoff = Math.min(backoff * 2, 200);
    }
  }
}

function releaseLock(lockPath) {
  try {
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  } catch {}
}

const WRITER_META_RE = /\n?<!--\s*cahoots-writer:\s*([a-z0-9_-]+)\s*-->\s*$/i;

function inferWriter(sender, explicitWriter = null) {
  if (explicitWriter && String(explicitWriter).trim()) {
    return String(explicitWriter).trim().toLowerCase();
  }
  const s = String(sender || '');
  if (/antigravity|gemini/i.test(s)) return 'gemini';
  if (/claude/i.test(s)) return 'claude';
  return 'cahoots';
}

function normalizeSender(sender) {
  const raw = String(sender || '').trim();
  if (!raw) {
    throw new Error('sender is required for appendBridgeEntry (use appendGeminiBridgeEntry for Gemini)');
  }
  if (/^From\s+/i.test(raw)) return raw;
  return `From ${raw}`;
}

/**
 * Append a new stamped entry to the bridge under an exclusive file lock.
 * Append-only: even when expectedHead has moved, appends cleanly and reports HEAD_MOVED + unseenIds.
 */
export async function appendBridgeEntry({
  bridgeFile,
  sender,
  writer = null,
  title = 'Update',
  body = '',
  expectedHead = null,
  now = null,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
} = {}) {
  if (!bridgeFile) {
    throw new Error('bridgeFile is required for appendBridgeEntry');
  }
  const formattedSender = normalizeSender(sender);
  const resolvedWriter = inferWriter(formattedSender, writer);

  const resolvedBridge = path.resolve(bridgeFile);
  const dir = path.dirname(resolvedBridge);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${resolvedBridge}.lock`;

  const locked = await acquireLock(lockPath, { staleLockMs, lockTimeoutMs });
  if (!locked) {
    throw new Error(`Could not acquire bridge lock within ${lockTimeoutMs}ms: ${lockPath}`);
  }

  try {
    if (!fs.existsSync(resolvedBridge)) {
      fs.writeFileSync(resolvedBridge, '# Claude <-> Antigravity Shared Bridge\n\n', 'utf8');
    }

    const rawBefore = fs.readFileSync(resolvedBridge, 'utf8');
    const parsed = parseBridgeEntries(rawBefore);
    const previousHead = parsed.headId;
    const headNum = parsed.headNum;

    let status = 'OK';
    let unseenIds = [];
    if (expectedHead !== null && expectedHead !== undefined && String(expectedHead).trim() !== '') {
      const cleanExpected = String(expectedHead).trim().toUpperCase();
      const expectedNum = parseEntryIdNum(cleanExpected);
      if (expectedNum === null) {
        throw new Error(`Invalid expectedHead format: ${expectedHead} (expected B-XXXXXX)`);
      }
      if (headNum > expectedNum) {
        status = 'HEAD_MOVED';
        unseenIds = parsed.entries.filter(e => e.num > expectedNum).map(e => e.id);
      }
    }

    const entryNum = headNum + 1;
    const entryId = formatEntryId(entryNum);
    const cleanBody = String(body ?? '').replace(/\r\n/g, '\n').replace(WRITER_META_RE, '').trimEnd();
    const writerTag = `<!-- cahoots-writer: ${resolvedWriter} -->`;
    const storedBody = cleanBody ? `${cleanBody}\n${writerTag}` : writerTag;
    const hash = computeEntryHash(cleanBody);
    const ts = (now ? (now instanceof Date ? now : new Date(now)) : new Date()).toISOString();
    const cleanTitle = String(title || 'Update').replace(/[\r\n]+/g, ' ').trim();

    const prefix = rawBefore.length === 0
      ? ''
      : rawBefore.endsWith('\n\n') || rawBefore.endsWith('\r\n\r\n')
        ? ''
        : rawBefore.endsWith('\n')
          ? '\n'
          : '\n\n';

    const entryBlock = `${prefix}## [${ts}] [${entryId} ${hash}] ${formattedSender}: ${cleanTitle}\n${storedBody}\n`;
    fs.appendFileSync(resolvedBridge, entryBlock, 'utf8');

    return {
      ok: true,
      status,
      entryId,
      hash,
      sender: formattedSender,
      writer: resolvedWriter,
      previousHead,
      unseenIds,
      ts
    };
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * Dedicated Gemini/Antigravity bridge writer.
 * Always writes heading "From Antigravity (Gemini): <title>" and stamps writer="gemini".
 */
export async function appendGeminiBridgeEntry({
  bridgeFile,
  title = 'Update',
  body = '',
  expectedHead = null,
  now = null,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
} = {}) {
  return appendBridgeEntry({
    bridgeFile,
    sender: 'From Antigravity (Gemini)',
    writer: 'gemini',
    title,
    body,
    expectedHead,
    now,
    staleLockMs,
    lockTimeoutMs
  });
}

/**
 * One-time idempotent migration under the exclusive bridge lock:
 * stamps every legacy unstamped entry heading with `[B-XXXXXX h_xxxxxxxx]`
 * in current order so IDs survive monthly archive rollovers without shifting.
 * Leaves all entry bodies, line endings, headers, and already-stamped headings untouched.
 */
export async function stampLegacyBridgeEntries({
  bridgeFile,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
} = {}) {
  if (!bridgeFile) {
    throw new Error('bridgeFile is required for stampLegacyBridgeEntries');
  }
  const resolvedBridge = path.resolve(bridgeFile);
  if (!fs.existsSync(resolvedBridge)) {
    return {
      ok: true,
      skipped: true,
      reason: 'missing_bridge_file',
      stamped: 0,
      alreadyStamped: 0,
      beforeCount: 0,
      afterCount: 0,
      headId: null
    };
  }

  const lockPath = `${resolvedBridge}.lock`;
  const locked = await acquireLock(lockPath, { staleLockMs, lockTimeoutMs });
  if (!locked) {
    throw new Error(`Could not acquire bridge lock within ${lockTimeoutMs}ms: ${lockPath}`);
  }

  try {
    const rawBefore = fs.readFileSync(resolvedBridge, 'utf8');
    const parsedBefore = parseBridgeEntries(rawBefore);
    const beforeCount = parsedBefore.entries.length;
    const unstampedCount = parsedBefore.entries.filter(e => !e.stamped).length;
    const alreadyStamped = beforeCount - unstampedCount;

    if (unstampedCount === 0) {
      return {
        ok: true,
        skipped: true,
        reason: 'already_stamped',
        stamped: 0,
        alreadyStamped,
        beforeCount,
        afterCount: beforeCount,
        headId: parsedBefore.headId
      };
    }

    const re = new RegExp(ENTRY_HEADING_RE.source, 'gm');
    const pieces = [];
    let lastIndex = 0;
    let entryIdx = 0;
    let m;

    while ((m = re.exec(rawBefore)) !== null) {
      const entry = parsedBefore.entries[entryIdx++];
      if (!entry) {
        throw new Error('Bridge heading alignment mismatch during legacy stamp migration');
      }
      pieces.push(rawBefore.slice(lastIndex, m.index));
      if (entry.stamped) {
        pieces.push(m[0]);
      } else {
        const trailingCr = m[0].endsWith('\r') ? '\r' : '';
        const cleanTitle = m[5].replace(/\r$/, '');
        pieces.push(`## [${m[1]}] [${entry.id} ${entry.hash}] ${m[4]}: ${cleanTitle}${trailingCr}`);
      }
      lastIndex = m.index + m[0].length;
    }
    pieces.push(rawBefore.slice(lastIndex));

    const nextRaw = pieces.join('');
    const parsedAfter = parseBridgeEntries(nextRaw);

    if (parsedAfter.entries.length !== beforeCount) {
      throw new Error(
        `Legacy stamp count mismatch: before=${beforeCount}, after=${parsedAfter.entries.length}`
      );
    }

    for (let i = 0; i < beforeCount; i++) {
      const a = parsedBefore.entries[i];
      const b = parsedAfter.entries[i];
      if (!b.stamped || b.id !== a.id || b.hash !== a.hash || b.body !== a.body) {
        throw new Error(
          `Legacy stamp verification failed at index ${i} (${a.id}): id/hash/body mismatch`
        );
      }
    }

    atomicWriteFileSync(resolvedBridge, nextRaw);

    return {
      ok: true,
      skipped: false,
      stamped: unstampedCount,
      alreadyStamped,
      beforeCount,
      afterCount: parsedAfter.entries.length,
      headId: parsedAfter.headId
    };
  } finally {
    releaseLock(lockPath);
  }
}
