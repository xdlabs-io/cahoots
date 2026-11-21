import { resolveBotCredentials } from './bots.js';

const SLACK_POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';
const DEFAULT_TIMEOUT_MS = 5000;

const TYPE_LABELS = {
  escalation: 'ESCALATION',
  dissent: 'DISSENT',
  ruling: 'HUMAN RULING',
  task_completed: 'TASK COMPLETED',
  proposal: 'PROPOSAL',
  stance: 'STANCE',
  adr: 'DECISION (ADR)'
};

/**
 * Escape Slack mrkdwn special characters (<, >, &) so ledger text
 * can never form Slack mentions, channel pings, or links.
 */
export function escapeSlackText(text = '') {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Collapse whitespace to a single line and truncate to maxLen characters.
 */
export function truncateLine(text = '', maxLen = 200) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

function buildHeaderText(event) {
  const typeLabel = TYPE_LABELS[event.type] || String(event.type || 'EVENT').toUpperCase();
  let rawHeader;
  if (event.rfcId) {
    rawHeader = `${typeLabel} · ${event.rfcId}: ${event.title || event.rfcId}`;
  } else if (event.taskId) {
    rawHeader = `${typeLabel} · ${event.taskId}`;
  } else if (event.adrId) {
    rawHeader = `${typeLabel} · ${event.adrId}`;
  } else {
    rawHeader = typeLabel;
  }
  // Slack header block plain_text max length is 150 chars
  return truncateLine(escapeSlackText(rawHeader), 150);
}

function buildBodyMarkdown(event) {
  const lines = [];

  if (event.type === 'escalation') {
    const reason = event.reason || event.summary;
    if (reason) {
      lines.push(`*Reason:* ${escapeSlackText(truncateLine(reason, 200))}`);
    }
    if (Array.isArray(event.options) && event.options.length > 0) {
      for (const opt of event.options) {
        lines.push(`[${escapeSlackText(opt.key)}] ${escapeSlackText(truncateLine(opt.label, 200))}`);
      }
    }
    if (event.recommendation) {
      lines.push(`*Recommendation:* ${escapeSlackText(truncateLine(event.recommendation, 200))}`);
    }
  } else if (event.type === 'dissent') {
    const rationale = event.rationale || event.summary;
    if (rationale) {
      lines.push(`*Rationale:* ${escapeSlackText(truncateLine(rationale, 200))}`);
    }
  } else if (event.type === 'ruling') {
    const decision = event.decision || event.summary;
    if (decision) {
      lines.push(`*Decision:* ${escapeSlackText(truncateLine(decision, 200))}`);
    }
  } else if (event.type === 'task_completed') {
    const taskId = escapeSlackText(event.taskId || '');
    const assignee = escapeSlackText(event.assignee || event.author || '@human');
    const taskText = escapeSlackText(truncateLine(event.task || event.summary || '', 200));
    lines.push(`*${taskId}* (${assignee}): ${taskText}`);
  } else if (event.type === 'stance') {
    const pos = escapeSlackText(event.position || 'agree');
    const rationale = escapeSlackText(truncateLine(event.rationale || event.summary || '', 200));
    lines.push(`*Position:* ${pos}${rationale ? ` — ${rationale}` : ''}`);
  } else {
    // proposal, adr, or generic
    const summary = event.summary || event.title || '';
    if (summary) {
      lines.push(escapeSlackText(truncateLine(summary, 200)));
    }
  }

  return lines.join('\n') || escapeSlackText(truncateLine(event.summary || event.type || 'Ledger update', 200));
}

/**
 * Format a single Cahoots event as a Slack chat.postMessage payload (Block Kit).
 */
export function formatSlackMessage(event, { label = '', gitSha = '' } = {}) {
  const headerText = buildHeaderText(event);
  const author = escapeSlackText(event.author || '@human');
  const projectLabel = escapeSlackText(label || 'cahoots');
  const timestamp = escapeSlackText(event.date || new Date().toISOString());
  const bodyMrkdwn = buildBodyMarkdown(event);
  const footerText = gitSha
    ? `Record: CAHOOTS.md @ ${escapeSlackText(gitSha)}`
    : 'Record: CAHOOTS.md';

  const blocks = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: headerText,
        emoji: false
      }
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `*${author}* · ${projectLabel} · ${timestamp}`
        }
      ]
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: bodyMrkdwn
      }
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: footerText
        }
      ]
    }
  ];

  const fallbackText = `${headerText} — ${truncateLine(escapeSlackText(event.summary || ''), 200)}`;

  return {
    text: fallbackText,
    blocks
  };
}

