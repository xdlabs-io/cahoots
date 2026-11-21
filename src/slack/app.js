import fs from 'node:fs';
import path from 'node:path';
import { parseLedger } from '../parser.js';
import { getSlackStatePath, loadSlackState } from '../notify/index.js';
import { escapeSlackText } from '../notify/slack.js';
import { startWatch } from '../watch.js';
import { applyRuling, loadSlackConfig } from './rule.js';

const CUSTOM_MODAL_CALLBACK_ID = 'cahoots_rule_custom_modal';
const CUSTOM_INPUT_BLOCK_ID = 'cahoots_ruling_input';
const CUSTOM_INPUT_ACTION_ID = 'ruling_text';

/**
 * Parse `/cahoots-rule <RFC-id> [option] <text>` command text.
 */
export function parseRuleCommandText(rawText = '') {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    return { rfcId: '', optionKey: '', text: '' };
  }

  const tokens = trimmed.split(/\s+/);
  const rfcId = tokens[0] || '';
  if (tokens.length === 1) {
    return { rfcId, optionKey: '', text: '' };
  }

  const second = tokens[1];
  if (/^[A-Za-z0-9]$/.test(second)) {
    return {
      rfcId,
      optionKey: second.toUpperCase(),
      text: tokens.slice(2).join(' ').trim()
    };
  }

  return {
    rfcId,
    optionKey: '',
    text: tokens.slice(1).join(' ').trim()
  };
}

/**
 * Format the ruling status confirmation shown in Slack and on the updated prompt message.
 */
