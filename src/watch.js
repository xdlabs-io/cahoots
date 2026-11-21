import fs from 'node:fs';
import path from 'node:path';
import { parseLedger } from './parser.js';
import { loadNotifyConfig, notify } from './notify/index.js';

/**
 * Watch one or more directories containing CAHOOTS.md and dispatch Slack notifications
 * on ledger changes. Never exits on parse or Slack errors.
 */
export async function startWatch({
  dirs = [process.cwd()],
  env = process.env,
  debounceMs = 250,
  fetchFn,
  stderr = process.stderr,
  stdout = process.stdout,
  timeoutMs,
  sleepFn
} = {}) {
  const resolvedDirs = (Array.isArray(dirs) && dirs.length > 0 ? dirs : [process.cwd()])
    .map(d => path.resolve(d));

  const watchers = [];
  const timers = new Set();

  for (const dir of resolvedDirs) {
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

  return {
    dirs: resolvedDirs,
    watchers,
    close() {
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
