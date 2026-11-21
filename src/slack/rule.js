import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseLedger, recordRulingInMarkdown } from '../parser.js';

const MAX_RULING_LENGTH = 500;
const VALID_GIT_MODES = new Set(['off', 'commit', 'commit-push']);

/**
 * Normalize CAHOOTS_RULING_GIT mode. Defaults to 'commit-push'.
 */
export function normalizeGitMode(value) {
  const clean = String(value || '').trim().toLowerCase();
  if (VALID_GIT_MODES.has(clean)) return clean;
  return 'commit-push';
}

/**
 * Load Phase 2 Slack Socket Mode and ruling authorization config from env.
 */
export function loadSlackConfig(env = process.env) {
  return {
    appToken: (env.CAHOOTS_SLACK_APP_TOKEN || '').trim(),
    botToken: (env.CAHOOTS_SLACK_TOKEN_CAHOOTS || '').trim(),
    channelId: (env.CAHOOTS_SLACK_CHANNEL_ID || '').trim(),
    rulerId: (env.CAHOOTS_SLACK_RULER_ID || '').trim(),
    teamId: (env.CAHOOTS_SLACK_TEAM_ID || '').trim(),
    gitMode: normalizeGitMode(env.CAHOOTS_RULING_GIT)
  };
}

/**
 * Sanitize ruling text so it cannot inject markdown headings, list items,
 * blockquotes, or multi-line records into CAHOOTS.md.
 * - Collapses newlines and whitespace to single spaces
 * - Strips leading '#', '-', '>' characters
 * - Truncates to 500 characters max
 */
