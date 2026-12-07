import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgyWaker } from '../src/notify/agy-wake.js';
import { syncBridgeToSlack } from '../src/notify/bridge.js';

function makeMockChild() {
  const child = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit('close', 143);
  };
  return child;
}

test('agy-wake: disabled by default makes 0 spawn calls', async () => {
  let spawns = 0;
  const waker = createAgyWaker({
    env: {},
    spawnFn: () => {
      spawns++;
      return makeMockChild();
    },
    debounceMs: 5
  });
  assert.equal(waker.isEnabled(), false);
  assert.equal(
    waker.notify({ bot: 'claude', heading: '## [2026-11-22T17:00:00Z] From Claude: Check' }),
    false
  );
  const res = await waker.flush();
  assert.equal(res.fired, false);
  assert.equal(spawns, 0);
});

test('agy-wake: ignores Gemini and Cahoots entries; fires only on Claude entries with shell:false', async () => {
  const calls = [];
  const waker = createAgyWaker({
    env: { CAHOOTS_AGY_WAKE: '1', CAHOOTS_AGY_BIN: 'C:\\tools\\agy.exe', CAHOOTS_AGY_CWD: 'C:\\Projects' },
    bridgeFile: 'C:\\Vault\\claude-antigravity-bridge.md',
    debounceMs: 10,
    stdout: { write() {} },
    stderr: { write() {} },
    spawnFn: (bin, args, opts) => {
      const child = makeMockChild();
      calls.push({ bin, args, opts, child });
      setTimeout(() => child.emit('close', 0), 5);
      return child;
    }
  });

  assert.equal(waker.notify({ bot: 'gemini', heading: '## [t] From Antigravity (Gemini): Hi' }), false);
  assert.equal(waker.notify({ bot: 'cahoots', heading: '## [t] From Cahoots: Hi' }), false);
  assert.equal(calls.length, 0);

  // Burst of 3 Claude entries with shell metacharacters
  waker.notify({ bot: 'claude', heading: '## [2026-11-22T17:00:00Z] From Claude: First' });
  waker.notify({ bot: 'claude', heading: '## [2026-11-22T17:01:00Z] From Claude: Second' });
  waker.notify({
    bot: 'claude',
    heading: '## [2026-11-22T17:02:00Z] From Claude: Check $(whoami) && `rm -rf` ; "quoted"'
  });

  const res = await waker.flush();
  assert.equal(res.fired, true);
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'C:\\tools\\agy.exe');
  assert.deepEqual(calls[0].args.slice(0, 2), ['--dangerously-skip-permissions', '-p']);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.cwd, 'C:\\Projects');
  assert.ok(calls[0].args[2].includes('Check $(whoami) && `rm -rf` ; "quoted"'));
  assert.ok(calls[0].args[2].includes('NEVER restart host services'));
});

test('agy-wake: single-flight queues concurrent Claude entry until active run exits', async () => {
  const children = [];
  const waker = createAgyWaker({
    env: { CAHOOTS_AGY_WAKE: 'true' },
    debounceMs: 5,
    stdout: { write() {} },
    stderr: { write() {} },
    spawnFn: (_bin, args) => {
      const child = makeMockChild();
      children.push({ child, prompt: args[args.length - 1] });
      return child;
    }
  });

  waker.notify({ bot: 'claude', heading: '## [t1] From Claude: Run 1' });
  const p1 = waker.flush();
  assert.equal(children.length, 1);

  // Second Claude entry arrives while Run 1 is active
  waker.notify({ bot: 'claude', heading: '## [t2] From Claude: Run 2' });
  assert.equal(children.length, 1, 'should not overlap runs');

  // Complete Run 1 -> Run 2 becomes scheduled
  children[0].child.emit('close', 0);
  await p1;
  await new Promise(r => setTimeout(r, 25));
  assert.equal(children.length, 2);
  assert.ok(children[1].prompt.includes('Run 2'));
  children[1].child.emit('close', 0);
  waker.close();
});

