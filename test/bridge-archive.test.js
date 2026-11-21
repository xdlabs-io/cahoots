import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  archiveBridge,
  maybeArchiveBridge,
  readArchiveState,
  ARCHIVE_DIR_NAME,
  ARCHIVE_POINTER_LINE
} from '../src/notify/bridge-archive.js';
import { parseBridgeMarkdown, startBridgeWatch } from '../src/notify/bridge.js';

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

function makeEntry(ts, sender, title, bodyLines) {
  return [`## [${ts}] ${sender}: ${title}`, ...bodyLines].join('\n');
}

function buildMultiMonthBridge() {
  const header = [
    '# Claude <-> Antigravity Shared Bridge',
    '',
    '- **Last Updated**: 2026-12-01',
    '- **Active Services**: Test'
  ].join('\n');

  const entries = [];
  // 4 entries in Oct 2026
  for (let i = 1; i <= 4; i++) {
    const day = String(10 + i).padStart(2, '0');
    const sender = i % 2 === 1 ? 'From Claude' : 'From Antigravity (Gemini)';
    entries.push(
      makeEntry(`2026-10-${day}T10:00:00Z`, sender, `Oct Task ${i}`, [
        `- Oct detail line A for ${i}`,
        `  - Preserved indent & chars: \`foo_${i}\` & <bar>`
      ])
    );
  }

  // 12 entries in Nov 2026
  for (let i = 1; i <= 12; i++) {
    const day = String(10 + i).padStart(2, '0');
    const sender = i % 2 === 1 ? 'From Claude' : 'From Antigravity (Gemini)';
    entries.push(
      makeEntry(`2026-11-${day}T12:00:00Z`, sender, `Nov Task ${i}`, [
        `- Nov detail line for ${i}`,
        `Result: ok-${i}`
      ])
    );
  }

  // 3 entries in Dec 2026
  for (let i = 1; i <= 3; i++) {
    const hour = String(i).padStart(2, '0');
    const sender = i % 2 === 1 ? 'From Claude' : 'From Antigravity (Gemini)';
    entries.push(
      makeEntry(`2026-12-01T${hour}:00:00Z`, sender, `Dec Task ${i}`, [
        `- Dec detail line for ${i}`
      ])
    );
  }

  // Total = 4 Oct + 12 Nov + 3 Dec = 19 entries
  return {
    raw: `${header}\n\n${entries.join('\n\n')}\n`,
    entries,
    total: entries.length
  };
}

