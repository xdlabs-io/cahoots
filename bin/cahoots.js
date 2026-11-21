#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer, ensureLedgerFile, getLocalAuthorName } from '../src/server.js';
import { parseLedger } from '../src/parser.js';
import { startWatch } from '../src/watch.js';
import { notify } from '../src/notify/index.js';
import { startSlackApp } from '../src/slack/app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadLocalEnv() {
  const candidates = [
    path.join(process.cwd(), '.env'),
    path.join(__dirname, '..', '.env')
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim();
        if (k && !(k in process.env)) {
          process.env[k] = v;
        }
      }
    } catch {}
  }
}

// Read version dynamically from package.json
let version = '0.2.0';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  version = pkg.version || version;
} catch {}

const args = process.argv.slice(2);
const command = args[0] || 'help';

function printHelp() {
  console.log(`
  \x1b[1mcahoots\x1b[0m v${version}
  Agents in cahoots, on the record.

  \x1b[1mUSAGE:\x1b[0m
    cahoots <command> [options]

  \x1b[1mCOMMANDS:\x1b[0m
    ui, companion, gui    Launch the Cahoots Companion web interface
    status                Display high-level telemetry of the CAHOOTS.md ledger
    propose <title>       Scaffold an architectural RFC/deliberation proposal
    init                  Initialize CAHOOTS.md in the current directory
    watch                 Watch one or more CAHOOTS.md ledgers and notify Slack
    slack                 Run Slack Socket Mode ruling listener + ledger watcher
    notify                One-shot diff between git refs and notify Slack
    help                  Show this help message

  \x1b[1mOPTIONS:\x1b[0m
    --port <number>       Local port to bind HTTP server (ui, default: 3210)
    --no-open             Do not automatically open the browser (ui)
    --dir <path>          Project root directory (repeatable for watch/slack)
    --from <git-ref>      Base git ref for notify (e.g. HEAD~1)
    --to <git-ref>        Target git ref for notify (default: working copy)

  \x1b[1mEXAMPLES:\x1b[0m
    $ npx cahoots ui
    $ npx cahoots ui --port 4000
    $ npx cahoots status
    $ npx cahoots propose "Adopt SQS for async webhook ingest"
    $ npx cahoots watch --dir ./repo-a --dir ./repo-b
    $ npx cahoots slack --dir ./repo-a
    $ npx cahoots notify --from HEAD~1 --to HEAD
`);
}

