import fs from 'node:fs';
import path from 'node:path';
import { parseLedger } from './parser.js';
import { loadNotifyConfig, notify } from './notify/index.js';
import { startBridgeWatch } from './notify/bridge.js';

export function discoverLedgerDirs(scanRoots = []) {
  const found = new Set();
  for (const rawRoot of scanRoots) {
    if (!rawRoot) continue;
    const root = path.resolve(rawRoot);
    if (!fs.existsSync(root)) continue;
    if (fs.existsSync(path.join(root, 'CAHOOTS.md'))) found.add(root);
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const sub = path.join(root, entry.name);
        if (fs.existsSync(path.join(sub, 'CAHOOTS.md'))) found.add(sub);
      }
    } catch {}
  }
  return [...found];
}

/**
 * Watch one or more directories containing CAHOOTS.md (plus optional dynamic scanRoots
 * and a shared Claude<->Antigravity bridge markdown file) and dispatch Slack notifications.
 * Never exits on parse or Slack errors.
 */
export async function startWatch({
  dirs = [process.cwd()],
  scanRoots = [],
  bridgeFile = '',
  scanIntervalMs = 30000,
  env = process.env,
  debounceMs = 250,
  fetchFn,
  stderr = process.stderr,
  stdout = process.stdout,
  timeoutMs,
  sleepFn
} = {}) {
  const envRoots = String(env.CAHOOTS_WATCH_ROOTS || '')
    .split(/[;,]/)
    .map(s => s.trim())
    .filter(Boolean);
  const resolvedScanRoots = [...new Set([...(scanRoots || []), ...envRoots].map(r => path.resolve(r)))];
  const initialDirs = (Array.isArray(dirs) && dirs.length > 0 ? dirs : [process.cwd()])
    .map(d => path.resolve(d));
  const discovered = discoverLedgerDirs(resolvedScanRoots);
  const resolvedDirs = [...new Set([...initialDirs, ...discovered])];

  const watchedSet = new Set();
  const watchers = [];
  const timers = new Set();

  async function attachDir(dir) {
    if (watchedSet.has(dir)) return;
    watchedSet.add(dir);
    if (!resolvedDirs.includes(dir)) resolvedDirs.push(dir);
    const ledgerPath = path.join(dir, 'CAHOOTS.md');
    const config = loadNotifyConfig(env, { projectDir: dir });

    let lastGoodRaw = null;
    let lastGoodLedger = null;
    let inFlight = false;
    let pending = false;

    async function handleLedgerRead(isStartup = false) {
      if (inFlight) {
        pending = true;
        return;
      }
      inFlight = true;
      try {
        if (!fs.existsSync(ledgerPath)) return;

        let nextRaw;
        try {
          nextRaw = fs.readFileSync(ledgerPath, 'utf8');
        } catch (err) {
          stderr.write(`[cahoots:watch] Could not read ${ledgerPath}: ${err.message}\n`);
          return;
        }

        if (!isStartup && nextRaw === lastGoodRaw) return;

        let parsed;
        try {
          parsed = parseLedger(nextRaw);
        } catch (err) {
          stderr.write(`[cahoots:watch] Parse error in ${ledgerPath}, keeping last good state: ${err.message}\n`);
          return;
        }

        const prevRaw = isStartup ? null : lastGoodRaw;
        let result = null;
        try {
          result = await notify(prevRaw, nextRaw, {
            projectDir: dir,
            env,
            config,
            fetchFn,
            stderr,
            timeoutMs,
            sleepFn
          });
        } catch (err) {
          stderr.write(`[cahoots:watch] Notify error for ${ledgerPath}: ${err.message}\n`);
        }

        // Advance lastGoodRaw unless there were failed deliveries (so failed keys retry on next change)
        if (!result || !result.failed || result.failed.length === 0) {
          lastGoodRaw = nextRaw;
          lastGoodLedger = parsed;
        } else if (lastGoodRaw === null) {
          // On startup, still record initial parse even if a delivery failed
          lastGoodRaw = nextRaw;
          lastGoodLedger = parsed;
        }
      } finally {
        inFlight = false;
        if (pending) {
          pending = false;
          await handleLedgerRead(false);
        }
      }
    }

    // Initial startup pass: seed baseline if no state file, or catch up without reposting seen keys
    await handleLedgerRead(true);

    let debounceTimer = null;
    let watcher = null;
    try {
      const watchTarget = fs.existsSync(dir) ? dir : ledgerPath;
      watcher = fs.watch(watchTarget, (_eventType, filename) => {
        if (filename && path.basename(String(filename)) !== 'CAHOOTS.md') {
          return;
        }
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          timers.delete(debounceTimer);
        }
        debounceTimer = setTimeout(() => {
          timers.delete(debounceTimer);
          handleLedgerRead(false).catch(err => {
            stderr.write(`[cahoots:watch] Unexpected error: ${err.message}\n`);
          });
        }, debounceMs);
        timers.add(debounceTimer);
      });

      watcher.on('error', err => {
        stderr.write(`[cahoots:watch] Watcher error on ${dir}: ${err.message}\n`);
      });

      watchers.push({
        dir,
        ledgerPath,
        watcher,
        getLastGoodLedger: () => lastGoodLedger,
        trigger: () => handleLedgerRead(false)
      });

      if (stdout && typeof stdout.write === 'function') {
        const mode = config.enabled ? `Slack -> ${config.channelId}` : 'notifications disabled (no Slack tokens/channel)';
        stdout.write(`[cahoots:watch] Watching ${ledgerPath} (${mode})\n`);
      }
    } catch (err) {
      stderr.write(`[cahoots:watch] Could not watch ${dir}: ${err.message}\n`);
    }
  }

  for (const dir of [...resolvedDirs]) {
    await attachDir(dir);
  }

  let rescanTimer = null;
  if (resolvedScanRoots.length > 0 && scanIntervalMs > 0) {
    rescanTimer = setInterval(() => {
      for (const d of discoverLedgerDirs(resolvedScanRoots)) {
        if (!watchedSet.has(d)) {
          attachDir(d).catch(() => {});
        }
      }
    }, scanIntervalMs);
    rescanTimer.unref?.();
  }

  const effectiveBridge = bridgeFile || String(env.CAHOOTS_BRIDGE_FILE || '').trim();
  let bridgeHandle = null;
  if (effectiveBridge && fs.existsSync(effectiveBridge)) {
    try {
      bridgeHandle = await startBridgeWatch({
        bridgeFile: effectiveBridge,
        stateDir: resolvedDirs[0] || process.cwd(),
        env,
        debounceMs,
        fetchFn,
        stderr,
        stdout
      });
    } catch (err) {
      stderr.write(`[cahoots:bridge] Could not start bridge watch: ${err.message}\n`);
    }
  }

  return {
    dirs: resolvedDirs,
    watchers,
    bridgeHandle,
    close() {
      if (rescanTimer) clearInterval(rescanTimer);
      try { bridgeHandle?.close(); } catch {}
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
      for (const entry of watchers) {
        try {
          entry.watcher.close();
        } catch {
          // ignore
        }
      }
    }
  };
}
