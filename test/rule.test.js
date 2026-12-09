import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { parseLedger, recordRulingInMarkdown } from '../src/parser.js';
import { notify, getSlackStatePath, loadSlackState } from '../src/notify/index.js';
import { sanitizeRulingText, applyRuling } from '../src/slack/rule.js';
import {
  parseRuleCommandText,
  createSlackHandlers,
  startSlackApp
} from '../src/slack/app.js';

const LEDGER_WITH_ESCALATION = `# CAHOOTS Deliberation Ledger
> Mission: Phase 2 Slack ruling tests.
> Policy: autonomous

## Roster
- @architect (Claude 3.7 Sonnet)
- @builder (Gemini 2.5 Pro)
- @auditor (OpenAI o3-mini)
- @human (Lead Developer)

## Active Deliberations

### RFC-001: No Escalation Yet
- **Status**: In Review
- **Created**: 2026-11-20T10:00:00Z
- **Author**: @architect
- **Summary**: Proposal still under review with no escalation.

### RFC-002: Inbound Webhook Processing Strategy
- **Status**: [ESCALATED: Awaiting Human Ruling]
- **Created**: 2026-11-20T16:00:00Z
- **Author**: @architect
- **Summary**: Buffer raw webhook payloads to survive serverless timeouts.
- **Escalation** [@builder | 2026-11-21T10:00:00Z]:
  - Reason: Conflict between serverless execution constraints and local persistence.
  - Options:
    - [A] Local SQLite buffer
    - [B] Upstash Redis REST API
  - Recommendation: Option B for production reliability.

### RFC-003: Already Ruled RFC
- **Status**: Consensus Achieved (Ruling by @human)
- **Created**: 2026-11-19T12:00:00Z
- **Author**: @architect
- **Summary**: Already decided.
- **Escalation** [@auditor | 2026-11-19T13:00:00Z]:
  - Reason: Needed tie-breaker.
  - Options:
    - [A] Keep current
    - [B] Migrate
- **HUMAN RULING** [@human | 2026-11-19T14:00:00Z]:
  - Decision: Option A: Keep current

## Task Board

## Decision Log (ADRs)
- **ADR-001** (2026-11-18): Initial baseline.
- **ADR-004** (2026-11-19): Option A: Keep current. Binding ruling by @human on RFC-003.
`;

const AUTH_CONFIG = {
  rulerId: 'U_OPERATOR',
  teamId: 'T_WORKSPACE',
  gitMode: 'off'
};

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  }).trim();
}

function setupGitRepoWithBareRemote(ledgerContent = LEDGER_WITH_ESCALATION) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-git-'));
  const bareDir = path.join(root, 'remote.git');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  git(bareDir, ['init', '--bare', '-b', 'main']);
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['config', 'user.email', 'test@cahoots.local']);
  git(workDir, ['config', 'user.name', 'Cahoots Test']);
  git(workDir, ['remote', 'add', 'origin', bareDir]);

  fs.writeFileSync(path.join(workDir, 'CAHOOTS.md'), ledgerContent, 'utf8');
  fs.writeFileSync(path.join(workDir, 'notes.txt'), 'initial notes\n', 'utf8');
  git(workDir, ['add', 'CAHOOTS.md', 'notes.txt']);
  git(workDir, ['commit', '-m', 'initial commit']);
  git(workDir, ['push', '-u', 'origin', 'main']);

  return { root, bareDir, workDir };
}

