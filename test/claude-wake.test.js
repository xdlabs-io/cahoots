import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createClaudeWaker,
  DEFAULT_CLAUDE_ROUTINE_FIRE_URL
} from '../src/notify/claude-wake.js';
import { syncBridgeToSlack, startBridgeWatch } from '../src/notify/bridge.js';

function makeBufferStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    read() {
      return buf;
    }
  };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('No token configured -> 0 network calls', async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return { ok: true, status: 200 };
  };
  const stdout = makeBufferStream();
  const stderr = makeBufferStream();

  const waker = createClaudeWaker({
    env: {},
    fetchFn,
    debounceMs: 10,
    stdout,
    stderr
  });

  assert.equal(waker.isEnabled(), false);
  const scheduled = waker.notify({
    bot: 'gemini',
    ts: '2026-11-21T20:00:00Z',
    sender: 'From Antigravity (Gemini)',
    title: 'Done',
    heading: '## [2026-11-21T20:00:00Z] From Antigravity (Gemini): Done'
  });
  assert.equal(scheduled, false);
  await sleep(30);
  await waker.flush();
  assert.equal(calls, 0);
  waker.close();
});

test('Burst of 3 Gemini entries -> debounced into 1 fire with latest heading line only and exact headers', async () => {
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200 };
  };
  const stdout = makeBufferStream();
  const stderr = makeBufferStream();
  const token = 'test-routine-secret-token-abc';
  const testFireUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_test_example/fire';

  const waker = createClaudeWaker({
    env: { CLAUDE_ROUTINE_FIRE_TOKEN: token, CLAUDE_ROUTINE_FIRE_URL: testFireUrl },
    fetchFn,
    debounceMs: 40,
    stdout,
    stderr
  });

  waker.notify({
    bot: 'gemini',
    heading: '## [2026-11-21T20:01:00Z] From Antigravity (Gemini): First update',
    body: 'Body that must NEVER be sent'
  });
  await sleep(15);
  waker.notify({
    bot: 'gemini',
    heading: '## [2026-11-21T20:01:15Z] From Antigravity (Gemini): Second update',
    body: 'Another body that must not be sent'
  });
  await sleep(15);
  waker.notify({
    bot: 'gemini',
    heading: '## [2026-11-21T20:01:30Z] From Antigravity (Gemini): Third and latest update',
    body: 'Final body that must not be sent'
  });

  // Should not have fired yet right after 3rd entry
  assert.equal(calls.length, 0);

  await sleep(80);
  assert.equal(calls.length, 1);

  const [{ url, opts }] = calls;
  assert.equal(url, testFireUrl);
  assert.equal(opts.method, 'POST');
  assert.deepEqual(opts.headers, {
    Authorization: `Bearer ${token}`,
    'anthropic-beta': 'experimental-cc-routine-2026-04-01',
    'anthropic-version': '2023-06-01',
    'Content-Type': 'application/json'
  });
  assert.deepEqual(JSON.parse(opts.body), {
    text: '## [2026-11-21T20:01:30Z] From Antigravity (Gemini): Third and latest update'
  });

  assert.ok(stdout.read().includes('[cahoots:wake] Fired Claude routine (status=200)'));
  assert.ok(!stdout.read().includes(token));
  assert.ok(!stderr.read().includes(token));
  waker.close();
});

test('Claude and non-Gemini entries -> NEVER fires', async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return { ok: true, status: 200 };
  };

  const waker = createClaudeWaker({
    env: {
      CLAUDE_ROUTINE_FIRE_TOKEN: 'test-token-claude-skip',
      CLAUDE_ROUTINE_FIRE_URL: 'https://example.test/fire'
    },
    fetchFn,
    debounceMs: 15,
    stdout: makeBufferStream(),
    stderr: makeBufferStream()
  });

  assert.equal(
    waker.notify({
      bot: 'claude',
      heading: '## [2026-11-21T20:02:00Z] From Claude: New brief'
    }),
    false
  );
  assert.equal(
    waker.notify({
      bot: 'cahoots',
      heading: '## [2026-11-21T20:02:05Z] From Operator: Note'
    }),
    false
  );

  await sleep(40);
  await waker.flush();
  assert.equal(calls, 0);
  waker.close();
});

