import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { parseLedger } from '../parser.js';
import { diffLedger, collectAllEventKeys, DEFAULT_ENABLED_EVENTS } from '../events.js';
import { parseBotMap } from './bots.js';
import { postEvents } from './slack.js';

export function getNotifyStatePath(projectDir = process.cwd()) {
  return path.join(path.resolve(projectDir), '.cahoots', 'state', 'notify.json');
}

export function getSlackStatePath(projectDir = process.cwd()) {
  return path.join(path.resolve(projectDir), '.cahoots', 'state', 'slack.json');
}

export function loadSlackState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { threads: {} };
  }
  try {
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const threads = data && typeof data.threads === 'object' && data.threads && !Array.isArray(data.threads)
      ? { ...data.threads }
      : {};
    return { threads };
  } catch {
    return { threads: {} };
  }
}

export function saveSlackState(statePath, state) {
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const payload = JSON.stringify(
    {
      version: 1,
      updatedAt: new Date().toISOString(),
      threads: state?.threads || {}
    },
    null,
    2
  );
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

/**
 * Load Slack notification configuration from environment variables.
 * Notifications are disabled unless a channel ID and at least one bot token are set.
 */
export function loadNotifyConfig(env = process.env, { projectDir = process.cwd() } = {}) {
  const tokens = {
    claude: (env.CAHOOTS_SLACK_TOKEN_CLAUDE || '').trim(),
    gemini: (env.CAHOOTS_SLACK_TOKEN_GEMINI || '').trim(),
    cahoots: (env.CAHOOTS_SLACK_TOKEN_CAHOOTS || '').trim()
  };

  const channelId = (env.CAHOOTS_SLACK_CHANNEL_ID || '').trim();
  const hasAnyToken = Boolean(tokens.claude || tokens.gemini || tokens.cahoots);
  const enabled = Boolean(hasAnyToken && channelId);

  const rawEvents = (env.CAHOOTS_SLACK_EVENTS || '').trim();
  const events = rawEvents
    ? rawEvents.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    : [...DEFAULT_ENABLED_EVENTS];

  const label = (env.CAHOOTS_SLACK_LABEL || '').trim() || path.basename(path.resolve(projectDir));
  const botMap = parseBotMap(env.CAHOOTS_SLACK_BOT_MAP || '');

  return {
    enabled,
    tokens,
    channelId,
    botMap,
    events,
    label
  };
}

export function loadNotifyState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { exists: false, seen: new Set() };
  }
  try {
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const list = Array.isArray(data?.seen) ? data.seen : [];
    return { exists: true, seen: new Set(list) };
  } catch {
    return { exists: true, seen: new Set() };
  }
}

export function saveNotifyState(statePath, seenSet) {
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const payload = JSON.stringify(
    {
      version: 1,
      updatedAt: new Date().toISOString(),
      seen: Array.from(seenSet)
    },
    null,
    2
  );
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

export function getShortGitSha(projectDir = process.cwd()) {
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

/**
 * Parse, diff, dedupe against .cahoots/state/notify.json, and post new events to Slack.
 * - When no tokens/channel are configured, makes zero network calls.
 * - On first run with no state file (when seedBaselineIfMissing is true), records
 *   all existing keys as baseline and posts nothing.
 */
export async function notify(prevRaw, nextRaw, ctx = {}) {
  const projectDir = ctx.projectDir || process.cwd();
  const env = ctx.env || process.env;
  const config = ctx.config || loadNotifyConfig(env, { projectDir });

  if (!config.enabled) {
    return { enabled: false, baseline: false, posted: [], failed: [], skipped: [] };
  }

  const nextLedger = typeof nextRaw === 'string' ? parseLedger(nextRaw) : nextRaw;
  if (!nextLedger) {
    return { enabled: true, baseline: false, posted: [], failed: [], skipped: [] };
  }

  const statePath = ctx.statePath || getNotifyStatePath(projectDir);
  const state = loadNotifyState(statePath);
  const seedBaselineIfMissing = ctx.seedBaselineIfMissing !== false;

  if (!state.exists && seedBaselineIfMissing) {
    const baselineKeys = collectAllEventKeys(nextLedger);
    for (const key of baselineKeys) {
      state.seen.add(key);
    }
    saveNotifyState(statePath, state.seen);
    return { enabled: true, baseline: true, posted: [], failed: [], skipped: [] };
  }

  const prevLedger = prevRaw == null
    ? null
    : (typeof prevRaw === 'string' ? parseLedger(prevRaw) : prevRaw);

  const enabledTypes = new Set(config.events || DEFAULT_ENABLED_EVENTS);
  const allEvents = diffLedger(prevLedger, nextLedger);
  const eventsToPost = allEvents.filter(
    ev => enabledTypes.has(ev.type) && !state.seen.has(ev.key)
  );

  if (eventsToPost.length === 0) {
    return { enabled: true, baseline: false, posted: [], failed: [], skipped: [] };
  }

  const gitSha = ctx.gitSha !== undefined ? ctx.gitSha : getShortGitSha(projectDir);
  const slackStatePath = ctx.slackStatePath || getSlackStatePath(projectDir);
  const slackState = loadSlackState(slackStatePath);

  const result = await postEvents(
    eventsToPost,
    {
      ...config,
      projectDir: path.resolve(projectDir),
      roster: nextLedger.roster || [],
      gitSha
    },
    {
      fetchFn: ctx.fetchFn,
      stderr: ctx.stderr,
      timeoutMs: ctx.timeoutMs,
      sleepFn: ctx.sleepFn,
      slackState
    }
  );

  if (result.slackStateChanged) {
    const latestSlackState = loadSlackState(slackStatePath);
    latestSlackState.threads = {
      ...latestSlackState.threads,
      ...slackState.threads
    };
    saveSlackState(slackStatePath, latestSlackState);
  }

  if (result.posted.length > 0) {
    // Re-read state before saving to minimize lost updates if companion + watcher run concurrently
    const latestState = loadNotifyState(statePath);
    for (const key of state.seen) {
      latestState.seen.add(key);
    }
    for (const key of result.posted) {
      latestState.seen.add(key);
    }
    saveNotifyState(statePath, latestState.seen);
  }

  return {
    enabled: true,
    baseline: false,
    ...result
  };
}
