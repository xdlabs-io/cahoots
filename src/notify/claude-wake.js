export const DEFAULT_CLAUDE_ROUTINE_FIRE_URL =
  'https://api.anthropic.com/v1/claude_code/routines/trig_01DmJLwo7aKh4yY2hS4h8FP9/fire';
export const DEFAULT_DEBOUNCE_MS = 120_000;
export const DEFAULT_MAX_PER_HOUR = 20;
export const DEFAULT_TIMEOUT_MS = 5_000;
const WINDOW_MS = 60 * 60 * 1000;

function sanitizeErrorMessage(message, token) {
  let msg = String(message || 'unknown error');
  if (token) {
    msg = msg.split(token).join('[REDACTED]');
  }
  return msg;
}

function extractHeadingLine(entryOrHeading) {
  if (typeof entryOrHeading === 'string') {
    const firstLine = entryOrHeading.split(/\r?\n/)[0].trim();
    return firstLine || null;
  }
  if (!entryOrHeading || typeof entryOrHeading !== 'object') {
    return null;
  }
  if (entryOrHeading.bot !== 'gemini') {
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

/**
 * Create a debounced, rate-capped waker that POSTs to Claude's routine fire URL
 * when new Antigravity (Gemini) bridge entries arrive.
 */
export function createClaudeWaker({
  env = process.env,
  fetchFn = globalThis.fetch,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  maxPerHour = DEFAULT_MAX_PER_HOUR,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  nowFn = Date.now,
  stderr = process.stderr,
  stdout = process.stdout
} = {}) {
  const token = String(env?.CLAUDE_ROUTINE_FIRE_TOKEN || '').trim();
  const url = String(env?.CLAUDE_ROUTINE_FIRE_URL || '').trim() || DEFAULT_CLAUDE_ROUTINE_FIRE_URL;

  let timer = null;
  let pendingHeading = null;
  let fireTimestamps = [];

  function isEnabled() {
    return Boolean(token);
  }

  function pruneWindow(now) {
    fireTimestamps = fireTimestamps.filter(ts => now - ts < WINDOW_MS);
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

    const headingLine = pendingHeading;
    pendingHeading = null;

    const now = nowFn();
    pruneWindow(now);
    if (fireTimestamps.length >= maxPerHour) {
      stderr?.write?.(
        `[cahoots:wake] Rate limit reached (${maxPerHour}/hr); skipping Claude routine wake\n`
      );
      return { fired: false, reason: 'rate_limited' };
    }

    fireTimestamps.push(now);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    timeoutId.unref?.();

    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': 'experimental-cc-routine-2026-04-01',
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ text: headingLine }),
        signal: controller.signal
      });
      if (res && res.ok) {
        stdout?.write?.(`[cahoots:wake] Fired Claude routine (status=${res.status})\n`);
        return { fired: true, ok: true, status: res.status };
      }
      const status = res?.status ?? 'unknown';
      stderr?.write?.(`[cahoots:wake] Claude routine fire failed (status=${status})\n`);
      return { fired: true, ok: false, status };
    } catch (err) {
      const safeMsg = sanitizeErrorMessage(
        err?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : err?.message,
        token
      );
      stderr?.write?.(`[cahoots:wake] Claude routine fire error: ${safeMsg}\n`);
      return { fired: false, ok: false, error: safeMsg };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  function notify(entryOrHeading) {
    if (!isEnabled()) return false;
    const headingLine = extractHeadingLine(entryOrHeading);
    if (!headingLine) return false;

    pendingHeading = headingLine;
    if (timer) {
      clearTimeout(timer);
    }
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
    pendingHeading = null;
  }

  return {
    isEnabled,
    notify,
    flush,
    close
  };
}
