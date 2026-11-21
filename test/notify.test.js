import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadNotifyConfig, notify, getNotifyStatePath } from '../src/notify/index.js';
import { resolveBotForAuthor, resolveBotCredentials, parseBotMap } from '../src/notify/bots.js';
import { escapeSlackText, formatSlackMessage, postEvents } from '../src/notify/slack.js';
import { startWatch } from '../src/watch.js';

const LEDGER_BASE = `# CAHOOTS Deliberation Ledger
> Mission: Test Slack notifications.
> Policy: autonomous

## Roster
- @architect (Claude 3.7 Sonnet)
- @builder (Gemini 2.5 Pro)
- @auditor (OpenAI o3-mini)
- @human (Lead Developer)

## Active Deliberations

### RFC-002: Inbound Webhook Processing Strategy
- **Status**: In Review
- **Created**: 2026-11-20T16:00:00Z
- **Author**: @architect
- **Summary**: Buffer raw webhook payloads to survive serverless timeouts.

## Task Board

## Decision Log (ADRs)
`;

const ESCALATION_SNIPPET = `- **Escalation** [@builder | 2026-11-21T10:00:00Z]:
  - Reason: Conflict between serverless execution constraints and local persistence.
  - Options:
    - [A] Local SQLite buffer
    - [B] Upstash Redis REST API
  - Recommendation: Option B for production reliability.
`;

function makeStderrCapture() {
  let buf = '';
  return {
    stream: {
      write(chunk) {
        buf += String(chunk);
      }
    },
    text() {
      return buf;
    }
  };
}

function makeOkFetch(calls) {
  return async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      async json() {
        return { ok: true, ts: '1700000000.000100' };
      }
    };
  };
}

test('No tokens configured makes zero network calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-notok-'));
  let fetchCalled = false;
  const stubFetch = async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called');
  };

  try {
    const cfg = loadNotifyConfig({}, { projectDir: tmpDir });
    assert.equal(cfg.enabled, false);

    const nextMd = LEDGER_BASE.replace('## Task Board', `${ESCALATION_SNIPPET}\n## Task Board`);
    const result = await notify(LEDGER_BASE, nextMd, {
      projectDir: tmpDir,
      env: {},
      fetchFn: stubFetch
    });

    assert.equal(result.enabled, false);
    assert.equal(fetchCalled, false);
    assert.equal(fs.existsSync(getNotifyStatePath(tmpDir)), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('First run on existing ledger seeds baseline and posts nothing; restart reposts nothing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-watch-'));
  const ledgerPath = path.join(tmpDir, 'CAHOOTS.md');
  fs.writeFileSync(ledgerPath, LEDGER_BASE, 'utf8');

  const env = {
    CAHOOTS_SLACK_CHANNEL_ID: 'C123456',
    CAHOOTS_SLACK_TOKEN_CLAUDE: 'test-token-claude',
    CAHOOTS_SLACK_TOKEN_GEMINI: 'test-token-gemini',
    CAHOOTS_SLACK_TOKEN_CAHOOTS: 'test-token-cahoots'
  };

  const calls = [];
  const fetchFn = makeOkFetch(calls);
  const silent = { write() {} };

  try {
    // 1. First run of watch on existing ledger: seeds baseline, posts nothing
    const w1 = await startWatch({
      dirs: [tmpDir],
      env,
      debounceMs: 20,
      fetchFn,
      stdout: silent,
      stderr: silent
    });
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(getNotifyStatePath(tmpDir)), true);

    // 2. Append an escalation and trigger watcher: posts escalation via Gemini bot + Cahoots ruling prompt in thread
    const updatedMd = LEDGER_BASE.replace('## Task Board', `${ESCALATION_SNIPPET}\n## Task Board`);
    fs.writeFileSync(ledgerPath, updatedMd, 'utf8');
    await w1.watchers[0].trigger();

    assert.equal(calls.length, 2);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token-gemini');
    assert.equal(calls[0].body.channel, 'C123456');
    assert.equal(calls[1].init.headers.Authorization, 'Bearer test-token-cahoots');
    assert.equal(calls[1].body.thread_ts, '1700000000.000100');

    w1.close();

    // 3. Restart watch on same ledger: reposts nothing
    const w2 = await startWatch({
      dirs: [tmpDir],
      env,
      debounceMs: 20,
      fetchFn,
      stdout: silent,
      stderr: silent
    });
    assert.equal(calls.length, 2);
    w2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bot choice resolves Claude, Gemini, Cahoots, overrides, and fallback', async () => {
  const roster = [
    { handle: '@architect', model: 'Claude 3.7 Sonnet' },
    { handle: '@builder', model: 'Gemini 2.5 Pro' },
    { handle: '@auditor', model: 'OpenAI o3-mini' },
    { handle: '@human', model: 'Lead Developer' }
  ];

  assert.equal(resolveBotForAuthor('@architect', roster), 'claude');
  assert.equal(resolveBotForAuthor('@builder', roster), 'gemini');
  assert.equal(resolveBotForAuthor('@auditor', roster), 'cahoots');
  assert.equal(resolveBotForAuthor('@human', roster), 'cahoots');

  const botMap = parseBotMap('@auditor=claude,@builder=cahoots');
  assert.equal(resolveBotForAuthor('@auditor', roster, botMap), 'claude');
  assert.equal(resolveBotForAuthor('@builder', roster, botMap), 'cahoots');

  // Missing Gemini token falls back to Cahoots with author handle in context line
  const fallbackCreds = resolveBotCredentials('@builder', {
    roster,
    tokens: {
      claude: 'test-token-claude',
      gemini: '',
      cahoots: 'test-token-cahoots'
    }
  });
  assert.deepEqual(fallbackCreds, {
    bot: 'cahoots',
    token: 'test-token-cahoots',
    fallback: true
  });

  // Verify postEvents sends via Cahoots token and includes @builder in context line
  const calls = [];
  const res = await postEvents(
    [
      {
        type: 'escalation',
        key: 'escalation:RFC-002:@builder:2026-11-21T10:00:00Z',
        rfcId: 'RFC-002',
        title: 'Webhook Strategy',
        author: '@builder',
        date: '2026-11-21T10:00:00Z',
        reason: 'Need tie-breaker',
        options: [{ key: 'A', label: 'Option A' }],
        recommendation: 'Option A'
      }
    ],
    {
      channelId: 'C123',
      label: 'cahoots',
      roster,
      tokens: {
        claude: 'test-token-claude',
        gemini: '',
        cahoots: 'test-token-cahoots'
      }
    },
    { fetchFn: makeOkFetch(calls) }
  );

  assert.deepEqual(res.posted, ['escalation:RFC-002:@builder:2026-11-21T10:00:00Z']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token-cahoots');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer test-token-cahoots');
  assert.equal(calls[1].body.thread_ts, '1700000000.000100');
  const contextBlock = calls[0].body.blocks.find(b => b.type === 'context');
  assert.ok(contextBlock.elements[0].text.includes('@builder'));

  // Missing both mapped and cahoots tokens -> skips without calling fetch
  const skippedCalls = [];
  const skipRes = await postEvents(
    [{ type: 'proposal', key: 'proposal:RFC-009:@builder:2026-11-21', rfcId: 'RFC-009', title: 'X', author: '@builder' }],
    {
      channelId: 'C123',
      roster,
      tokens: { claude: 'test-token-claude', gemini: '', cahoots: '' }
    },
    { fetchFn: makeOkFetch(skippedCalls) }
  );
  assert.equal(skippedCalls.length, 0);
  assert.deepEqual(skipRes.skipped, ['proposal:RFC-009:@builder:2026-11-21']);
});

