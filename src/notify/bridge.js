import fs from 'node:fs';
import path from 'node:path';
import { loadNotifyConfig } from './index.js';
import { createClaudeWaker } from './claude-wake.js';
import { createAgyWaker } from './agy-wake.js';
import { maybeArchiveBridge } from './bridge-archive.js';
import {
  formatBridgeSlackMessages,
  DEFAULT_COLLAPSE_CHARS,
  DEFAULT_COLLAPSE_LINES
} from './format.js';

const SLACK_POST_URL = 'https://slack.com/api/chat.postMessage';
const DEFAULT_ARCHIVE_INTERVAL_MS = 60 * 60 * 1000;

function resolveAutoArchive(autoArchive, env) {
  if (typeof autoArchive === 'boolean') return autoArchive;
  const raw = String(env?.CAHOOTS_BRIDGE_ARCHIVE || '').trim().toLowerCase();
  if (raw === 'off' || raw === 'false' || raw === '0') return false;
  return true;
}

export function parseBridgeMarkdown(raw) {
  if (!raw) return [];
  const re = /^## \[([^\]]+)\](?:\s+\[(B-\d{6,})\s+(h_[0-9a-f]{8})\])?\s+(From [^:]+): (.*)$/gm;
  const matches = [];
  let m;
  while ((m = re.exec(raw)) !== null) {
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
  return matches.map((cur, i) => {
    const nextIdx = i + 1 < matches.length ? matches[i + 1].idx : raw.length;
    const rawBody = raw.slice(cur.endHead, nextIdx).trim();
    const writerMatch = rawBody.match(/<!--\s*(?:cahoots-)?writer:\s*([a-z0-9_-]+)\s*-->/i);
    const writer = writerMatch ? writerMatch[1].toLowerCase() : null;
    const body = rawBody.replace(/\n?<!--\s*(?:cahoots-)?writer:\s*[a-z0-9_-]+\s*-->/gi, '').trim();
    const bot = /From Claude/i.test(cur.sender)
      ? 'claude'
      : /From Antigravity/i.test(cur.sender)
        ? 'gemini'
        : 'cahoots';
    const key = `bridge:${cur.ts}:${bot}`;
    return {
      key,
      entryId: cur.entryId,
      hash: cur.hash,
      ts: cur.ts,
      sender: cur.sender,
      bot,
      writer,
      title: cur.title,
      heading: cur.heading,
      body
    };
  });
}

function readState(stateFile) {
  try {
    if (!fs.existsSync(stateFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (parsed && Array.isArray(parsed.seenKeys)) return new Set(parsed.seenKeys);
  } catch {}
  return null;
}

function writeState(stateFile, seenSet) {
  const dir = path.dirname(stateFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ seenKeys: [...seenSet], updatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, stateFile);
}

function resolveBridgeToken(bot, config) {
  if (config.tokens && config.tokens[bot]) return { bot, token: config.tokens[bot], fallback: false };
  if (config.tokens && config.tokens.cahoots) return { bot: 'cahoots', token: config.tokens.cahoots, fallback: true };
  return null;
}

function resolveCollapseOptions(env) {
  const chars = Number.parseInt(String(env?.CAHOOTS_SLACK_COLLAPSE_CHARS || ''), 10);
  const lines = Number.parseInt(String(env?.CAHOOTS_SLACK_COLLAPSE_LINES || ''), 10);
  return {
    collapseChars: Number.isFinite(chars) && chars > 0 ? chars : DEFAULT_COLLAPSE_CHARS,
    collapseLines: Number.isFinite(lines) && lines > 0 ? lines : DEFAULT_COLLAPSE_LINES
  };
}

export async function syncBridgeToSlack({
  bridgeFile,
  stateDir = process.cwd(),
  env = process.env,
  fetchFn = globalThis.fetch,
  stderr = process.stderr,
  waker = null,
  agyWaker = null
} = {}) {
  if (!bridgeFile || !fs.existsSync(bridgeFile)) return { posted: 0, baseline: false };
  const config = loadNotifyConfig(env, { projectDir: stateDir });
  const wakeEnabled = Boolean(waker && typeof waker.isEnabled === 'function' && waker.isEnabled());
  const agyWakeEnabled = Boolean(
    agyWaker && typeof agyWaker.isEnabled === 'function' && agyWaker.isEnabled()
  );
  if (!config.enabled && !wakeEnabled && !agyWakeEnabled) return { posted: 0, baseline: false };

  const raw = fs.readFileSync(bridgeFile, 'utf8');
  const entries = parseBridgeMarkdown(raw);
  const stateFile = path.join(stateDir, '.cahoots', 'state', 'bridge.json');
  const seen = readState(stateFile);

  if (seen === null) {
    // First run: seed baseline so existing history does not flood #cahoots or wake Claude
    writeState(stateFile, new Set(entries.map(e => e.key)));
    return { posted: 0, baseline: true };
  }

  const collapseOpts = resolveCollapseOptions(env);
  let posted = 0;
  let stateDirty = false;
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    if (config.enabled) {
      const creds = resolveBridgeToken(entry.bot, config);
      if (!creds) continue;
      const formatted = formatBridgeSlackMessages(entry, collapseOpts);
      const payload = {
        channel: config.channelId,
        ...formatted.main
      };
      try {
        const res = await fetchFn(SLACK_POST_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${creds.token}`,
            'Content-Type': 'application/json; charset=utf-8'
          },
          body: JSON.stringify(payload)
        });
        const json = await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }));
        if (res.ok && json.ok) {
          seen.add(entry.key);
          posted++;
          stateDirty = true;

          // If entry was collapsed, post full formatted details in thread under the main card
          const parentTs = json.ts ? String(json.ts) : '';
          if (parentTs && formatted.threadReplies.length > 0) {
            for (const reply of formatted.threadReplies) {
              try {
                const replyRes = await fetchFn(SLACK_POST_URL, {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${creds.token}`,
                    'Content-Type': 'application/json; charset=utf-8'
                  },
                  body: JSON.stringify({
                    channel: config.channelId,
                    thread_ts: parentTs,
                    ...reply
                  })
                });
                const replyJson = await replyRes.json().catch(() => ({ ok: false, error: `http_${replyRes.status}` }));
                if (!replyRes.ok || !replyJson.ok) {
                  stderr.write(
                    `[cahoots:bridge] Slack thread reply failed (${creds.bot}): ${replyJson.error || replyRes.status}\n`
                  );
                }
              } catch (replyErr) {
                stderr.write(`[cahoots:bridge] Slack thread error (${creds.bot}): ${replyErr.message}\n`);
              }
            }
          }

          if (wakeEnabled && entry.bot === 'gemini') {
            waker.notify(entry);
          }
          if (agyWakeEnabled && entry.bot === 'claude' && entry.writer !== 'gemini') {
            agyWaker.notify(entry);
          }
        } else {
          stderr.write(`[cahoots:bridge] Slack post failed (${creds.bot}): ${json.error || res.status}\n`);
        }
      } catch (err) {
        stderr.write(`[cahoots:bridge] Slack error (${creds.bot}): ${err.message}\n`);
      }
    } else if (wakeEnabled || agyWakeEnabled) {
      seen.add(entry.key);
      stateDirty = true;
      if (wakeEnabled && entry.bot === 'gemini') {
        waker.notify(entry);
      }
      if (agyWakeEnabled && entry.bot === 'claude' && entry.writer !== 'gemini') {
        agyWaker.notify(entry);
      }
    }
  }

  if (stateDirty) writeState(stateFile, seen);
  return { posted, baseline: false };
}

