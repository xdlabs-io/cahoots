import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLedger } from '../src/parser.js';
import { diffLedger } from '../src/events.js';

const BASE_MD = `# CAHOOTS Deliberation Ledger
> Mission: Test ledger diffing.
> Policy: autonomous

## Invariants
- All tests pass.

## Roster
- @architect (Claude 3.7 Sonnet)
- @builder (Gemini 2.5 Pro)
- @auditor (Codex)
- @human (Developer)

## Active Deliberations

### RFC-001: Queue Architecture
- **Status**: In Review
- **Created**: 2026-11-20T10:00:00Z
- **Author**: @architect
- **Summary**: Choose an async queue for webhook processing.
- **Positions**:
  - **STANCE** [@builder | 2026-11-20T10:05:00Z]:
    - Position: agree
    - Rationale: Fits serverless constraints.

## Task Board
- [ ] **TASK-001** [@builder | Priority: High | Status: Pending]
  - Task: Wire up queue producer.
  - Acceptance Criteria: Tests green.

## Decision Log (ADRs)
- **ADR-001** (2026-11-19): Initial baseline decision.
`;

test('diffLedger emits proposal event for a new deliberation', () => {
  const prev = parseLedger(BASE_MD);
  const nextMd = BASE_MD.replace(
    '## Task Board',
    `### RFC-002: Cache Layer
- **Status**: In Review
- **Created**: 2026-11-21T12:00:00Z
- **Author**: @architect
- **Summary**: Add Redis cache for read-heavy routes.

## Task Board`
  );
  const events = diffLedger(prev, parseLedger(nextMd));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'proposal');
  assert.equal(events[0].rfcId, 'RFC-002');
  assert.equal(events[0].author, '@architect');
  assert.equal(events[0].key, 'proposal:RFC-002:@architect:2026-11-21T12:00:00Z');
});

test('diffLedger emits stance event for new agree/alternate position', () => {
  const prev = parseLedger(BASE_MD);
  const nextMd = BASE_MD.replace(
    '    - Rationale: Fits serverless constraints.',
    `    - Rationale: Fits serverless constraints.
  - **STANCE** [@auditor | 2026-11-20T10:10:00Z]:
    - Position: alternate
    - Rationale: Consider Postgres LISTEN/NOTIFY first.`
  );
  const events = diffLedger(prev, parseLedger(nextMd));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'stance');
  assert.equal(events[0].position, 'alternate');
  assert.equal(events[0].author, '@auditor');
  assert.equal(events[0].key, 'stance:RFC-001:@auditor:2026-11-20T10:10:00Z');
});

test('diffLedger emits dissent event for new position with position === dissent', () => {
  const prev = parseLedger(BASE_MD);
  const nextMd = BASE_MD.replace(
    '    - Rationale: Fits serverless constraints.',
    `    - Rationale: Fits serverless constraints.
  - **STANCE** [@auditor | 2026-11-20T10:15:00Z]:
    - Position: dissent
    - Rationale: Local disk queue fails on ephemeral containers.`
  );
  const events = diffLedger(prev, parseLedger(nextMd));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'dissent');
  assert.equal(events[0].author, '@auditor');
  assert.equal(events[0].rationale, 'Local disk queue fails on ephemeral containers.');
  assert.equal(events[0].key, 'dissent:RFC-001:@auditor:2026-11-20T10:15:00Z');
});

test('diffLedger emits escalation event when escalation goes null -> set', () => {
  const prev = parseLedger(BASE_MD);
  const nextMd = BASE_MD.replace(
    '## Task Board',
    `- **Escalation** [@builder | 2026-11-20T11:00:00Z]:
  - Reason: Deadlock between SQLite and Redis.
  - Options:
    - [A] SQLite local queue
    - [B] Upstash Redis REST API
  - Recommendation: Option B for serverless reliability.

## Task Board`
  );
  const events = diffLedger(prev, parseLedger(nextMd));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'escalation');
  assert.equal(events[0].rfcId, 'RFC-001');
  assert.equal(events[0].author, '@builder');
  assert.equal(events[0].options.length, 2);
  assert.equal(events[0].recommendation, 'Option B for serverless reliability.');
  assert.equal(events[0].key, 'escalation:RFC-001:@builder:2026-11-20T11:00:00Z');
});