export function sanitizeRulingText(text = '') {
  let clean = String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  clean = clean.replace(/^[#>\-\s]+/, '').trim();

  if (clean.length > MAX_RULING_LENGTH) {
    clean = clean.slice(0, MAX_RULING_LENGTH).trimEnd();
  }

  return clean;
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

function formatGitError(err) {
  if (!err) return 'git command failed';
  const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
  const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
  return stderr || stdout || err.message || 'git command failed';
}

function hasUpstream(cwd) {
  try {
    const out = runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).trim();
    return Boolean(out);
  } catch {
    return false;
  }
}

function hasAnyRemote(cwd) {
  try {
    const out = runGit(cwd, ['remote']).trim();
    return Boolean(out);
  } catch {
    return false;
  }
}

function getCurrentBranch(cwd) {
  return runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
}

function pullRebase(cwd) {
  if (hasUpstream(cwd)) {
    runGit(cwd, ['pull', '--rebase', '--autostash']);
  } else {
    const branch = getCurrentBranch(cwd);
    runGit(cwd, ['pull', '--rebase', '--autostash', 'origin', branch]);
  }
}

function pushCurrentBranch(cwd) {
  if (hasUpstream(cwd)) {
    runGit(cwd, ['push']);
  } else {
    const branch = getCurrentBranch(cwd);
    runGit(cwd, ['push', 'origin', branch]);
  }
}

function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Authorize, validate, apply, commit, and optionally push a Slack HUMAN RULING.
 */
export async function applyRuling({
  dir = process.cwd(),
  rfcId,
  optionKey = '',
  text = '',
  slackUserId,
  teamId,
  config = null,
  gitMode,
  env = process.env,
  date,
  onBeforePush = null
} = {}) {
  const effectiveConfig = config || loadSlackConfig(env);
  const expectedRulerId = String(effectiveConfig.rulerId || '').trim();
  const expectedTeamId = String(effectiveConfig.teamId || '').trim();

  // 1. Strict authorization check before reading or touching anything
  if (
    !expectedRulerId ||
    !expectedTeamId ||
    String(slackUserId || '').trim() !== expectedRulerId ||
    String(teamId || '').trim() !== expectedTeamId
  ) {
    return {
      ok: false,
      unauthorized: true,
      message: 'Not authorized'
    };
  }

  const targetRfcId = String(rfcId || '').trim();
  if (!targetRfcId) {
    return {
      ok: false,
      message: 'RFC ID is required.'
    };
  }

  const resolvedDir = path.resolve(dir || process.cwd());
  const ledgerPath = path.join(resolvedDir, 'CAHOOTS.md');
  const mode = normalizeGitMode(gitMode ?? effectiveConfig.gitMode ?? env?.CAHOOTS_RULING_GIT);

  // 2. Git pre-check: refuse if CAHOOTS.md has uncommitted local changes
  if (mode !== 'off') {
    let porcelain = '';
    try {
      porcelain = runGit(resolvedDir, ['status', '--porcelain', '--', 'CAHOOTS.md']).trim();
    } catch (err) {
      return {
        ok: false,
        message: 'Failed to inspect git status for CAHOOTS.md.',
        gitError: formatGitError(err)
      };
    }

    if (porcelain.length > 0) {
      return {
        ok: false,
        dirtyLedger: true,
        message: 'CAHOOTS.md has uncommitted local changes. Commit or stash them before ruling from Slack.'
      };
    }

    // Pull --rebase before applying ruling when in commit-push mode and a remote exists
    if (mode === 'commit-push' && hasAnyRemote(resolvedDir)) {
      try {
        pullRebase(resolvedDir);
      } catch (err) {
        try {
          runGit(resolvedDir, ['rebase', '--abort']);
        } catch {
          // ignore if no rebase in progress
        }
        return {
          ok: false,
          message: 'Failed to sync with remote before applying ruling.',
          gitError: formatGitError(err)
        };
      }
    }
  }

  // 3. Re-read and validate ledger
  if (!fs.existsSync(ledgerPath)) {
    return {
      ok: false,
      message: `CAHOOTS.md not found in ${resolvedDir}.`
    };
  }

  const raw = fs.readFileSync(ledgerPath, 'utf8');
  const ledger = parseLedger(raw);
  const delib = ledger.deliberations.find(
    d => d.id.toLowerCase() === targetRfcId.toLowerCase()
  );

  if (!delib) {
    return {
      ok: false,
      message: `RFC ${targetRfcId} not found in CAHOOTS.md.`
    };
  }

  if (!delib.escalation) {
    return {
      ok: false,
      message: `${delib.id} has no active escalation to rule on.`
    };
  }

  if (delib.humanRuling) {
    return {
      ok: false,
      message: `${delib.id} already has a human ruling.`
    };
  }

  // 4. Compose and sanitize ruling text
  const normOptionKey = String(optionKey || '').trim().toUpperCase();
  const options = Array.isArray(delib.escalation.options) ? delib.escalation.options : [];
  const matchedOption = normOptionKey
    ? options.find(o => String(o.key || '').trim().toUpperCase() === normOptionKey)
    : null;

  const rawText = String(text ?? '').trim();
  let rawDecision = '';
  if (rawText) {
    if (normOptionKey && !new RegExp(`^option\\s+${normOptionKey}\\b`, 'i').test(rawText)) {
      rawDecision = `Option ${normOptionKey}: ${rawText}`;
    } else {
      rawDecision = rawText;
    }
  } else if (normOptionKey) {
    rawDecision = matchedOption
      ? `Option ${normOptionKey}: ${matchedOption.label}`
      : `Option ${normOptionKey}`;
  } else {
    return {
      ok: false,
      message: 'Ruling text or option is required.'
    };
  }

  const cleanDecision = sanitizeRulingText(rawDecision);
  if (!cleanDecision) {
    return {
      ok: false,
      message: 'Ruling text cannot be empty.'
    };
  }

  // 5. Apply ruling and write atomically via temp file + rename
  const rulingDate = date || new Date().toISOString();
  const updatedMarkdown = recordRulingInMarkdown(raw, {
    rfcId: delib.id,
    rulingText: cleanDecision,
    optionKey: normOptionKey || undefined,
    author: '@human',
    date: rulingDate,
    via: 'slack'
  });

  atomicWriteFile(ledgerPath, updatedMarkdown);

  const updatedLedger = parseLedger(updatedMarkdown);
  const newAdrId = updatedLedger.adrs[0]?.id || '';

  if (mode === 'off') {
    return {
      ok: true,
      rfcId: delib.id,
      optionKey: normOptionKey || null,
      decision: cleanDecision,
      adrId: newAdrId,
      committed: false,
      pushed: false,
      sha: '',
      localSha: '',
      message: `Ruled on ${delib.id}`
    };
  }

  // 6. Stage and commit ONLY CAHOOTS.md (never other dirty or staged files)
  let localSha = '';
  try {
    runGit(resolvedDir, ['add', '--', 'CAHOOTS.md']);
    runGit(resolvedDir, [
      'commit',
      '--only',
      '-m',
      `cahoots: HUMAN RULING ${delib.id} via Slack`,
      '--',
      'CAHOOTS.md'
    ]);
    localSha = runGit(resolvedDir, ['rev-parse', '--short', 'HEAD']).trim();
  } catch (err) {
    return {
      ok: false,
      message: 'Ruling written to CAHOOTS.md, but git commit failed.',
      gitError: formatGitError(err)
    };
  }

  if (mode === 'commit') {
    return {
      ok: true,
      rfcId: delib.id,
      optionKey: normOptionKey || null,
      decision: cleanDecision,
      adrId: newAdrId,
      committed: true,
      pushed: false,
      sha: localSha,
      localSha,
      message: `Ruled and committed locally (${localSha})`
    };
  }

  // 7. Push current branch (never force-push). On rejection, pull --rebase and retry once.
  if (typeof onBeforePush === 'function') {
    await onBeforePush({ dir: resolvedDir, rfcId: delib.id, localSha });
  }
  try {
    pushCurrentBranch(resolvedDir);
    const pushedSha = runGit(resolvedDir, ['rev-parse', '--short', 'HEAD']).trim();
    return {
      ok: true,
      rfcId: delib.id,
      optionKey: normOptionKey || null,
      decision: cleanDecision,
      adrId: newAdrId,
      committed: true,
      pushed: true,
      sha: pushedSha,
      localSha: pushedSha,
      message: `Ruled and pushed (${pushedSha})`
    };
  } catch (_firstPushErr) {
    try {
      pullRebase(resolvedDir);
    } catch (rebaseErr) {
      try {
        runGit(resolvedDir, ['rebase', '--abort']);
      } catch {
        // ignore
      }
      return {
        ok: true,
        rfcId: delib.id,
        optionKey: normOptionKey || null,
        decision: cleanDecision,
        adrId: newAdrId,
        committed: true,
        pushed: false,
        sha: '',
        localSha,
        message: 'Ruled and committed locally; push failed',
        gitError: formatGitError(rebaseErr)
      };
    }

    try {
      pushCurrentBranch(resolvedDir);
      const pushedSha = runGit(resolvedDir, ['rev-parse', '--short', 'HEAD']).trim();
      return {
        ok: true,
        rfcId: delib.id,
        optionKey: normOptionKey || null,
        decision: cleanDecision,
        adrId: newAdrId,
        committed: true,
        pushed: true,
        retried: true,
        sha: pushedSha,
        localSha: pushedSha,
        message: `Ruled and pushed (${pushedSha})`
      };
    } catch (secondPushErr) {
      let currentLocalSha = localSha;
      try {
        currentLocalSha = runGit(resolvedDir, ['rev-parse', '--short', 'HEAD']).trim();
      } catch {
        // keep previous localSha
      }
      return {
        ok: true,
        rfcId: delib.id,
        optionKey: normOptionKey || null,
        decision: cleanDecision,
        adrId: newAdrId,
        committed: true,
        pushed: false,
        sha: '',
        localSha: currentLocalSha,
        message: 'Ruled and committed locally; push failed',
        gitError: formatGitError(secondPushErr)
      };
    }
  }
}