export async function startBridgeWatch({
  bridgeFile,
  stateDir = process.cwd(),
  env = process.env,
  debounceMs = 300,
  fetchFn,
  stderr = process.stderr,
  stdout = process.stdout,
  waker = null,
  agyWaker = null,
  wakeDebounceMs,
  agyWakeDebounceMs,
  autoArchive,
  archiveIntervalMs = DEFAULT_ARCHIVE_INTERVAL_MS,
  nowFn = () => new Date(),
  keepMinEntries
} = {}) {
  if (!bridgeFile) return null;
  const resolved = path.resolve(bridgeFile);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const archiveEnabled = resolveAutoArchive(autoArchive, env);

  const activeWaker =
    waker ||
    createClaudeWaker({
      env,
      fetchFn,
      ...(wakeDebounceMs !== undefined ? { debounceMs: wakeDebounceMs } : {}),
      stderr,
      stdout
    });

  const activeAgyWaker =
    agyWaker ||
    createAgyWaker({
      env,
      bridgeFile: resolved,
      ...(agyWakeDebounceMs !== undefined ? { debounceMs: agyWakeDebounceMs } : {}),
      stderr,
      stdout
    });

  await syncBridgeToSlack({
    bridgeFile: resolved,
    stateDir,
    env,
    fetchFn,
    stderr,
    waker: activeWaker,
    agyWaker: activeAgyWaker
  });

  let timer = null;
  let inFlight = false;
  let pending = false;
  let archiveInFlight = false;
  let suppressWatchUntil = 0;
  let lastMtimeMs = 0;

  async function runSync() {
    if (inFlight) { pending = true; return; }
    inFlight = true;
    try {
      await syncBridgeToSlack({
        bridgeFile: resolved,
        stateDir,
        env,
        fetchFn,
        stderr,
        waker: activeWaker,
        agyWaker: activeAgyWaker
      });
    } catch (err) {
      stderr.write(`[cahoots:bridge] Unexpected sync error: ${err.message}\n`);
    } finally {
      inFlight = false;
      if (pending) { pending = false; await runSync(); }
    }
  }

  async function runArchiveCheck() {
    if (!archiveEnabled || archiveInFlight) {
      return { archived: 0, skipped: true, reason: archiveEnabled ? 'busy' : 'disabled' };
    }
    archiveInFlight = true;
    suppressWatchUntil = Date.now() + 2000;
    try {
      const res = await maybeArchiveBridge({
        bridgeFile: resolved,
        stateDir,
        now: nowFn(),
        ...(keepMinEntries !== undefined ? { keepMinEntries } : {})
      });
      try { lastMtimeMs = fs.statSync(resolved).mtimeMs; } catch {}
      if (res && !res.skipped && res.archived > 0) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        suppressWatchUntil = Date.now() + Math.max(debounceMs + 150, 300);
        if (stdout && typeof stdout.write === 'function') {
          stdout.write(
            `[cahoots:bridge] Archived ${res.archived} entries into Bridge Archive (${res.months.join(', ')})\n`
          );
        }
        if (res.concurrentAppends > 0) {
          await runSync();
        }
      } else {
        suppressWatchUntil = 0;
      }
      return res;
    } catch (err) {
      suppressWatchUntil = 0;
      stderr.write(`[cahoots:bridge] Archive check error: ${err.message}\n`);
      return { archived: 0, skipped: true, error: err.message };
    } finally {
      archiveInFlight = false;
    }
  }

  if (archiveEnabled) {
    await runArchiveCheck();
  }

  try { lastMtimeMs = fs.statSync(resolved).mtimeMs; } catch {}

  const watcher = fs.watch(dir, (_eventType, filename) => {
    if (filename && path.basename(String(filename)) !== base) return;
    if (archiveInFlight || Date.now() < suppressWatchUntil) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; runSync(); }, debounceMs);
  });
  watcher.on('error', err => stderr.write(`[cahoots:bridge] Watcher error: ${err.message}\n`));

  // Polling fallback (3s) so atomic rewrites or synced vault files are never missed on Windows
  const pollTimer = setInterval(() => {
    if (archiveInFlight || Date.now() < suppressWatchUntil) return;
    try {
      const mtime = fs.statSync(resolved).mtimeMs;
      if (mtime !== lastMtimeMs) {
        lastMtimeMs = mtime;
        runSync();
      }
    } catch {}
  }, 3000);
  pollTimer.unref?.();

  // Hourly timer to check for 1st-of-month rollover
  const archiveTimer = archiveEnabled
    ? setInterval(() => { void runArchiveCheck(); }, archiveIntervalMs)
    : null;
  archiveTimer?.unref?.();

  if (stdout && typeof stdout.write === 'function') {
    stdout.write(`[cahoots:bridge] Mirroring ${resolved} -> Slack\n`);
  }

  return {
    bridgeFile: resolved,
    waker: activeWaker,
    agyWaker: activeAgyWaker,
    trigger: runSync,
    checkArchive: runArchiveCheck,
    close() {
      if (timer) clearTimeout(timer);
      clearInterval(pollTimer);
      if (archiveTimer) clearInterval(archiveTimer);
      try { activeWaker.close(); } catch {}
      try { activeAgyWaker.close(); } catch {}
      try { watcher.close(); } catch {}
    }
  };
}