test('diffLedger emits ruling event when humanRuling goes null -> set', () => {
  const prev = parseLedger(BASE_MD);
  const nextMd = BASE_MD.replace(
    '## Task Board',
    `- **HUMAN RULING** [@human | 2026-11-20T12:00:00Z]:
  - Decision: Approved Option B (Upstash Redis).

## Task Board`
  );
  const events = diffLedger(prev, parseLedger(nextMd));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'ruling');
  assert.equal(events[0].rfcId, 'RFC-001');
  assert.equal(events[0].author, '@human');
  assert.equal(events[0].decision, 'Approved Option B (Upstash Redis).');
  assert.equal(events[0].key, 'ruling:RFC-001:@human:2026-11-20T12:00:00Z');
});

test('diffLedger emits task_completed for false -> true and for new already-completed task', () => {
  const prev = parseLedger(BASE_MD);
  const nextMd = BASE_MD
    .replace('- [ ] **TASK-001**', '- [x] **TASK-001**')
    .replace(
      '## Decision Log (ADRs)',
      `- [x] **TASK-002** [@architect | Priority: Normal | Status: Completed]
  - Task: Write architecture doc.

## Decision Log (ADRs)`
    );
  const events = diffLedger(prev, parseLedger(nextMd));
  assert.equal(events.length, 2);
  assert.deepEqual(
    events.map(e => ({ type: e.type, key: e.key, assignee: e.assignee })),
    [
      { type: 'task_completed', key: 'task:TASK-001', assignee: '@builder' },
      { type: 'task_completed', key: 'task:TASK-002', assignee: '@architect' }
    ]
  );
});

test('diffLedger emits adr event for new ADR id', () => {
  const prev = parseLedger(BASE_MD);
  const nextMd = `${BASE_MD}- **ADR-002** (2026-11-21): Upstash Redis selected.\n`;
  const events = diffLedger(prev, parseLedger(nextMd));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'adr');
  assert.equal(events[0].adrId, 'ADR-002');
  assert.equal(events[0].key, 'adr:ADR-002');
});

test('diffLedger yields zero events for unchanged ledger', () => {
  const ledger = parseLedger(BASE_MD);
  const events = diffLedger(ledger, parseLedger(BASE_MD));
  assert.deepEqual(events, []);
});

test('diffLedger yields zero events when deliberations, stances, tasks, and ADRs are reordered', () => {
  const mdA = `# CAHOOTS Deliberation Ledger
## Roster
- @architect (Claude 3.7 Sonnet)
- @builder (Gemini 2.5 Pro)

## Active Deliberations

### RFC-001: First
- **Status**: In Review
- **Created**: 2026-11-20T10:00:00Z
- **Author**: @architect
- **Summary**: First RFC.
- **Positions**:
  - **STANCE** [@architect | 2026-11-20T10:01:00Z]:
    - Position: agree
    - Rationale: Looks good.
  - **STANCE** [@builder | 2026-11-20T10:02:00Z]:
    - Position: dissent
    - Rationale: Needs benchmark.

### RFC-002: Second
- **Status**: In Review
- **Created**: 2026-11-20T11:00:00Z
- **Author**: @builder
- **Summary**: Second RFC.

## Task Board
- [x] **TASK-001** [@builder | Status: Completed]
  - Task: First task.
- [ ] **TASK-002** [@architect | Status: Pending]
  - Task: Second task.

## Decision Log (ADRs)
- **ADR-001** (2026-11-19): First ADR.
- **ADR-002** (2026-11-20): Second ADR.
`;

  const mdB = `# CAHOOTS Deliberation Ledger
## Roster
- @builder (Gemini 2.5 Pro)
- @architect (Claude 3.7 Sonnet)

## Active Deliberations

### RFC-002: Second
- **Status**: In Review
- **Created**: 2026-11-20T11:00:00Z
- **Author**: @builder
- **Summary**: Second RFC.

### RFC-001: First
- **Status**: In Review
- **Created**: 2026-11-20T10:00:00Z
- **Author**: @architect
- **Summary**: First RFC.
- **Positions**:
  - **STANCE** [@builder | 2026-11-20T10:02:00Z]:
    - Position: dissent
    - Rationale: Needs benchmark.
  - **STANCE** [@architect | 2026-11-20T10:01:00Z]:
    - Position: agree
    - Rationale: Looks good.

## Task Board
- [ ] **TASK-002** [@architect | Status: Pending]
  - Task: Second task.
- [x] **TASK-001** [@builder | Status: Completed]
  - Task: First task.

## Decision Log (ADRs)
- **ADR-002** (2026-11-20): Second ADR.
- **ADR-001** (2026-11-19): First ADR.
`;

  const events = diffLedger(parseLedger(mdA), parseLedger(mdB));
  assert.deepEqual(events, []);
});