test('20/hour sliding window cap -> 21st fire in same hour is skipped, allowed after 60m', async () => {
  let calls = 0;
  let now = 1_700_000_000_000;
  const fetchFn = async () => {
    calls++;
    return { ok: true, status: 200 };
  };
  const stdout = makeBufferStream();
  const stderr = makeBufferStream();

  const waker = createClaudeWaker({
    env: {
      CLAUDE_ROUTINE_FIRE_TOKEN: 'test-token-rate-cap',
      CLAUDE_ROUTINE_FIRE_URL: 'https://example.test/fire'
    },
    fetchFn,
    debounceMs: 1000,
    maxPerHour: 20,
    nowFn: () => now,
    stdout,
    stderr
  });

  for (let i = 1; i <= 20; i++) {
    now += 10_000; // 10s apart
    waker.notify({
      bot: 'gemini',
      heading: `## [2026-11-21T20:00:00Z] From Antigravity (Gemini): Entry ${i}`
    });
    const res = await waker.flush();
    assert.equal(res.fired, true);
  }
  assert.equal(calls, 20);

  // 21st within same hour must be skipped
  now += 10_000;
  waker.notify({
    bot: 'gemini',
    heading: '## [2026-11-21T20:05:00Z] From Antigravity (Gemini): Entry 21'
  });
  const capped = await waker.flush();
  assert.equal(capped.fired, false);
  assert.equal(capped.reason, 'rate_limited');
  assert.equal(calls, 20);
  assert.ok(stderr.read().includes('Rate limit reached (20/hr)'));

  // Advance past 60 minutes from the 1st fire -> sliding window frees up
  now = 1_700_000_000_000 + 10_000 + 60 * 60 * 1000;
  waker.notify({
    bot: 'gemini',
    heading: '## [2026-11-21T21:05:00Z] From Antigravity (Gemini): Entry 22'
  });
  const allowed = await waker.flush();
  assert.equal(allowed.fired, true);
  assert.equal(calls, 21);

  waker.close();
});

test('Non-2xx and network/timeout failure -> logs status/error without token and does not throw', async () => {
  const token = 'test-super-secret-routine-token';
  const stdout = makeBufferStream();
  const stderr = makeBufferStream();

  let mode = 'http500';
  const fetchFn = async (_url, opts) => {
    if (mode === 'http500') {
      return { ok: false, status: 503 };
    }
    if (mode === 'network') {
      throw new Error(`ECONNRESET with Bearer ${token}`);
    }
    if (mode === 'timeout') {
      return await new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    return { ok: true, status: 200 };
  };

  const waker = createClaudeWaker({
    env: {
      CLAUDE_ROUTINE_FIRE_TOKEN: token,
      CLAUDE_ROUTINE_FIRE_URL: 'https://example.test/fire'
    },
    fetchFn,
    debounceMs: 1000,
    timeoutMs: 25,
    stdout,
    stderr
  });

  // Non-2xx
  waker.notify({ bot: 'gemini', heading: '## [t1] From Antigravity (Gemini): One' });
  const r1 = await waker.flush();
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 503);
  assert.ok(stderr.read().includes('status=503'));

  // Network error containing token -> must be redacted
  mode = 'network';
  waker.notify({ bot: 'gemini', heading: '## [t2] From Antigravity (Gemini): Two' });
  const r2 = await waker.flush();
  assert.equal(r2.fired, false);
  assert.ok(stderr.read().includes('[REDACTED]'));
  assert.ok(!stderr.read().includes(token));

  // Timeout
  mode = 'timeout';
  waker.notify({ bot: 'gemini', heading: '## [t3] From Antigravity (Gemini): Three' });
  const r3 = await waker.flush();
  assert.equal(r3.fired, false);
  assert.ok(stderr.read().includes('timeout after 25ms'));

  // Subsequent call still works cleanly
  mode = 'ok';
  waker.notify({ bot: 'gemini', heading: '## [t4] From Antigravity (Gemini): Four' });
  const r4 = await waker.flush();
  assert.equal(r4.ok, true);
  assert.equal(r4.status, 200);
  assert.ok(!stdout.read().includes(token));
  assert.ok(!stderr.read().includes(token));

  waker.close();
});