test('Rollover across Oct + Nov + Dec moves older entries, keeps current month + last 10, preserves exact text/order, and adds header pointer', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-archive-multi-'));
  try {
    const bridgeFile = path.join(tmp, 'claude-antigravity-bridge.md');
    const fixture = buildMultiMonthBridge();
    fs.writeFileSync(bridgeFile, fixture.raw, 'utf8');

    const beforeEntries = parseBridgeMarkdown(fs.readFileSync(bridgeFile, 'utf8'));
    assert.equal(beforeEntries.length, 19);

    const res = await archiveBridge({
      bridgeFile,
      stateDir: tmp,
      now: new Date('2026-12-01T05:00:00Z')
    });

    assert.equal(res.skipped, false);
    assert.equal(res.currentMonth, '2026-12');
    // 19 total -> last 10 kept (7 Nov + 3 Dec), 9 archived (4 Oct + 5 Nov)
    assert.equal(res.kept, 10);
    assert.equal(res.archived, 9);
    assert.equal(res.kept + res.archived, beforeEntries.length);
    assert.deepEqual(res.months, ['2026-10', '2026-11']);

    const archiveDir = path.join(tmp, ARCHIVE_DIR_NAME);
    const octFile = path.join(archiveDir, 'claude-antigravity-bridge-2026-10.md');
    const novFile = path.join(archiveDir, 'claude-antigravity-bridge-2026-11.md');
    assert.ok(fs.existsSync(octFile));
    assert.ok(fs.existsSync(novFile));

    const octRaw = fs.readFileSync(octFile, 'utf8');
    const novRaw = fs.readFileSync(novFile, 'utf8');
    const liveRaw = fs.readFileSync(bridgeFile, 'utf8');

    // Header pointer added cleanly
    assert.ok(liveRaw.includes(ARCHIVE_POINTER_LINE));
    assert.ok(liveRaw.includes('- **Last Updated**: 2026-12-01'));

    const octParsed = parseBridgeMarkdown(octRaw);
    const novParsed = parseBridgeMarkdown(novRaw);
    const liveParsed = parseBridgeMarkdown(liveRaw);

    assert.equal(octParsed.length, 4);
    assert.equal(novParsed.length, 5);
    assert.equal(liveParsed.length, 10);
    assert.equal(octParsed.length + novParsed.length + liveParsed.length, beforeEntries.length);

    // Exact order & exact text preserved across Oct -> Nov -> Live
    const recombinedTitles = [
      ...octParsed.map(e => e.title),
      ...novParsed.map(e => e.title),
      ...liveParsed.map(e => e.title)
    ];
    assert.deepEqual(
      recombinedTitles,
      beforeEntries.map(e => e.title)
    );

    // Spot-check exact body text preservation including special chars & indentation
    assert.ok(octRaw.includes(fixture.entries[0]));
    assert.ok(octRaw.includes(fixture.entries[3]));
    assert.ok(novRaw.includes(fixture.entries[4]));
    assert.ok(novRaw.includes(fixture.entries[8]));
    assert.ok(liveRaw.includes(fixture.entries[9]));
    assert.ok(liveRaw.includes(fixture.entries[18]));

    // State file recorded lastRolloverMonth
    const state = readArchiveState(tmp);
    assert.equal(state.lastRolloverMonth, '2026-12');
    assert.equal(state.lastArchivedCount, 9);

    // Lockfile cleaned up
    assert.equal(fs.existsSync(`${bridgeFile}.lock`), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Mid-rollover concurrent append is preserved in live file without dropping any entry', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-archive-concurrent-'));
  try {
    const bridgeFile = path.join(tmp, 'claude-antigravity-bridge.md');
    const fixture = buildMultiMonthBridge();
    fs.writeFileSync(bridgeFile, fixture.raw, 'utf8');

    const concurrentEntry = makeEntry(
      '2026-12-01T05:01:00Z',
      'From Antigravity (Gemini)',
      'Concurrent mid-rollover write',
      ['- Must never be dropped during atomic swap.']
    );

    const res = await archiveBridge({
      bridgeFile,
      stateDir: tmp,
      now: new Date('2026-12-01T05:00:30Z'),
      onBeforeSwap: async ({ bridgeFile: target }) => {
        fs.appendFileSync(target, `\n${concurrentEntry}\n`, 'utf8');
      }
    });

    assert.equal(res.skipped, false);
    assert.equal(res.archived, 9);
    assert.equal(res.concurrentAppends, 1);
    assert.equal(res.kept, 11); // 10 kept + 1 concurrent append
    assert.equal(res.kept + res.archived, fixture.total + 1);

    const liveRaw = fs.readFileSync(bridgeFile, 'utf8');
    const liveParsed = parseBridgeMarkdown(liveRaw);
    assert.equal(liveParsed.length, 11);
    assert.equal(liveParsed[liveParsed.length - 1].title, 'Concurrent mid-rollover write');
    assert.ok(liveRaw.includes(concurrentEntry));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Watcher + Slack + Claude wake integration -> rollover causes 0 Slack posts and 0 wake fires', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-archive-watch-'));
  try {
    const bridgeFile = path.join(tmp, 'claude-antigravity-bridge.md');
    const fixture = buildMultiMonthBridge();
    fs.writeFileSync(bridgeFile, fixture.raw, 'utf8');

    const slackCalls = [];
    const wakeCalls = [];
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
      CLAUDE_ROUTINE_FIRE_TOKEN: 'test-archive-wake-token',
      CLAUDE_ROUTINE_FIRE_URL: 'https://example.test/claude-fire',
      CAHOOTS_BRIDGE_ARCHIVE: 'on'
    };

    // Start in November -> baseline seeded, rollover does NOT run yet
    let fakeNow = new Date('2026-11-28T12:00:00Z');
    const stdout = makeBufferStream();
    const stderr = makeBufferStream();

    const handle = await startBridgeWatch({
      bridgeFile,
      stateDir: tmp,
      env,
      debounceMs: 25,
      wakeDebounceMs: 30,
      archiveIntervalMs: 60 * 60 * 1000,
      nowFn: () => fakeNow,
      fetchFn,
      stdout,
      stderr
    });

    try {
      // On startup in Nov (2026-11-28), missed-rollover archives the 4 Oct entries
      // with 0 Slack posts and 0 Claude wake fires
      await sleep(80);
      assert.equal(slackCalls.length, 0);
      assert.equal(wakeCalls.length, 0);
      assert.ok(stdout.read().includes('Archived 4 entries into Bridge Archive (2026-10)'));
      assert.equal(parseBridgeMarkdown(fs.readFileSync(bridgeFile, 'utf8')).length, 15);

      // Advance clock to 2026-12-01 and trigger rollover check -> archives 5 older Nov entries, keeps last 10
      fakeNow = new Date('2026-12-01T00:05:00Z');
      const archiveRes = await handle.checkArchive();
      assert.equal(archiveRes.skipped, false);
      assert.equal(archiveRes.archived, 5);
      assert.equal(archiveRes.kept, 10);

      // Even if sync is manually triggered after rollover, 0 Slack posts and 0 wake fires
      await handle.trigger();
      await sleep(120);
      assert.equal(slackCalls.length, 0);
      assert.equal(wakeCalls.length, 0);
      assert.ok(stdout.read().includes('Archived 5 entries into Bridge Archive (2026-11)'));

      // Appending a genuinely new Gemini entry after rollover STILL posts to Slack & wakes Claude
      const newEntry = makeEntry(
        '2026-12-01T06:00:00Z',
        'From Antigravity (Gemini)',
        'Post-rollover fresh update',
        ['All systems green after archive.']
      );
      fs.appendFileSync(bridgeFile, `\n${newEntry}\n`, 'utf8');
      await handle.trigger();
      await sleep(100);
      assert.equal(slackCalls.length, 1);
      assert.equal(wakeCalls.length, 1);
      assert.deepEqual(JSON.parse(wakeCalls[0].opts.body), {
        text: '## [2026-12-01T06:00:00Z] From Antigravity (Gemini): Post-rollover fresh update'
      });
    } finally {
      handle.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Idempotency & stale lock recovery -> running rollover twice does not duplicate archived entries or pointer line', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-archive-idempotent-'));
  try {
    const bridgeFile = path.join(tmp, 'claude-antigravity-bridge.md');
    const fixture = buildMultiMonthBridge();
    fs.writeFileSync(bridgeFile, fixture.raw, 'utf8');

    // Create a stale lockfile older than staleLockMs
    const lockPath = `${bridgeFile}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: 0 }), 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const decDate = new Date('2026-12-01T01:00:00Z');
    const first = await maybeArchiveBridge({
      bridgeFile,
      stateDir: tmp,
      now: decDate,
      staleLockMs: 1_000
    });
    assert.equal(first.skipped, false);
    assert.equal(first.archived, 9);

    const archiveDir = path.join(tmp, ARCHIVE_DIR_NAME);
    const octPath = path.join(archiveDir, 'claude-antigravity-bridge-2026-10.md');
    const novPath = path.join(archiveDir, 'claude-antigravity-bridge-2026-11.md');
    const octSnapshot = fs.readFileSync(octPath, 'utf8');
    const novSnapshot = fs.readFileSync(novPath, 'utf8');
    const liveSnapshot = fs.readFileSync(bridgeFile, 'utf8');

    // Second maybeArchiveBridge call in same month is a clean no-op
    const secondMaybe = await maybeArchiveBridge({
      bridgeFile,
      stateDir: tmp,
      now: decDate
    });
    assert.equal(secondMaybe.skipped, true);
    assert.equal(secondMaybe.reason, 'already_rolled_over');

    // Direct archiveBridge call is also a clean no-op (only last 10 remain)
    const secondDirect = await archiveBridge({
      bridgeFile,
      stateDir: tmp,
      now: decDate
    });
    assert.equal(secondDirect.skipped, true);
    assert.equal(secondDirect.reason, 'nothing_to_archive');

    // Even if an already-archived Oct entry is re-inserted into live and archived again,
    // archive file deduplicates and does NOT duplicate entries or header pointer
    fs.writeFileSync(bridgeFile, `${fixture.entries[0]}\n\n${liveSnapshot}`, 'utf8');
    const thirdDirect = await archiveBridge({
      bridgeFile,
      stateDir: tmp,
      now: decDate
    });
    assert.equal(thirdDirect.skipped, false);
    assert.equal(thirdDirect.archived, 0);
    assert.equal(thirdDirect.alreadyArchived, 1);

    assert.equal(fs.readFileSync(octPath, 'utf8'), octSnapshot);
    assert.equal(fs.readFileSync(novPath, 'utf8'), novSnapshot);

    const pointerCount = (fs.readFileSync(bridgeFile, 'utf8').match(/Bridge Archive\/claude-antigravity-bridge-YYYY-MM\.md/g) || []).length;
    assert.equal(pointerCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