test('Slack failures (500, ok:false, invalid_auth, timeout) warn without leaking token and do not mark key seen', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-fail-'));
  const ledgerPath = path.join(tmpDir, 'CAHOOTS.md');
  fs.writeFileSync(ledgerPath, LEDGER_BASE, 'utf8');

  const secretGemini = 'secret-gemini-token-99999';
  const env = {
    CAHOOTS_SLACK_CHANNEL_ID: 'C999',
    CAHOOTS_SLACK_TOKEN_GEMINI: secretGemini,
    CAHOOTS_SLACK_TOKEN_CAHOOTS: 'secret-cahoots-token-88888'
  };

  try {
    // Seed baseline
    await notify(null, LEDGER_BASE, { projectDir: tmpDir, env, fetchFn: makeOkFetch([]) });
    const updatedMd = LEDGER_BASE.replace('## Task Board', `${ESCALATION_SNIPPET}\n## Task Board`);
    fs.writeFileSync(ledgerPath, updatedMd, 'utf8');

    // Case 1: HTTP 500
    const err500 = makeStderrCapture();
    const res500 = await notify(LEDGER_BASE, updatedMd, {
      projectDir: tmpDir,
      env,
      stderr: err500.stream,
      fetchFn: async () => ({ ok: false, status: 500, headers: new Map(), async json() { return {}; } })
    });
    assert.equal(res500.posted.length, 0);
    assert.equal(res500.failed.length, 1);
    assert.equal(res500.failed[0].error, 'http_500');
    assert.ok(err500.text().includes('http_500'));
    assert.ok(err500.text().includes('gemini'));
    assert.ok(!err500.text().includes(secretGemini));

    // Case 2: { ok: false, error: 'not_in_channel' }
    const errNotIn = makeStderrCapture();
    const resNotIn = await notify(LEDGER_BASE, updatedMd, {
      projectDir: tmpDir,
      env,
      stderr: errNotIn.stream,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        async json() { return { ok: false, error: 'not_in_channel' }; }
      })
    });
    assert.equal(resNotIn.posted.length, 0);
    assert.equal(resNotIn.failed[0].error, 'not_in_channel');
    assert.ok(errNotIn.text().includes('not_in_channel'));
    assert.ok(errNotIn.text().includes('/invite @gemini'));
    assert.ok(!errNotIn.text().includes(secretGemini));

    // Case 3: { ok: false, error: 'invalid_auth' }
    const errAuth = makeStderrCapture();
    const resAuth = await notify(LEDGER_BASE, updatedMd, {
      projectDir: tmpDir,
      env,
      stderr: errAuth.stream,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        async json() { return { ok: false, error: 'invalid_auth' }; }
      })
    });
    assert.equal(resAuth.failed[0].error, 'invalid_auth');
    assert.ok(errAuth.text().includes('CAHOOTS_SLACK_TOKEN_GEMINI'));
    assert.ok(!errAuth.text().includes(secretGemini));

    // Case 4: Timeout (AbortError)
    const errTimeout = makeStderrCapture();
    const resTimeout = await notify(LEDGER_BASE, updatedMd, {
      projectDir: tmpDir,
      env,
      stderr: errTimeout.stream,
      timeoutMs: 25,
      fetchFn: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })
    });
    assert.equal(resTimeout.failed[0].error, 'timeout');
    assert.ok(errTimeout.text().includes('timeout'));
    assert.ok(!errTimeout.text().includes(secretGemini));

    // Verify CAHOOTS.md is untouched and the event key is STILL not marked seen
    assert.equal(fs.readFileSync(ledgerPath, 'utf8'), updatedMd);
    const state = JSON.parse(fs.readFileSync(getNotifyStatePath(tmpDir), 'utf8'));
    assert.ok(!state.seen.includes('escalation:RFC-002:@builder:2026-11-21T10:00:00Z'));

    // Next attempt when Slack recovers succeeds and marks key seen
    const okCalls = [];
    const resOk = await notify(LEDGER_BASE, updatedMd, {
      projectDir: tmpDir,
      env,
      fetchFn: makeOkFetch(okCalls)
    });
    assert.equal(resOk.posted.length, 1);
    assert.equal(okCalls.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP 429 retries once honoring Retry-After header', async () => {
  const sleepCalls = [];
  let attempts = 0;

  const fetchFn = async () => {
    attempts += 1;
    if (attempts === 1) {
      return {
        ok: false,
        status: 429,
        headers: new Map([['retry-after', '2']]),
        async json() { return { ok: false, error: 'ratelimited' }; }
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      async json() { return { ok: true, ts: '1700000000.000200' }; }
    };
  };

  const res = await postEvents(
    [
      {
        type: 'ruling',
        key: 'ruling:RFC-002:@human:2026-11-21T11:00:00Z',
        rfcId: 'RFC-002',
        title: 'Webhook Strategy',
        author: '@human',
        date: '2026-11-21T11:00:00Z',
        decision: 'Approved Option B.'
      }
    ],
    {
      channelId: 'C123',
      label: 'cahoots',
      tokens: { cahoots: 'test-token-cahoots' }
    },
    {
      fetchFn,
      sleepFn: async (ms) => { sleepCalls.push(ms); }
    }
  );

  assert.equal(attempts, 2);
  assert.deepEqual(sleepCalls, [2000]);
  assert.deepEqual(res.posted, ['ruling:RFC-002:@human:2026-11-21T11:00:00Z']);
  assert.equal(res.failed.length, 0);
});