function scrubSecret(message, secret) {
  let text = String(message || '');
  if (secret) {
    text = text.split(secret).join('[REDACTED]');
  }
  return text.replace(/xox[bpa]-[A-Za-z0-9-]+/g, '[REDACTED]');
}

function formatSetupHint(errorCode, bot, channelId) {
  if (errorCode === 'not_in_channel') {
    return ` Hint: invite the "${bot}" bot to channel ${channelId} (/invite @${bot}).`;
  }
  if (errorCode === 'invalid_auth' || errorCode === 'token_revoked' || errorCode === 'account_inactive') {
    const envVar = `CAHOOTS_SLACK_TOKEN_${bot.toUpperCase()}`;
    return ` Hint: verify ${envVar} is valid and active for the "${bot}" bot.`;
  }
  return '';
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function sendSlackRequest({ fetchFn, token, payload, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(SLACK_POST_MESSAGE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Post an array of events to Slack via chat.postMessage.
 * Never throws on Slack/network errors; logs warnings to stderr without tokens.
 */
export async function postEvents(
  events,
  config,
  {
    fetchFn = globalThis.fetch,
    stderr = process.stderr,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    sleepFn = defaultSleep
  } = {}
) {
  const posted = [];
  const failed = [];
  const skipped = [];

  if (!Array.isArray(events) || events.length === 0) {
    return { posted, failed, skipped };
  }

  const channelId = (config?.channelId || '').trim();
  if (!channelId) {
    return { posted, failed, skipped: events.map(e => e.key) };
  }

  for (const event of events) {
    const creds = resolveBotCredentials(event.author, {
      roster: config.roster || [],
      botMap: config.botMap || {},
      tokens: config.tokens || {}
    });

    if (!creds) {
      skipped.push(event.key);
      continue;
    }

    const { bot, token } = creds;
    const message = formatSlackMessage(event, {
      label: config.label || '',
      gitSha: config.gitSha || ''
    });

    const payload = {
      channel: channelId,
      text: message.text,
      blocks: message.blocks
    };

    let attempt = 0;
    let lastError = null;
    let succeeded = false;

    while (attempt < 2) {
      attempt += 1;
      try {
        const res = await sendSlackRequest({ fetchFn, token, payload, timeoutMs });

        if (res.status === 429 && attempt === 1) {
          const retryAfterHeader = res.headers?.get ? res.headers.get('retry-after') : null;
          const retrySeconds = Number.parseFloat(retryAfterHeader);
          const delayMs = Number.isFinite(retrySeconds) && retrySeconds >= 0 ? retrySeconds * 1000 : 1000;
          await sleepFn(delayMs);
          continue;
        }

        if (!res.ok) {
          lastError = `http_${res.status}`;
          break;
        }

        let body = null;
        try {
          body = await res.json();
        } catch {
          lastError = 'invalid_json';
          break;
        }

        if (!body || body.ok !== true) {
          lastError = (body && body.error) ? String(body.error) : 'unknown_error';
          break;
        }

        succeeded = true;
        break;
      } catch (err) {
        if (err && err.name === 'AbortError') {
          lastError = 'timeout';
        } else {
          lastError = scrubSecret(err?.message || 'network_error', token);
        }
        break;
      }
    }

    if (succeeded) {
      posted.push(event.key);
    } else {
      const safeError = scrubSecret(lastError || 'unknown_error', token);
      const hint = formatSetupHint(safeError, bot, channelId);
      stderr.write(`[cahoots:slack] Failed to post ${event.key} via bot "${bot}" (${safeError}).${hint}\n`);
      failed.push({ key: event.key, error: safeError, bot });
    }
  }

  return { posted, failed, skipped };
}