test('1. Unauthorized user or wrong team is refused and leaves CAHOOTS.md byte-identical', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-auth-'));
  const ledgerPath = path.join(tmpDir, 'CAHOOTS.md');
  fs.writeFileSync(ledgerPath, LEDGER_WITH_ESCALATION, 'utf8');
  const beforeBytes = fs.readFileSync(ledgerPath);

  try {
    const wrongUser = await applyRuling({
      dir: tmpDir,
      rfcId: 'RFC-002',
      optionKey: 'B',
      text: 'Go with Upstash',
      slackUserId: 'U_INTRUDER',
      teamId: 'T_WORKSPACE',
      config: AUTH_CONFIG
    });
    assert.equal(wrongUser.ok, false);
    assert.equal(wrongUser.unauthorized, true);
    assert.equal(wrongUser.message, 'Not authorized');

    const wrongTeam = await applyRuling({
      dir: tmpDir,
      rfcId: 'RFC-002',
      optionKey: 'B',
      text: 'Go with Upstash',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_OTHER',
      config: AUTH_CONFIG
    });
    assert.equal(wrongTeam.ok, false);
    assert.equal(wrongTeam.unauthorized, true);
    assert.equal(wrongTeam.message, 'Not authorized');

    const afterBytes = fs.readFileSync(ledgerPath);
    assert.ok(beforeBytes.equals(afterBytes));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. Ruling text with newline and ### RFC-999 is sanitized to one line and preserves RFC count', async () => {
  assert.equal(
    sanitizeRulingText('### > - Go with B\n### RFC-999: Injected\r\n- **Status**: Hacked'),
    'Go with B ### RFC-999: Injected - **Status**: Hacked'
  );
  assert.equal(sanitizeRulingText('a'.repeat(650)).length, 500);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-san-'));
  const ledgerPath = path.join(tmpDir, 'CAHOOTS.md');
  fs.writeFileSync(ledgerPath, LEDGER_WITH_ESCALATION, 'utf8');
  const beforeCount = parseLedger(LEDGER_WITH_ESCALATION).deliberations.length;

  try {
    const res = await applyRuling({
      dir: tmpDir,
      rfcId: 'RFC-002',
      optionKey: '',
      text: '### Option B\n### RFC-999: Injected Proposal\n- **Status**: In Review',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: AUTH_CONFIG
    });

    assert.equal(res.ok, true);
    assert.ok(!res.decision.includes('\n'));
    assert.ok(!res.decision.startsWith('#'));

    const updatedRaw = fs.readFileSync(ledgerPath, 'utf8');
    const parsed = parseLedger(updatedRaw);
    assert.equal(parsed.deliberations.length, beforeCount);
    assert.equal(parsed.deliberations.find(d => d.id === 'RFC-999'), undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Unknown RFC, RFC without escalation, and already-ruled RFC are refused cleanly with no write', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-val-'));
  const ledgerPath = path.join(tmpDir, 'CAHOOTS.md');
  fs.writeFileSync(ledgerPath, LEDGER_WITH_ESCALATION, 'utf8');
  const beforeBytes = fs.readFileSync(ledgerPath);

  try {
    const unknown = await applyRuling({
      dir: tmpDir,
      rfcId: 'RFC-404',
      optionKey: 'A',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: AUTH_CONFIG
    });
    assert.equal(unknown.ok, false);
    assert.match(unknown.message, /not found/i);

    const noEsc = await applyRuling({
      dir: tmpDir,
      rfcId: 'RFC-001',
      optionKey: 'A',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: AUTH_CONFIG
    });
    assert.equal(noEsc.ok, false);
    assert.match(noEsc.message, /no active escalation/i);

    const alreadyRuled = await applyRuling({
      dir: tmpDir,
      rfcId: 'RFC-003',
      optionKey: 'B',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: AUTH_CONFIG
    });
    assert.equal(alreadyRuled.ok, false);
    assert.match(alreadyRuled.message, /already has a human ruling/i);

    assert.ok(beforeBytes.equals(fs.readFileSync(ledgerPath)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Valid ruling sets humanRuling, updates status, adds Via: slack, and assigns sequential ADR id', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-valid-'));
  const ledgerPath = path.join(tmpDir, 'CAHOOTS.md');
  fs.writeFileSync(ledgerPath, LEDGER_WITH_ESCALATION, 'utf8');

  try {
    const res = await applyRuling({
      dir: tmpDir,
      rfcId: 'RFC-002',
      optionKey: 'B',
      text: 'Go with Upstash',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: AUTH_CONFIG,
      date: '2026-11-21T12:00:00Z'
    });

    assert.equal(res.ok, true);
    assert.equal(res.adrId, 'ADR-005');

    const raw = fs.readFileSync(ledgerPath, 'utf8');
    assert.ok(raw.includes('  - Via: slack'));

    const ledger = parseLedger(raw);
    const rfc2 = ledger.deliberations.find(d => d.id === 'RFC-002');
    assert.ok(rfc2);
    assert.match(rfc2.status, /Consensus Achieved/i);
    assert.ok(rfc2.humanRuling);
    assert.equal(rfc2.humanRuling.author, '@human');
    assert.equal(rfc2.humanRuling.decision, 'Option B: Go with Upstash');
    assert.equal(rfc2.humanRuling.via, 'slack');
    assert.equal(ledger.adrs[0].id, 'ADR-005');

    // Verify empty ADR section starts at ADR-001
    const noAdrMd = LEDGER_WITH_ESCALATION.replace(/## Decision Log[\s\S]*$/, '## Decision Log (ADRs)\n');
    const firstAdrMd = recordRulingInMarkdown(noAdrMd, {
      rfcId: 'RFC-002',
      rulingText: 'Option B',
      author: '@human',
      date: '2026-11-21T12:00:00Z'
    });
    assert.equal(parseLedger(firstAdrMd).adrs[0].id, 'ADR-001');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5a. Git: commit contains ONLY CAHOOTS.md even when other files are dirty or staged', async () => {
  const { root, bareDir, workDir } = setupGitRepoWithBareRemote();
  try {
    // Modify an existing tracked file, create an untracked file, AND stage another file
    fs.writeFileSync(path.join(workDir, 'notes.txt'), 'dirty unstaged change\n', 'utf8');
    fs.writeFileSync(path.join(workDir, 'staged.txt'), 'staged file should not be committed\n', 'utf8');
    fs.writeFileSync(path.join(workDir, 'untracked.txt'), 'untracked\n', 'utf8');
    git(workDir, ['add', 'staged.txt']);

    const res = await applyRuling({
      dir: workDir,
      rfcId: 'RFC-002',
      optionKey: 'B',
      text: 'Upstash Redis',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: { rulerId: 'U_OPERATOR', teamId: 'T_WORKSPACE', gitMode: 'commit-push' }
    });

    assert.equal(res.ok, true);
    assert.equal(res.committed, true);
    assert.equal(res.pushed, true);
    assert.ok(res.sha);

    const committedFiles = git(workDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(committedFiles, ['CAHOOTS.md']);

    const commitSubject = git(workDir, ['log', '-1', '--pretty=format:%s']);
    assert.equal(commitSubject, 'cahoots: HUMAN RULING RFC-002 via Slack');

    // Bare repo HEAD matches pushed commit
    const bareSha = git(bareDir, ['rev-parse', '--short', 'refs/heads/main']);
    assert.equal(bareSha, res.sha);

    // Other dirty/staged files are still untouched in working tree/index
    assert.equal(fs.readFileSync(path.join(workDir, 'notes.txt'), 'utf8'), 'dirty unstaged change\n');
    assert.equal(fs.readFileSync(path.join(workDir, 'staged.txt'), 'utf8'), 'staged file should not be committed\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5b. Git: rejected push triggers one pull --rebase and succeeds on retry', async () => {
  const { root, bareDir, workDir } = setupGitRepoWithBareRemote();
  const peerDir = path.join(root, 'peer');

  try {
    git(root, ['clone', bareDir, peerDir]);
    git(peerDir, ['config', 'user.email', 'peer@cahoots.local']);
    git(peerDir, ['config', 'user.name', 'Peer Agent']);

    let pushedDivergentCommit = false;
    const res = await applyRuling({
      dir: workDir,
      rfcId: 'RFC-002',
      optionKey: 'B',
      text: 'Upstash Redis',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: { rulerId: 'U_OPERATOR', teamId: 'T_WORKSPACE', gitMode: 'commit-push' },
      onBeforePush: () => {
        // Simulate another agent pushing a non-conflicting commit right before our push
        fs.writeFileSync(path.join(peerDir, 'peer-work.txt'), 'concurrent commit\n', 'utf8');
        git(peerDir, ['add', 'peer-work.txt']);
        git(peerDir, ['commit', '-m', 'peer commit']);
        git(peerDir, ['push', 'origin', 'main']);
        pushedDivergentCommit = true;
      }
    });

    assert.equal(pushedDivergentCommit, true);
    assert.equal(res.ok, true);
    assert.equal(res.committed, true);
    assert.equal(res.pushed, true);
    assert.equal(res.retried, true);
    assert.ok(res.sha);

    const bareSha = git(bareDir, ['rev-parse', '--short', 'refs/heads/main']);
    assert.equal(bareSha, res.sha);
    assert.equal(fs.existsSync(path.join(workDir, 'peer-work.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5c. Git: unrecoverable push failure keeps local commit and reports push failed without force-push', async () => {
  const { root, bareDir, workDir } = setupGitRepoWithBareRemote();
  const peerDir = path.join(root, 'peer');

  try {
    git(root, ['clone', bareDir, peerDir]);
    git(peerDir, ['config', 'user.email', 'peer@cahoots.local']);
    git(peerDir, ['config', 'user.name', 'Peer Agent']);

    const res = await applyRuling({
      dir: workDir,
      rfcId: 'RFC-002',
      optionKey: 'B',
      text: 'Upstash Redis',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: { rulerId: 'U_OPERATOR', teamId: 'T_WORKSPACE', gitMode: 'commit-push' },
      onBeforePush: () => {
        // Push a conflicting CAHOOTS.md edit from peer so rebase fails cleanly
        const peerLedger = path.join(peerDir, 'CAHOOTS.md');
        const modified = fs.readFileSync(peerLedger, 'utf8')
          .replace('[ESCALATED: Awaiting Human Ruling]', '[ESCALATED: Peer Conflict]');
        fs.writeFileSync(peerLedger, modified, 'utf8');
        git(peerDir, ['add', 'CAHOOTS.md']);
        git(peerDir, ['commit', '-m', 'conflicting ledger edit']);
        git(peerDir, ['push', 'origin', 'main']);
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.committed, true);
    assert.equal(res.pushed, false);
    assert.ok(res.localSha);
    assert.match(res.message, /push failed/i);
    assert.ok(res.gitError);

    // Local commit is preserved and repo is NOT stuck in rebase state
    assert.equal(git(workDir, ['rev-parse', '--short', 'HEAD']), res.localSha);
    assert.equal(fs.existsSync(path.join(workDir, '.git', 'rebase-merge')), false);
    assert.equal(fs.existsSync(path.join(workDir, '.git', 'rebase-apply')), false);

    // Bare repo was NOT force-pushed over peer's commit
    const bareSubject = git(bareDir, ['log', '-1', '--pretty=format:%s', 'refs/heads/main']);
    assert.equal(bareSubject, 'conflicting ledger edit');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5d. Git: dirty CAHOOTS.md refuses cleanly without modifying the file', async () => {
  const { root, workDir } = setupGitRepoWithBareRemote();
  try {
    const ledgerPath = path.join(workDir, 'CAHOOTS.md');
    const dirtyContent = `${LEDGER_WITH_ESCALATION}\n<!-- local unsaved edit -->\n`;
    fs.writeFileSync(ledgerPath, dirtyContent, 'utf8');

    const res = await applyRuling({
      dir: workDir,
      rfcId: 'RFC-002',
      optionKey: 'B',
      text: 'Upstash Redis',
      slackUserId: 'U_OPERATOR',
      teamId: 'T_WORKSPACE',
      config: { rulerId: 'U_OPERATOR', teamId: 'T_WORKSPACE', gitMode: 'commit-push' }
    });

    assert.equal(res.ok, false);
    assert.equal(res.dirtyLedger, true);
    assert.match(res.message, /uncommitted local changes/i);
    assert.equal(fs.readFileSync(ledgerPath, 'utf8'), dirtyContent);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('6. Thread tracking persists .cahoots/state/slack.json and posts Cahoots ruling prompt buttons in thread', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahoots-thread-'));
  const baseMd = LEDGER_WITH_ESCALATION.replace(
    /- \*\*Escalation\*\* \[@builder[\s\S]*?- Recommendation: Option B for production reliability\.\n/,
    ''
  );
  const env = {
    CAHOOTS_SLACK_CHANNEL_ID: 'C_CAHOOTS',
    CAHOOTS_SLACK_TOKEN_GEMINI: 'tok-gemini',
    CAHOOTS_SLACK_TOKEN_CAHOOTS: 'tok-cahoots'
  };

  let tsCounter = 100;
  const calls = [];
  const fetchFn = async (_url, init) => {
    tsCounter += 1;
    const body = JSON.parse(init.body);
    const ts = `1700000000.000${tsCounter}`;
    calls.push({ auth: init.headers.Authorization, body, ts });
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      async json() {
        return { ok: true, ts };
      }
    };
  };

  try {
    // Seed baseline without escalation
    await notify(null, baseMd, { projectDir: tmpDir, env, fetchFn });
    assert.equal(calls.length, 0);

    // Add escalation -> posts Gemini message + Cahoots ruling prompt in thread
    const escRes = await notify(baseMd, LEDGER_WITH_ESCALATION, { projectDir: tmpDir, env, fetchFn });
    assert.equal(escRes.posted.length, 1);
    assert.equal(calls.length, 2);

    const escCall = calls[0];
    const promptCall = calls[1];
    assert.equal(escCall.auth, 'Bearer tok-gemini');
    assert.equal(escCall.body.thread_ts, undefined);
    assert.equal(promptCall.auth, 'Bearer tok-cahoots');
    assert.equal(promptCall.body.thread_ts, escCall.ts);
    assert.match(promptCall.body.text, /Rule on RFC-002/);

    const actionsBlock = promptCall.body.blocks.find(b => b.type === 'actions');
    assert.ok(actionsBlock);
    assert.equal(actionsBlock.elements.length, 3); // [A], [B], Custom ruling
    assert.equal(actionsBlock.elements[0].action_id, 'cahoots_rule_option_A');
    assert.equal(actionsBlock.elements[1].action_id, 'cahoots_rule_option_B');
    assert.equal(actionsBlock.elements[2].action_id, 'cahoots_rule_custom');

    const slackState = loadSlackState(getSlackStatePath(tmpDir));
    assert.deepEqual(slackState.threads['RFC-002'], {
      ts: escCall.ts,
      bot: 'gemini',
      channel: 'C_CAHOOTS',
      promptTs: promptCall.ts
    });

    // Subsequent ruling event for RFC-002 threads under escCall.ts
    const ruledMd = recordRulingInMarkdown(LEDGER_WITH_ESCALATION, {
      rfcId: 'RFC-002',
      rulingText: 'Option B: Upstash Redis',
      author: '@human',
      date: '2026-11-21T13:00:00Z',
      via: 'slack'
    });
    const rulingRes = await notify(LEDGER_WITH_ESCALATION, ruledMd, { projectDir: tmpDir, env, fetchFn });
    assert.equal(rulingRes.posted.length, 1);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].auth, 'Bearer tok-cahoots');
    assert.equal(calls[2].body.thread_ts, escCall.ts);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Slack handlers (/cahoots-rule, option button, custom modal, and startSlackApp with mock Bolt)', async () => {
  assert.deepEqual(parseRuleCommandText('RFC-002 B Go with Upstash'), {
    rfcId: 'RFC-002',
    optionKey: 'B',
    text: 'Go with Upstash'
  });
  assert.deepEqual(parseRuleCommandText('RFC-002 Go with custom plan'), {
    rfcId: 'RFC-002',
    optionKey: '',
    text: 'Go with custom plan'
  });

  const { root, workDir } = setupGitRepoWithBareRemote();
  try {
    // Seed slack.json with stored promptTs
    const slackStatePath = getSlackStatePath(workDir);
    fs.mkdirSync(path.dirname(slackStatePath), { recursive: true });
    fs.writeFileSync(
      slackStatePath,
      JSON.stringify({
        version: 1,
        threads: {
          'RFC-002': {
            ts: '1700000000.000100',
            bot: 'gemini',
            channel: 'C_CAHOOTS',
            promptTs: '1700000000.000200'
          }
        }
      }),
      'utf8'
    );

    const updates = [];
    const openedViews = [];
    const ephemeralPosts = [];
    const mockClient = {
      chat: {
        async update(payload) {
          updates.push(payload);
          return { ok: true };
        },
        async postEphemeral(payload) {
          ephemeralPosts.push(payload);
          return { ok: true };
        }
      },
      views: {
        async open(payload) {
          openedViews.push(payload);
          return { ok: true };
        }
      }
    };

    const handlers = createSlackHandlers({
      dirs: [workDir],
      config: { rulerId: 'U_OPERATOR', teamId: 'T_WORKSPACE', gitMode: 'commit-push' },
      client: mockClient
    });

    // Custom button opens modal for authorized user
    let acked = false;
    await handlers.handleCustomAction({
      ack: async () => { acked = true; },
      body: {
        user: { id: 'U_OPERATOR' },
        team: { id: 'T_WORKSPACE' },
        channel: { id: 'C_CAHOOTS' },
        message: { ts: '1700000000.000200' },
        trigger_id: 'TRIG_123'
      },
      action: { value: JSON.stringify({ rfcId: 'RFC-002', dir: workDir }) }
    });
    assert.equal(acked, true);
    assert.equal(openedViews.length, 1);
    assert.equal(openedViews[0].view.callback_id, 'cahoots_rule_custom_modal');

    // Option button click applies ruling, commits+pushes, and updates prompt message with SHA
    const res = await handlers.handleOptionAction({
      ack: async () => {},
      body: {
        user: { id: 'U_OPERATOR' },
        team: { id: 'T_WORKSPACE' },
        channel: { id: 'C_CAHOOTS' },
        message: { ts: '1700000000.000200' }
      },
      action: {
        value: JSON.stringify({
          rfcId: 'RFC-002',
          optionKey: 'B',
          optionLabel: 'Upstash Redis REST API',
          dir: workDir
        })
      }
    });
    assert.equal(res.ok, true);
    assert.equal(res.pushed, true);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].channel, 'C_CAHOOTS');
    assert.equal(updates[0].ts, '1700000000.000200');
    assert.equal(updates[0].text, `Ruled: Option B (CAHOOTS.md @ ${res.sha})`);

    // Slash command on now-already-ruled RFC returns ephemeral refusal
    const responses = [];
    await handlers.handleSlashCommand({
      ack: async () => {},
      command: { text: 'RFC-002 A Try again', user_id: 'U_OPERATOR', team_id: 'T_WORKSPACE' },
      respond: async (msg) => { responses.push(msg); }
    });
    assert.equal(responses.length, 1);
    assert.equal(responses[0].response_type, 'ephemeral');
    assert.match(responses[0].text, /already has a human ruling/i);

    // startSlackApp wires mock Bolt App + Phase 1 watcher in the same process
    let started = false;
    let stopped = false;
    let watchStarted = false;
    let watchClosed = false;
    const registered = { commands: [], actions: [], views: [] };

    class MockBoltApp {
      constructor(opts) {
        this.opts = opts;
        this.client = mockClient;
      }
      command(name, fn) { registered.commands.push({ name, fn }); }
      action(id, fn) { registered.actions.push({ id, fn }); }
      view(id, fn) { registered.views.push({ id, fn }); }
      async start() { started = true; }
      async stop() { stopped = true; }
    }

    const handle = await startSlackApp({
      dirs: [workDir],
      env: {
        CAHOOTS_SLACK_APP_TOKEN: 'test-app-token',
        CAHOOTS_SLACK_TOKEN_CAHOOTS: 'test-bot-token',
        CAHOOTS_SLACK_RULER_ID: 'U_OPERATOR',
        CAHOOTS_SLACK_TEAM_ID: 'T_WORKSPACE',
        CAHOOTS_RULING_GIT: 'off'
      },
      stdout: { write() {} },
      stderr: { write() {} },
      boltModule: { App: MockBoltApp },
      startWatchFn: async () => {
        watchStarted = true;
        return {
          close() { watchClosed = true; }
        };
      }
    });

    assert.equal(started, true);
    assert.equal(watchStarted, true);
    assert.equal(handle.app.opts.socketMode, true);
    assert.equal(registered.commands[0].name, '/cahoots-rule');
    assert.equal(registered.actions.length, 2);
    assert.equal(registered.views[0].id, 'cahoots_rule_custom_modal');

    await handle.close();
    assert.equal(stopped, true);
    assert.equal(watchClosed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
