import { spawn } from 'node:child_process';

export const DEFAULT_AGY_DEBOUNCE_MS = 60_000;
export const DEFAULT_AGY_MAX_PER_HOUR = 10;
export const DEFAULT_AGY_TIMEOUT_MS = 15 * 60 * 1000;
const WINDOW_MS = 60 * 60 * 1000;

function isTruthyFlag(val) {
  const s = String(val ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function isGeminiAuthored(entry) {
  const writer = String(entry?.writer ?? entry?.author ?? entry?.source ?? '').trim().toLowerCase();
  if (writer === 'gemini' || writer === 'antigravity') return true;
  const body = String(entry?.body ?? '');
  if (/<!--\s*(?:cahoots-)?writer:\s*(?:gemini|antigravity)\s*-->/i.test(body)) return true;
  return false;
}

function extractClaudeHeading(entryOrHeading) {
  if (typeof entryOrHeading === 'string') {
    const firstLine = entryOrHeading.split(/\r?\n/)[0].trim();
    return firstLine || null;
  }
  if (!entryOrHeading || typeof entryOrHeading !== 'object') {
    return null;
  }
  if (isGeminiAuthored(entryOrHeading)) {
    return null;
  }
  if (entryOrHeading.bot !== 'claude') {
    return null;
  }
  if (typeof entryOrHeading.heading === 'string' && entryOrHeading.heading.trim()) {
    return entryOrHeading.heading.split(/\r?\n/)[0].trim();
  }
  if (entryOrHeading.ts && entryOrHeading.sender) {
    const title = entryOrHeading.title ? String(entryOrHeading.title).split(/\r?\n/)[0].trim() : '';
    return `## [${entryOrHeading.ts}] ${entryOrHeading.sender}: ${title}`.trim();
  }
  return null;
}

export function buildAgyWakePrompt({ bridgeFile, headingLine }) {
  const safeBridge = String(bridgeFile || 'bridge.md').trim();
  const safeHeading = String(headingLine || '').replace(/[\r\n]+/g, ' ').trim();
  return [
    'Automated wake from Cahoots: a new From Claude entry landed on the shared bridge.',
    `Latest heading: ${safeHeading}`,
    `Bridge file: ${safeBridge}`,
    'Instructions:',
    '1. Run a stateful delta read with reader: "gemini" using readBridgeDelta from C:\\Projects\\cahoots\\src\\notify\\bridge-delta.js.',
    '2. If there are no unread From Claude entries, stop immediately.',
    '3. Handle read-only verification checks, status questions, or explicitly operator-approved tasks using live evidence.',
    '4. Guardrails: NEVER restart host services, deploy to production, force-push, delete files outside a repo, roll over the live bridge, or read private credential stores without the operator\'s explicit approval. Mark anything needing approval with "NEEDS HUMAN:".',
    '5. Append a stamped reply via appendBridgeEntry({ bridgeFile, sender: "From Antigravity (Gemini, ThinkStation)", writer: "gemini", title, body, expectedHead }) from C:\\Projects\\cahoots\\src\\notify\\bridge-delta.js and advance Gemini\'s watermark via await markBridgeRead({ bridgeFile, reader: "gemini", entryId: appended.entryId }).'
  ].join('\n');
}

/**
 * Create a debounced, rate-capped, single-flight waker that spawns headless `agy -p`
 * with shell: false when new From Claude bridge entries arrive.
 * Clean no-op when CAHOOTS_AGY_WAKE is not enabled.
 */
export function createAgyWaker({
  env = process.env,
  bridgeFile = '',
  spawnFn = spawn,
  debounceMs = DEFAULT_AGY_DEBOUNCE_MS,
  maxPerHour = DEFAULT_AGY_MAX_PER_HOUR,
  timeoutMs = DEFAULT_AGY_TIMEOUT_MS,
  nowFn = Date.now,
  stderr = process.stderr,
  stdout = process.stdout
} = {}) {
  const enabled = isTruthyFlag(env?.CAHOOTS_AGY_WAKE);
  const bin = String(env?.CAHOOTS_AGY_BIN || 'agy').trim() || 'agy';
  const cwd = String(env?.CAHOOTS_AGY_CWD || '').trim() || process.cwd();
  const mode = String(env?.CAHOOTS_AGY_MODE || '').trim();

  let timer = null;
  let pendingHeading = null;
  let activeChild = null;
  let activeTimeout = null;
  let queuedAfterActive = null;
  let fireTimestamps = [];

  function isEnabled() {
    return enabled;
  }

  function pruneWindow(now) {
    fireTimestamps = fireTimestamps.filter(ts => now - ts < WINDOW_MS);
  }

  function clearActiveTimeout() {
    if (activeTimeout) {
      clearTimeout(activeTimeout);
      activeTimeout = null;
    }
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!isEnabled() || !pendingHeading) {
      pendingHeading = null;
      return { fired: false, reason: !isEnabled() ? 'disabled' : 'nothing_pending' };
    }

    if (activeChild) {
      queuedAfterActive = pendingHeading;
      pendingHeading = null;
      return { fired: false, reason: 'busy_queued' };
    }

    const headingLine = pendingHeading;
    pendingHeading = null;

    const now = nowFn();
    pruneWindow(now);
    if (fireTimestamps.length >= maxPerHour) {
      stderr?.write?.(
        `[cahoots:agy-wake] Rate limit reached (${maxPerHour}/hr); skipping agy wake\n`
      );
      return { fired: false, reason: 'rate_limited' };
    }

    fireTimestamps.push(now);
    const prompt = buildAgyWakePrompt({ bridgeFile, headingLine });

    return await new Promise(resolve => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      let child;
      const spawnArgs = mode
        ? ['--mode', mode, '-p', prompt]
        : ['--dangerously-skip-permissions', '-p', prompt];
      try {
        child = spawnFn(bin, spawnArgs, {
          cwd,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch (err) {
        stderr?.write?.(`[cahoots:agy-wake] Failed to spawn ${bin}: ${err.message}\n`);
        return done({ fired: false, ok: false, error: err.message });
      }

      let outBuf = '';
      let errBuf = '';
      child.stdout?.on?.('data', chunk => {
        if (outBuf.length < 2000) outBuf += String(chunk).slice(0, 2000 - outBuf.length);
      });
      child.stderr?.on?.('data', chunk => {
        if (errBuf.length < 2000) errBuf += String(chunk).slice(0, 2000 - errBuf.length);
      });

      activeChild = child;
      stdout?.write?.(`[cahoots:agy-wake] Spawned ${bin} -p for Claude bridge entry\n`);

      activeTimeout = setTimeout(() => {
        if (activeChild === child) {
          stderr?.write?.(`[cahoots:agy-wake] Timed out after ${timeoutMs}ms; terminating ${bin}\n`);
          try { child.kill('SIGTERM'); } catch {}
        }
      }, timeoutMs);
      activeTimeout.unref?.();

      const onFinish = (ok, info) => {
        clearActiveTimeout();
        if (activeChild === child) activeChild = null;
        if (queuedAfterActive) {
          const next = queuedAfterActive;
          queuedAfterActive = null;
          notify(next);
        }
        done({ fired: true, ok, ...info });
      };

      child.once?.('error', err => {
        stderr?.write?.(`[cahoots:agy-wake] Process error (${bin}): ${err.message}\n`);
        onFinish(false, { error: err.message });
      });

      child.once?.('close', code => {
        if (errBuf.trim()) {
          stderr?.write?.(`[cahoots:agy-wake] ${bin} stderr: ${errBuf.trim().slice(0, 500)}\n`);
        }
        if (outBuf.trim()) {
          stdout?.write?.(`[cahoots:agy-wake] ${bin} stdout: ${outBuf.trim().slice(0, 500)}\n`);
        }
        if (code === 0) {
          stdout?.write?.(`[cahoots:agy-wake] ${bin} run completed (code=0)\n`);
          onFinish(true, { code });
        } else {
          stderr?.write?.(`[cahoots:agy-wake] ${bin} exited with code=${code}\n`);
          onFinish(false, { code });
        }
      });
    });
  }

  function notify(entryOrHeading) {
    if (!isEnabled()) return false;
    const headingLine = extractClaudeHeading(entryOrHeading);
    if (!headingLine) return false;

    if (activeChild) {
      queuedAfterActive = headingLine;
      return true;
    }

    pendingHeading = headingLine;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
    timer.unref?.();
    return true;
  }

  function close() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    clearActiveTimeout();
    pendingHeading = null;
    queuedAfterActive = null;
    if (activeChild) {
      try { activeChild.kill('SIGTERM'); } catch {}
      activeChild = null;
    }
  }

  return {
    isEnabled,
    notify,
    flush,
    close
  };
}