async function main() {
  if (command === '--version' || command === '-v') {
    console.log(version);
    return;
  }

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const projectDir = process.cwd();

  // COMMAND: ui / companion / gui
  if (command === 'ui' || command === 'companion' || command === 'gui') {
    let port = 3210;
    const portIdx = args.indexOf('--port');
    if (portIdx !== -1 && args[portIdx + 1]) {
      port = parseInt(args[portIdx + 1], 10) || 3210;
    }
    const openBrowser = !args.includes('--no-open');

    await startServer({ port, projectDir, openBrowser });
    return;
  }

  // COMMAND: status
  if (command === 'status') {
    const ledgerPath = path.join(projectDir, 'CAHOOTS.md');
    if (!fs.existsSync(ledgerPath)) {
      console.log(`\n  \x1b[33mNo CAHOOTS.md found in ${projectDir}\x1b[0m`);
      console.log(`  Run \x1b[1mcahoots init\x1b[0m or \x1b[1mcahoots ui\x1b[0m to create one.\n`);
      return;
    }

    const raw = fs.readFileSync(ledgerPath, 'utf8');
    const ledger = parseLedger(raw);

    console.log(`\n  \x1b[1mCAHOOTS Deliberation Ledger Telemetry\x1b[0m`);
    console.log(`  Mission:    ${ledger.mission}`);
    console.log(`  Policy:     ${ledger.policy}`);
    console.log(`  Invariants: ${ledger.invariants.length} active constraints`);
    console.log(`  Roster:     ${ledger.roster.map(r => r.handle).join(', ')}`);
    console.log(`  Delibs:     ${ledger.deliberations.length} active RFCs`);

    const escalated = ledger.deliberations.filter(d => d.status && d.status.toLowerCase().includes('escalat'));
    if (escalated.length > 0) {
      console.log(`  \x1b[31mStatus:     ${escalated.length} ESCALATION(S) PENDING HUMAN RULING\x1b[0m`);
    } else {
      console.log(`  \x1b[32mStatus:     Consensus clear (0 active escalations)\x1b[0m`);
    }

    console.log(`  Tasks:      ${ledger.tasks.filter(t => !t.completed).length} pending / ${ledger.tasks.length} total`);
    console.log(`  ADRs:       ${ledger.adrs.length} frozen decision records\n`);
    return;
  }

  // COMMAND: init
  if (command === 'init') {
    const filePath = ensureLedgerFile(projectDir);
    console.log(`\n  \x1b[32m✓ Initialized CAHOOTS ledger at ${filePath}\x1b[0m\n`);
    return;
  }

  // COMMAND: propose
  if (command === 'propose') {
    const title = args.slice(1).join(' ') || 'Untitled Proposal';
    const filePath = ensureLedgerFile(projectDir);
    let raw = fs.readFileSync(filePath, 'utf8');
    const ledger = parseLedger(raw);
    const nextNum = ledger.deliberations.length + 1;
    const rfcId = `RFC-${String(nextNum).padStart(3, '0')}`;
    const author = '@human';

    const proposalBlock = `
### ${rfcId}: ${title}
- **Status**: In Review
- **Created**: ${new Date().toISOString()}
- **Author**: ${author}
- **Summary**: Proposed change authored via Cahoots CLI.
- **Positions**:
  - **STANCE** [${author} | ${new Date().toISOString()}]:
    - Position: agree
    - Rationale: Initial author stance.
`;
    const delibIdx = raw.indexOf('## Active Deliberations');
    if (delibIdx !== -1) {
      const insertAt = delibIdx + '## Active Deliberations'.length;
      raw = raw.slice(0, insertAt) + '\n' + proposalBlock + raw.slice(insertAt);
    } else {
      raw += `\n## Active Deliberations\n${proposalBlock}`;
    }

    fs.writeFileSync(filePath, raw, 'utf8');
    console.log(`\n  \x1b[32m✓ Created ${rfcId}: "${title}" in CAHOOTS.md\x1b[0m\n`);
    return;
  }

  // COMMAND: watch [--dir <path> ...] [--scan <root> ...] [--bridge <file>]
  if (command === 'watch') {
    loadLocalEnv();
    const dirs = [];
    const scanRoots = [];
    let bridgeFile = '';
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--dir' && args[i + 1]) {
        dirs.push(path.resolve(args[i + 1]));
        i += 1;
      } else if (args[i] === '--scan' && args[i + 1]) {
        scanRoots.push(path.resolve(args[i + 1]));
        i += 1;
      } else if (args[i] === '--bridge' && args[i + 1]) {
        bridgeFile = path.resolve(args[i + 1]);
        i += 1;
      }
    }
    const handle = await startWatch({
      dirs: dirs.length > 0 ? dirs : [projectDir],
      scanRoots,
      bridgeFile
    });

    const shutdown = () => {
      handle.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  // COMMAND: slack [--dir <path> ...] [--scan <root> ...] [--bridge <file>]
  if (command === 'slack') {
    loadLocalEnv();
    const dirs = [];
    const scanRoots = [];
    let bridgeFile = '';
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--dir' && args[i + 1]) {
        dirs.push(path.resolve(args[i + 1]));
        i += 1;
      } else if (args[i] === '--scan' && args[i + 1]) {
        scanRoots.push(path.resolve(args[i + 1]));
        i += 1;
      } else if (args[i] === '--bridge' && args[i + 1]) {
        bridgeFile = path.resolve(args[i + 1]);
        i += 1;
      }
    }
    const handle = await startSlackApp({
      dirs: dirs.length > 0 ? dirs : [projectDir],
      scanRoots,
      bridgeFile
    });

    const shutdown = () => {
      Promise.resolve(handle.close())
        .catch(() => {})
        .finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  // COMMAND: notify --from <git-ref> [--to <git-ref>] [--dir <path>]
  if (command === 'notify') {
    let fromRef = '';
    let toRef = '';
    let targetDir = projectDir;

    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--from' && args[i + 1]) {
        fromRef = args[i + 1];
        i += 1;
      } else if (args[i] === '--to' && args[i + 1]) {
        toRef = args[i + 1];
        i += 1;
      } else if (args[i] === '--dir' && args[i + 1]) {
        targetDir = path.resolve(args[i + 1]);
        i += 1;
      }
    }

    if (!fromRef) {
      console.error('\n  Usage: cahoots notify --from <git-ref> [--to <git-ref>] [--dir <path>]\n');
      process.exitCode = 1;
      return;
    }

    let prevRaw = '';
    try {
      prevRaw = execFileSync('git', ['show', `${fromRef}:CAHOOTS.md`], {
        cwd: targetDir,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch {
      prevRaw = '';
    }

    let nextRaw = '';
    if (toRef) {
      try {
        nextRaw = execFileSync('git', ['show', `${toRef}:CAHOOTS.md`], {
          cwd: targetDir,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch {
        nextRaw = '';
      }
    } else {
      const ledgerPath = path.join(targetDir, 'CAHOOTS.md');
      if (fs.existsSync(ledgerPath)) {
        nextRaw = fs.readFileSync(ledgerPath, 'utf8');
      }
    }

    let gitSha = '';
    try {
      gitSha = execFileSync('git', ['rev-parse', '--short', toRef || 'HEAD'], {
        cwd: targetDir,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore']
      }).trim();
    } catch {
      gitSha = '';
    }

    const result = await notify(prevRaw, nextRaw, {
      projectDir: targetDir,
      gitSha,
      seedBaselineIfMissing: false
    });

    if (result.enabled) {
      console.log(`cahoots notify: posted=${result.posted.length} failed=${result.failed.length} skipped=${result.skipped.length}`);
    }
    return;
  }

  console.log(`\n  \x1b[31mUnknown command: ${command}\x1b[0m`);
  printHelp();
}

main().catch(err => {
  console.error('\n  Fatal error:', err.message);
  process.exit(1);
});
