export const DEFAULT_ENABLED_EVENTS = [
  'escalation',
  'dissent',
  'ruling',
  'task_completed',
  'proposal'
];

export const ALL_EVENT_TYPES = [
  'escalation',
  'dissent',
  'ruling',
  'task_completed',
  'proposal',
  'stance',
  'adr'
];

function positionSignature(pos) {
  const author = (pos.author || '').trim().toLowerCase();
  const date = (pos.date || '').trim();
  const position = (pos.position || 'agree').trim().toLowerCase();
  return `${author}|${date}|${position}`;
}

/**
 * Pure diff between two parsed ledger objects (output of parseLedger).
 * Returns an array of structured events with stable dedupe keys.
 * Unchanged ledgers or reordered entries yield zero events.
 */
export function diffLedger(prev, next) {
  if (!next) return [];

  const prevDelibs = new Map((prev?.deliberations || []).map(d => [d.id, d]));
  const prevTasks = new Map((prev?.tasks || []).map(t => [t.id, t]));
  const prevAdrs = new Set((prev?.adrs || []).map(a => a.id));

  const events = [];

  for (const delib of next.deliberations || []) {
    const prevDelib = prevDelibs.get(delib.id);

    // 1. proposal: new deliberation id
    if (!prevDelib) {
      events.push({
        type: 'proposal',
        key: `proposal:${delib.id}:${delib.author || ''}:${delib.created || ''}`,
        rfcId: delib.id,
        title: delib.title || delib.id,
        author: delib.author || '@human',
        date: delib.created || '',
        status: delib.status || '',
        summary: delib.summary || ''
      });
    }

    // 2. dissent & stance: new positions (order-independent)
    const prevPosSigs = new Set((prevDelib?.positions || []).map(positionSignature));
    for (const pos of delib.positions || []) {
      const sig = positionSignature(pos);
      if (prevPosSigs.has(sig)) continue;

      const normalizedPos = (pos.position || 'agree').trim().toLowerCase();
      if (normalizedPos === 'dissent') {
        events.push({
          type: 'dissent',
          key: `dissent:${delib.id}:${pos.author || ''}:${pos.date || ''}`,
          rfcId: delib.id,
          title: delib.title || delib.id,
          author: pos.author || '@human',
          date: pos.date || '',
          position: 'dissent',
          rationale: pos.rationale || '',
          summary: pos.rationale || delib.summary || ''
        });
      } else {
        events.push({
          type: 'stance',
          key: `stance:${delib.id}:${pos.author || ''}:${pos.date || ''}`,
          rfcId: delib.id,
          title: delib.title || delib.id,
          author: pos.author || '@human',
          date: pos.date || '',
          position: normalizedPos,
          rationale: pos.rationale || '',
          summary: pos.rationale || delib.summary || ''
        });
      }
    }

    // 3. escalation: null -> set
    if (delib.escalation && (!prevDelib || !prevDelib.escalation)) {
      const esc = delib.escalation;
      events.push({
        type: 'escalation',
        key: `escalation:${delib.id}:${esc.author || ''}:${esc.date || ''}`,
        rfcId: delib.id,
        title: delib.title || delib.id,
        author: esc.author || '@human',
        date: esc.date || '',
        reason: esc.reason || '',
        options: Array.isArray(esc.options) ? esc.options.map(o => ({ key: o.key, label: o.label })) : [],
        recommendation: esc.recommendation || '',
        summary: esc.reason || delib.summary || ''
      });
    }

    // 4. ruling: null -> set
    if (delib.humanRuling && (!prevDelib || !prevDelib.humanRuling)) {
      const ruling = delib.humanRuling;
      events.push({
        type: 'ruling',
        key: `ruling:${delib.id}:${ruling.author || ''}:${ruling.date || ''}`,
        rfcId: delib.id,
        title: delib.title || delib.id,
        author: ruling.author || '@human',
        date: ruling.date || '',
        decision: ruling.decision || '',
        summary: ruling.decision || delib.summary || ''
      });
    }
  }

  // 5. task_completed: false -> true, or new task already completed
  for (const task of next.tasks || []) {
    if (!task.completed) continue;
    const prevTask = prevTasks.get(task.id);
    if (!prevTask || !prevTask.completed) {
      events.push({
        type: 'task_completed',
        key: `task:${task.id}`,
        taskId: task.id,
        author: task.assignee || '@human',
        assignee: task.assignee || '@human',
        priority: task.priority || 'Normal',
        task: task.task || '',
        criteria: task.criteria || '',
        date: '',
        summary: task.task || task.id
      });
    }
  }

  // 6. adr: new ADR id
  for (const adr of next.adrs || []) {
    if (prevAdrs.has(adr.id)) continue;
    events.push({
      type: 'adr',
      key: `adr:${adr.id}`,
      adrId: adr.id,
      author: '@human',
      date: adr.date || '',
      summary: adr.summary || ''
    });
  }

  return events;
}

/**
 * Collect all event keys currently present in a parsed ledger (for baseline seeding).
 */
export function collectAllEventKeys(ledger) {
  return diffLedger(null, ledger).map(e => e.key);
}