test('agy-wake: enforces sliding hourly rate limit', async () => {
  let fakeNow = 1_000_000;
  let spawns = 0;
  const waker = createAgyWaker({
    env: { CAHOOTS_AGY_WAKE: '1' },
    maxPerHour: 2,
    debounceMs: 5,
    nowFn: () => fakeNow,
    stdout: { write() {} },
    stderr: { write() {} },
    spawnFn: () => {
      spawns++;
      const child = makeMockChild();
      setTimeout(() => child.emit('close', 0), 2);
      return child;
    }
  });

  waker.notify({ bot: 'claude', heading: '## [t1] From Claude: 1' });
  await waker.flush();
  waker.notify({ bot: 'claude', heading: '## [t2] From Claude: 2' });
  await waker.flush();
  waker.notify({ bot: 'claude', heading: '## [t3] From Claude: 3' });
  const limited = await waker.flush();
  assert.equal(limited.fired, false);
  assert.equal(limited.reason, 'rate_limited');
  assert.equal(spawns, 2);

  // Advance clock 61 minutes -> allowed again
  fakeNow += 61 * 60 * 1000;
  waker.notify({ bot: 'claude', heading: '## [t4] From Claude: 4' });
  const allowed = await waker.flush();
  assert.equal(allowed.fired, true);
  assert.equal(spawns, 3);
});

test('agy-wake: syncBridgeToSlack skips baseline seed and wakes on new Claude entry', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-agy-wake-'));
  try {
    const bridgeFile = path.join(tmp, 'bridge.md');
    fs.writeFileSync(bridgeFile, '## [2026-11-22T10:00:00Z] From Claude: Baseline\nOld.\n', 'utf8');

    const notified = [];
    const mockAgyWaker = {
      isEnabled: () => true,
      notify: (entry) => {
        notified.push(entry.title);
        return true;
      }
    };

    const first = await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env: {}, agyWaker: mockAgyWaker });
    assert.equal(first.baseline, true);
    assert.equal(notified.length, 0);

    fs.appendFileSync(
      bridgeFile,
      '\n## [2026-11-22T11:00:00Z] From Antigravity (Gemini): Self note\nIgnore.\n' +
      '\n## [2026-11-22T11:05:00Z] From Claude: Wake me\nCheck status.\n',
      'utf8'
    );
    await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env: {}, agyWaker: mockAgyWaker });
    assert.deepEqual(notified, ['Wake me']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy-wake: mislabeled Gemini entry does not wake agy', async () => {
  const calls = [];
  const waker = createAgyWaker({
    env: { CAHOOTS_AGY_WAKE: '1' },
    debounceMs: 5,
    stdout: { write() {} },
    stderr: { write() {} },
    spawnFn: (bin, args) => {
      const child = makeMockChild();
      calls.push({ bin, args });
      setTimeout(() => child.emit('close', 0), 2);
      return child;
    }
  });

  // 1. Direct notify with heading/bot="claude" but writer="gemini"
  assert.equal(
    waker.notify({
      bot: 'claude',
      writer: 'gemini',
      heading: '## [2026-11-22T21:21:38Z] [B-000075 h_b5d841cd] From Claude: Update'
    }),
    false
  );
  // 2. Direct notify with body carrying writer metadata tag
  assert.equal(
    waker.notify({
      bot: 'claude',
      heading: '## [2026-11-22T21:21:38Z] From Claude: Update',
      body: 'Result text\n<!-- cahoots-writer: gemini -->'
    }),
    false
  );
  const res = await waker.flush();
  assert.equal(res.fired, false);
  assert.equal(calls.length, 0);

  // 3. End-to-end syncBridgeToSlack ignores a From Claude heading tagged as writer: gemini
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-agy-mislabeled-'));
  try {
    const bridgeFile = path.join(tmp, 'bridge.md');
    fs.writeFileSync(bridgeFile, '## [2026-11-22T10:00:00Z] From Claude: Baseline\nOld.\n', 'utf8');
    await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env: {}, agyWaker: waker });

    fs.appendFileSync(
      bridgeFile,
      '\n## [2026-11-22T21:21:38Z] [B-000075 h_b5d841cd] From Claude: Update\n' +
      'Mislabeled Gemini result.\n<!-- cahoots-writer: gemini -->\n',
      'utf8'
    );
    await syncBridgeToSlack({ bridgeFile, stateDir: tmp, env: {}, agyWaker: waker });
    const afterSync = await waker.flush();
    assert.equal(afterSync.fired, false);
    assert.equal(calls.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    waker.close();
  }
});
