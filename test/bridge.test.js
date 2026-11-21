import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverLedgerDirs } from '../src/watch.js';
import { parseBridgeMarkdown, syncBridgeToSlack } from '../src/notify/bridge.js';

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
    assert.ok(calls[0].body.blocks[0].text.text.includes('&lt;good&gt; &amp; ready'));

    // Re-running posts nothing (deduped)
    const third = await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env, fetchFn });
    assert.equal(third.posted, 0);
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