export function formatRulingConfirmation(result, { gitMode = 'commit-push' } = {}) {
  if (result.committed && !result.pushed && gitMode === 'commit-push') {
    return 'Ruled and committed locally; push failed';
  }
  const label = result.optionKey
    ? `Option ${result.optionKey}`
    : (result.decision || 'Custom ruling');
  if (result.sha) {
    return `Ruled: ${label} (CAHOOTS.md @ ${result.sha})`;
  }
  return `Ruled: ${label}`;
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function resolveDirForRfc(dirs, rfcId, preferredDir = '') {
  const resolvedDirs = (Array.isArray(dirs) && dirs.length > 0 ? dirs : [process.cwd()])
    .map(d => path.resolve(d));

  if (preferredDir) {
    const candidate = path.resolve(preferredDir);
    if (resolvedDirs.includes(candidate) && fs.existsSync(path.join(candidate, 'CAHOOTS.md'))) {
      return candidate;
    }
  }

  if (rfcId) {
    const target = String(rfcId).trim().toLowerCase();
    for (const dir of resolvedDirs) {
      const ledgerPath = path.join(dir, 'CAHOOTS.md');
      if (!fs.existsSync(ledgerPath)) continue;
      try {
        const ledger = parseLedger(fs.readFileSync(ledgerPath, 'utf8'));
        if (ledger.deliberations.some(d => d.id.toLowerCase() === target)) {
          return dir;
        }
      } catch {
        // ignore unreadable ledger
      }
    }
  }

  return resolvedDirs[0];
}

function lookupStoredPrompt(dir, rfcId) {
  if (!dir || !rfcId) return null;
  const statePath = getSlackStatePath(dir);
  const state = loadSlackState(statePath);
  const entry = state.threads?.[rfcId];
  if (entry && entry.promptTs && entry.channel) {
    return { channel: entry.channel, ts: entry.promptTs };
  }
  return null;
}

async function updateRulingPromptMessage({ client, channel, ts, statusText, stderr }) {
  if (!client || !client.chat || typeof client.chat.update !== 'function') return;
  if (!channel || !ts) return;

  try {
    await client.chat.update({
      channel,
      ts,
      text: statusText,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*${escapeSlackText(statusText)}*`
          }
        }
      ]
    });
  } catch (err) {
    stderr.write(`[cahoots:slack] Failed to update ruling prompt (${err?.message || 'unknown error'}).\n`);
  }
}

/**
 * Create Bolt-compatible handlers for `/cahoots-rule`, option buttons, and the custom ruling modal.
 * Designed to be unit-tested directly without requiring `@slack/bolt` to be installed.
 */
export function createSlackHandlers({
  dirs = [process.cwd()],
  config = {},
  client = null,
  applyRulingFn = applyRuling,
  stderr = process.stderr
} = {}) {
  const resolvedDirs = (Array.isArray(dirs) && dirs.length > 0 ? dirs : [process.cwd()])
    .map(d => path.resolve(d));

  function isAuthorized(userId, teamId) {
    const expectedRuler = String(config.rulerId || '').trim();
    const expectedTeam = String(config.teamId || '').trim();
    return Boolean(
      expectedRuler &&
      expectedTeam &&
      String(userId || '').trim() === expectedRuler &&
      String(teamId || '').trim() === expectedTeam
    );
  }

  async function finalizeRulingUpdate({ result, dir, channel, promptTs, activeClient }) {
    const statusText = formatRulingConfirmation(result, {
      gitMode: config.gitMode || 'commit-push'
    });

    if (result.committed && !result.pushed && result.gitError) {
      stderr.write(`[cahoots:slack] Push failed for ${result.rfcId}: ${result.gitError}\n`);
    }

    const stored = (!channel || !promptTs) ? lookupStoredPrompt(dir, result.rfcId) : null;
    const targetChannel = channel || stored?.channel || '';
    const targetTs = promptTs || stored?.ts || '';

    await updateRulingPromptMessage({
      client: activeClient || client,
      channel: targetChannel,
      ts: targetTs,
      statusText,
      stderr
    });

    return statusText;
  }

  async function handleSlashCommand({ command, ack, respond, client: handlerClient }) {
    if (typeof ack === 'function') await ack();
    const activeClient = handlerClient || client;

    const { rfcId, optionKey, text } = parseRuleCommandText(command?.text || '');
    if (!rfcId) {
      if (typeof respond === 'function') {
        await respond({
          response_type: 'ephemeral',
          text: 'Usage: /cahoots-rule <RFC-id> [option] <text>'
        });
      }
      return { ok: false, message: 'Usage: /cahoots-rule <RFC-id> [option] <text>' };
    }

    const dir = resolveDirForRfc(resolvedDirs, rfcId);
    const result = await applyRulingFn({
      dir,
      rfcId,
      optionKey,
      text,
      slackUserId: command?.user_id,
      teamId: command?.team_id,
      config
    });

    if (!result.ok) {
      if (typeof respond === 'function') {
        await respond({
          response_type: 'ephemeral',
          text: result.message || 'Unable to record ruling.'
        });
      }
      return result;
    }

    const statusText = await finalizeRulingUpdate({
      result,
      dir,
      channel: '',
      promptTs: '',
      activeClient
    });

    if (typeof respond === 'function') {
      await respond({
        response_type: 'ephemeral',
        text: statusText
      });
    }

    return { ...result, statusText };
  }

  async function handleOptionAction({ ack, body, action, respond, client: handlerClient }) {
    if (typeof ack === 'function') await ack();
    const activeClient = handlerClient || client;

    const meta = safeParseJson(action?.value);
    const rfcId = meta.rfcId || '';
    const optionKey = meta.optionKey || '';
    const optionLabel = meta.optionLabel || '';
    const dir = resolveDirForRfc(resolvedDirs, rfcId, meta.dir);

    const userId = body?.user?.id || '';
    const teamId = body?.team?.id || body?.user?.team_id || '';
    const channel = body?.channel?.id || body?.container?.channel_id || '';
    const promptTs = body?.message?.ts || body?.container?.message_ts || '';

    const result = await applyRulingFn({
      dir,
      rfcId,
      optionKey,
      text: optionLabel,
      slackUserId: userId,
      teamId,
      config
    });

    if (!result.ok) {
      if (typeof respond === 'function') {
        await respond({
          response_type: 'ephemeral',
          replace_original: false,
          text: result.message || 'Unable to record ruling.'
        });
      } else if (activeClient?.chat?.postEphemeral && channel && userId) {
        await activeClient.chat.postEphemeral({
          channel,
          user: userId,
          text: result.message || 'Unable to record ruling.'
        });
      }
      return result;
    }

    const statusText = await finalizeRulingUpdate({
      result,
      dir,
      channel,
      promptTs,
      activeClient
    });

    return { ...result, statusText };
  }

  async function handleCustomAction({ ack, body, action, respond, client: handlerClient }) {
    if (typeof ack === 'function') await ack();
    const activeClient = handlerClient || client;

    const userId = body?.user?.id || '';
    const teamId = body?.team?.id || body?.user?.team_id || '';
    const channel = body?.channel?.id || body?.container?.channel_id || '';
    const promptTs = body?.message?.ts || body?.container?.message_ts || '';

    if (!isAuthorized(userId, teamId)) {
      if (typeof respond === 'function') {
        await respond({
          response_type: 'ephemeral',
          replace_original: false,
          text: 'Not authorized'
        });
      } else if (activeClient?.chat?.postEphemeral && channel && userId) {
        await activeClient.chat.postEphemeral({
          channel,
          user: userId,
          text: 'Not authorized'
        });
      }
      return { ok: false, unauthorized: true, message: 'Not authorized' };
    }

    const meta = safeParseJson(action?.value);
    const rfcId = meta.rfcId || '';
    const dir = resolveDirForRfc(resolvedDirs, rfcId, meta.dir);

    if (activeClient?.views?.open && body?.trigger_id) {
      await activeClient.views.open({
        trigger_id: body.trigger_id,
        view: {
          type: 'modal',
          callback_id: CUSTOM_MODAL_CALLBACK_ID,
          private_metadata: JSON.stringify({
            rfcId,
            dir,
            channel,
            promptTs
          }),
          title: {
            type: 'plain_text',
            text: `Rule on ${rfcId || 'RFC'}`.slice(0, 24)
          },
          submit: {
            type: 'plain_text',
            text: 'Record ruling'
          },
          close: {
            type: 'plain_text',
            text: 'Cancel'
          },
          blocks: [
            {
              type: 'input',
              block_id: CUSTOM_INPUT_BLOCK_ID,
              label: {
                type: 'plain_text',
                text: 'Ruling decision (single line, max 500 chars)'
              },
              element: {
                type: 'plain_text_input',
                action_id: CUSTOM_INPUT_ACTION_ID,
                multiline: false,
                max_length: 500,
                placeholder: {
                  type: 'plain_text',
                  text: 'e.g. Go with Option B and add rate limiting'
                }
              }
            }
          ]
        }
      });
    }

    return { ok: true, modalOpened: true, rfcId };
  }

  async function handleCustomModalSubmit({ ack, body, view, client: handlerClient }) {
    if (typeof ack === 'function') await ack();
    const activeClient = handlerClient || client;

    const meta = safeParseJson(view?.private_metadata);
    const rfcId = meta.rfcId || '';
    const dir = resolveDirForRfc(resolvedDirs, rfcId, meta.dir);
    const channel = meta.channel || '';
    const promptTs = meta.promptTs || '';

    const text = view?.state?.values?.[CUSTOM_INPUT_BLOCK_ID]?.[CUSTOM_INPUT_ACTION_ID]?.value || '';
    const userId = body?.user?.id || '';
    const teamId = body?.team?.id || body?.user?.team_id || '';

    const result = await applyRulingFn({
      dir,
      rfcId,
      optionKey: '',
      text,
      slackUserId: userId,
      teamId,
      config
    });

    if (!result.ok) {
      if (activeClient?.chat?.postEphemeral && channel && userId) {
        try {
          await activeClient.chat.postEphemeral({
            channel,
            user: userId,
            text: result.message || 'Unable to record ruling.'
          });
        } catch (err) {
          stderr.write(`[cahoots:slack] Failed to post ephemeral error (${err?.message || 'unknown error'}).\n`);
        }
      }
      return result;
    }

    const statusText = await finalizeRulingUpdate({
      result,
      dir,
      channel,
      promptTs,
      activeClient
    });

    return { ...result, statusText };
  }

  return {
    handleSlashCommand,
    handleOptionAction,
    handleCustomAction,
    handleCustomModalSubmit,
    resolveDirForRfc: (rfcId, preferredDir) => resolveDirForRfc(resolvedDirs, rfcId, preferredDir)
  };
}

/**
 * Start the Cahoots Slack Socket Mode app (`@slack/bolt`, imported lazily)
 * AND the Phase 1 ledger watcher in the same process.
 */
export async function startSlackApp({
  dirs = [process.cwd()],
  scanRoots = [],
  bridgeFile = '',
  env = process.env,
  stderr = process.stderr,
  stdout = process.stdout,
  boltModule = null,
  startWatchFn = startWatch,
  applyRulingFn = applyRuling
} = {}) {
  const config = loadSlackConfig(env);
  const missing = [];
  if (!config.appToken) missing.push('CAHOOTS_SLACK_APP_TOKEN');
  if (!config.botToken) missing.push('CAHOOTS_SLACK_TOKEN_CAHOOTS');
  if (!config.rulerId) missing.push('CAHOOTS_SLACK_RULER_ID');
  if (!config.teamId) missing.push('CAHOOTS_SLACK_TEAM_ID');

  if (missing.length > 0) {
    throw new Error(`Missing required Slack environment variable(s): ${missing.join(', ')}`);
  }

  let Bolt = boltModule;
  if (!Bolt) {
    try {
      Bolt = await import('@slack/bolt');
    } catch {
      throw new Error(
        'Optional dependency "@slack/bolt" is not installed. Install it with "npm install @slack/bolt" to run `cahoots slack`.'
      );
    }
  }

  const App = Bolt.App || Bolt.default?.App;
  if (typeof App !== 'function') {
    throw new Error('Could not resolve App constructor from @slack/bolt.');
  }

  const resolvedDirs = (Array.isArray(dirs) && dirs.length > 0 ? dirs : [process.cwd()])
    .map(d => path.resolve(d));

  const app = new App({
    token: config.botToken,
    appToken: config.appToken,
    socketMode: true
  });

  const handlers = createSlackHandlers({
    dirs: resolvedDirs,
    config,
    client: app.client,
    applyRulingFn,
    stderr
  });

  app.command('/cahoots-rule', handlers.handleSlashCommand);
  app.action(/^cahoots_rule_option/, handlers.handleOptionAction);
  app.action('cahoots_rule_custom', handlers.handleCustomAction);
  app.view(CUSTOM_MODAL_CALLBACK_ID, handlers.handleCustomModalSubmit);

  await app.start();

  const watchHandle = await startWatchFn({
    dirs: resolvedDirs,
    scanRoots,
    bridgeFile,
    env,
    stderr,
    stdout
  });

  if (Array.isArray(watchHandle?.dirs)) {
    for (const d of watchHandle.dirs) {
      if (!resolvedDirs.includes(d)) resolvedDirs.push(d);
    }
  }

  if (stdout && typeof stdout.write === 'function') {
    stdout.write(`[cahoots:slack] Socket Mode active (git=${config.gitMode}) for ${resolvedDirs.length} dir(s)\n`);
  }

  return {
    app,
    watchHandle,
    handlers,
    async close() {
      try {
        watchHandle?.close();
      } catch {
        // ignore
      }
      if (typeof app.stop === 'function') {
        await app.stop();
      }
    }
  };
}
