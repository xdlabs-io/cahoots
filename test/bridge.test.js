import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverLedgerDirs } from '../src/watch.js';
import { parseBridgeMarkdown, syncBridgeToSlack } from '../src/notify/bridge.js';
import { markdownToSlackMrkdwn, formatBridgeSlackMessages } from '../src/notify/format.js';

test('discoverLedgerDirs finds all subdirectories containing CAHOOTS.md', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-scan-'));
  try {
    fs.mkdirSync(path.join(root, 'repo-a'));
    fs.mkdirSync(path.join(root, 'repo-b'));
    fs.mkdirSync(path.join(root, 'repo-empty'));
    fs.writeFileSync(path.join(root, 'repo-a', 'CAHOOTS.md'), '# A\n', 'utf8');
    fs.writeFileSync(path.join(root, 'repo-b', 'CAHOOTS.md'), '# B\n', 'utf8');

    const dirs = discoverLedgerDirs([root]);
    assert.equal(dirs.length, 2);
    assert.ok(dirs.includes(path.join(root, 'repo-a')));
    assert.ok(dirs.includes(path.join(root, 'repo-b')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseBridgeMarkdown resolves Claude, Gemini, and Cahoots bots', () => {
  const md = [
    '# Bridge',
    '## [2026-11-21T16:00:00Z] From Claude: Check PC metrics',
    'Check ThinkStation CPU and RAM.',
    '## [2026-11-21T16:05:00Z] From Antigravity (Gemini): PC metrics OK',
    'CPU 4%, RAM 13.4/15.8 GB.'
  ].join('\n');
  const entries = parseBridgeMarkdown(md);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].bot, 'claude');
  assert.equal(entries[1].bot, 'gemini');
});

test('syncBridgeToSlack seeds baseline on first run and posts only new entries via author bot', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-bridge-'));
  try {
    const bridgeFile = path.join(tmp, 'bridge.md');
    fs.writeFileSync(bridgeFile, '## [2026-11-21T16:00:00Z] From Claude: Old entry\nBaseline.\n', 'utf8');

    const calls = [];
    const fetchFn = async (_url, opts) => {
      calls.push({ auth: opts.headers.Authorization, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, ts: '1.0' }) };
    };
    const env = {
      CAHOOTS_SLACK_CHANNEL_ID: 'C123',
      CAHOOTS_SLACK_TOKEN_CLAUDE: 'tok-claude',
      CAHOOTS_SLACK_TOKEN_GEMINI: 'tok-gemini',
      CAHOOTS_SLACK_TOKEN_CAHOOTS: 'tok-cahoots'
    };

    const first = await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env, fetchFn });
    assert.equal(first.baseline, true);
    assert.equal(first.posted, 0);
    assert.equal(calls.length, 0);

    fs.appendFileSync(
      bridgeFile,
      '\n## [2026-11-21T16:10:00Z] From Antigravity (Gemini): New reply\nAll <good> & ready.\n',
      'utf8'
    );
    const second = await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env, fetchFn });
    assert.equal(second.posted, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, 'Bearer tok-gemini');
    assert.equal(calls[0].body.blocks[0].type, 'header');
    assert.equal(calls[0].body.blocks[0].text.text, 'New reply');
    const sectionBlock = calls[0].body.blocks.find(b => b.type === 'section');
    assert.ok(sectionBlock.text.text.includes('&lt;good&gt; &amp; ready'));

    // Re-running posts nothing (deduped)
    const third = await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env, fetchFn });
    assert.equal(third.posted, 0);
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('markdownToSlackMrkdwn converts markdown cleanly and escapes unsafe angle brackets', () => {
  const input = [
    '### Deployment Summary',
    '- **Status**: Ready & verified (`<script>` safe)',
    '- See [xdlabs.io](https://www.xdlabs.io/) for details',
    '> Quoted note with ~~old~~ text',
    '```js',
    'const x = a < b && c > d;',
    '```'
  ].join('\n');

  const out = markdownToSlackMrkdwn(input);
  assert.ok(out.includes('*Deployment Summary*'));
  assert.ok(out.includes('• *Status*: Ready &amp; verified (`&lt;script&gt;` safe)'));
  assert.ok(out.includes('• See <https://www.xdlabs.io/|xdlabs.io> for details'));
  assert.ok(out.includes('> Quoted note with ~old~ text'));
  assert.ok(out.includes('```\nconst x = a &lt; b &amp;&amp; c &gt; d;\n```'));
});

test('syncBridgeToSlack auto-collapses long entries into summary card + thread reply', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-bridge-collapse-'));
  try {
    const bridgeFile = path.join(tmp, 'bridge.md');
    fs.writeFileSync(bridgeFile, '## [2026-11-21T16:00:00Z] From Claude: Baseline\nInit.\n', 'utf8');

    const calls = [];
    let msgCounter = 0;
    const fetchFn = async (_url, opts) => {
      msgCounter += 1;
      calls.push({ auth: opts.headers.Authorization, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, ts: `1700000000.000${msgCounter}` }) };
    };
    const env = {
      CAHOOTS_SLACK_CHANNEL_ID: 'C123',
      CAHOOTS_SLACK_TOKEN_CLAUDE: 'tok-claude',
      CAHOOTS_SLACK_TOKEN_GEMINI: 'tok-gemini',
      CAHOOTS_SLACK_TOKEN_CAHOOTS: 'tok-cahoots'
    };

    await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env, fetchFn });

    const longBody = Array.from({ length: 12 }, (_, i) => `- **Step ${i + 1}**: Completed verification item #${i + 1} with clean telemetry.`).join('\n');
    fs.appendFileSync(
      bridgeFile,
      `\n## [2026-11-21T16:20:00Z] [B-000042 h_1234abcd] From Claude: Large Architecture Update\n${longBody}\n`,
      'utf8'
    );

    const res = await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env, fetchFn });
    assert.equal(res.posted, 1);
    assert.equal(calls.length, 2, 'should post main summary card + thread reply');

    const mainPayload = calls[0].body;
    const threadPayload = calls[1].body;

    assert.equal(mainPayload.thread_ts, undefined);
    assert.equal(mainPayload.blocks[0].type, 'header');
    assert.equal(mainPayload.blocks[0].text.text, 'Large Architecture Update');
    assert.ok(mainPayload.blocks[1].elements[0].text.includes('`B-000042`'));
    assert.ok(mainPayload.blocks.some(b => b.type === 'divider'));
    assert.ok(mainPayload.blocks[mainPayload.blocks.length - 1].elements[0].text.includes('Full details (12 lines) in thread'));

    assert.equal(threadPayload.thread_ts, '1700000000.0001');
    const threadText = threadPayload.blocks.filter(b => b.type === 'section').map(b => b.text.text).join('\n');
    assert.ok(threadText.includes('• *Step 1*:'));
    assert.ok(threadText.includes('• *Step 12*:'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('formatBridgeSlackMessages keeps short entries inline without thread replies', () => {
  const formatted = formatBridgeSlackMessages({
    ts: '2026-11-21T20:54:40Z',
    entryId: 'B-000007',
    sender: 'From Antigravity (Gemini)',
    bot: 'gemini',
    title: 'Quick check',
    body: '**All green** — 49/49 tests passed.'
  });
  assert.equal(formatted.collapsed, false);
  assert.equal(formatted.threadReplies.length, 0);
  assert.equal(formatted.main.blocks[0].type, 'header');
  assert.equal(formatted.main.blocks[2].text.text, '*All green* — 49/49 tests passed.');
});