test('Slack mrkdwn escaping prevents mentions, channel pings, and links from ledger text', () => {
  assert.equal(
    escapeSlackText('<!channel> <@U12345> <https://example.com|click> a & b'),
    '&lt;!channel&gt; &lt;@U12345&gt; &lt;https://example.com|click&gt; a &amp; b'
  );

  const msg = formatSlackMessage(
    {
      type: 'escalation',
      key: 'escalation:RFC-003:@builder:2026-11-21T12:00:00Z',
      rfcId: 'RFC-003',
      title: 'Fix <!here> & <https://evil.test|link>',
      author: '@builder',
      date: '2026-11-21T12:00:00Z',
      reason: 'Check <@U999> & > threshold',
      options: [{ key: 'A', label: 'Use <https://a.test|A>' }],
      recommendation: 'Pick <!channel> A'
    },
    { label: 'my<repo>&1', gitSha: 'abc1234' }
  );

  const serialized = JSON.stringify(msg);
  assert.ok(!serialized.includes('<!here>'));
  assert.ok(!serialized.includes('<!channel>'));
  assert.ok(!serialized.includes('<@U999>'));
  assert.ok(!serialized.includes('<https://evil.test'));
  assert.ok(!serialized.includes('<https://a.test'));
  assert.ok(serialized.includes('&lt;!here&gt;'));
  assert.ok(serialized.includes('&lt;https://evil.test|link&gt;'));
  assert.ok(serialized.includes('Record: CAHOOTS.md @ abc1234'));
});