test('Baseline seed on first bridge run does NOT fire; subsequent Gemini entry wakes Claude and close() cancels pending timer', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-wake-bridge-'));
  try {
    const bridgeFile = path.join(tmp, 'claude-antigravity-bridge.md');
    fs.writeFileSync(
      bridgeFile,
      [
        '# Bridge',
        '## [2026-11-21T16:00:00Z] From Antigravity (Gemini): Historical baseline entry',
        'Old content.'
      ].join('\n') + '\n',
      'utf8'
    );

    const wakeCalls = [];
    const slackCalls = [];
    const fetchFn = async (url, opts) => {
      if (url === 'https://example.test/claude-fire') {
        wakeCalls.push({ url, opts });
        return { ok: true, status: 200 };
      }
      slackCalls.push({ url, opts });
      return { ok: true, status: 200, json: async () => ({ ok: true, ts: '1.0' }) };
    };

    const env = {
      CAHOOTS_SLACK_CHANNEL_ID: 'C123',
      CAHOOTS_SLACK_TOKEN_CLAUDE: 'tok-claude',
      CAHOOTS_SLACK_TOKEN_GEMINI: 'tok-gemini',
      CAHOOTS_SLACK_TOKEN_CAHOOTS: 'tok-cahoots',
      CLAUDE_ROUTINE_FIRE_TOKEN: 'test-bridge-wake-token',
      CLAUDE_ROUTINE_FIRE_URL: 'https://example.test/claude-fire'
    };

    const handle = await startBridgeWatch({
      bridgeFile,
      stateDir: tmp,
      env,
      debounceMs: 20,
      wakeDebounceMs: 40,
      fetchFn,
      stdout: makeBufferStream(),
      stderr: makeBufferStream()
    });

    try {
      // Baseline seed must NOT post to Slack or wake Claude
      await sleep(80);
      assert.equal(slackCalls.length, 0);
      assert.equal(wakeCalls.length, 0);

      // Appending a Claude entry posts to Slack but NEVER wakes Claude
      fs.appendFileSync(
        bridgeFile,
        '\n## [2026-11-21T16:05:00Z] From Claude: Brief for Gemini\nPlease do X.\n',
        'utf8'
      );
      await handle.trigger();
      await sleep(80);
      assert.equal(slackCalls.length, 1);
      assert.equal(wakeCalls.length, 0);

      // Appending a Gemini entry posts to Slack AND wakes Claude after debounce
      fs.appendFileSync(
        bridgeFile,
        '\n## [2026-11-21T16:10:00Z] From Antigravity (Gemini): Result for X\nDone.\n',
        'utf8'
      );
      await handle.trigger();
      await sleep(80);
      assert.equal(slackCalls.length, 2);
      assert.equal(wakeCalls.length, 1);
      assert.deepEqual(JSON.parse(wakeCalls[0].opts.body), {
        text: '## [2026-11-21T16:10:00Z] From Antigravity (Gemini): Result for X'
      });

      // Appending another Gemini entry then immediately calling close() cancels pending timer
      fs.appendFileSync(
        bridgeFile,
        '\n## [2026-11-21T16:15:00Z] From Antigravity (Gemini): Cancelled before fire\nPending.\n',
        'utf8'
      );
      await handle.trigger();
      handle.close();
      await sleep(80);
      assert.equal(wakeCalls.length, 1);
    } finally {
      handle.close();
    }

    // Also verify syncBridgeToSlack directly on a fresh stateDir does not wake on baseline
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-wake-direct-'));
    try {
      let directCalls = 0;
      const waker = createClaudeWaker({
        env,
        fetchFn: async () => {
          directCalls++;
          return { ok: true, status: 200 };
        },
        debounceMs: 10,
        stdout: makeBufferStream(),
        stderr: makeBufferStream()
      });
      const res = await syncBridgeToSlack({
        bridgeFile,
        stateDir: tmp2,
        env,
        fetchFn,
        waker
      });
      assert.equal(res.baseline, true);
      await sleep(40);
      assert.equal(directCalls, 0);
      waker.close();
    } finally {
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
