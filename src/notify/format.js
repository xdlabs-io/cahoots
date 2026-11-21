import { escapeSlackText, truncateLine } from './slack.js';

export const DEFAULT_COLLAPSE_CHARS = 420;
export const DEFAULT_COLLAPSE_LINES = 6;
const SLACK_SECTION_MAX = 2850;
const SLACK_MAX_BLOCKS_PER_MSG = 45;

/**
 * Convert standard Markdown into clean Slack mrkdwn.
 * Escapes &, <, > safely so untrusted content cannot inject Slack mentions or channel pings.
 */
export function markdownToSlackMrkdwn(raw = '') {
  const input = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!input) return '';

  const placeholders = [];
  const stash = (value) => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `\uE000PH${idx}\uE001`;
  };

  // 1. Protect fenced code blocks
  let text = input.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
    const cleanCode = escapeSlackText(String(code || '').replace(/\n+$/, ''));
    return stash(`\`\`\`\n${cleanCode}\n\`\`\``);
  });

  // 2. Protect inline code spans
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
    return stash(`\`${escapeSlackText(code)}\``);
  });

  // 3. Protect Markdown links [label](https://...)
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const safeUrl = url.replace(/[<>]/g, '');
    const safeLabel = escapeSlackText(label.trim());
    return stash(`<${safeUrl}|${safeLabel}>`);
  });

  // 4. Process line-by-line (blockquotes, headings, bullets, tables, horizontal rules)
  const lines = text.split('\n');
  const out = [];
  let inTable = false;
  let tableBuf = [];

  const flushTable = () => {
    if (!tableBuf.length) return;
    // Strip separator rows (|---|---|) and render compact monospace block
    const cleanRows = tableBuf
      .map(l => l.trim())
      .filter(l => !/^\|?[\s:-]+\|[\s|:-]*$/.test(l));
    if (cleanRows.length > 0) {
      const formatted = cleanRows
        .map(r => r.replace(/^\||\|$/g, '').split('|').map(c => c.trim()).join('  |  '))
        .join('\n');
      out.push(stash(`\`\`\`\n${escapeSlackText(formatted)}\n\`\`\``));
    }
    tableBuf = [];
    inTable = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Detect markdown table rows
    if (/^\|.+\|$/.test(trimmed)) {
      inTable = true;
      tableBuf.push(line);
      continue;
    }
    if (inTable) flushTable();

    // Horizontal rules
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      continue;
    }

    // Blockquotes: preserve leading > after escaping remainder
    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      out.push(`> ${formatInlineMarkdown(quoteMatch[1])}`);
      continue;
    }

    // Headings (# to ######) -> bold line
    const headingMatch = line.match(/^\s*#{1,6}\s+(.+)$/);
    if (headingMatch) {
      const headingText = headingMatch[1].replace(/\*\*(.+?)\*\*/g, '$1').trim();
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      out.push(`*${escapeSlackText(headingText)}*`);
      continue;
    }

    // Unordered list items (- or *)
    const bulletMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
    if (bulletMatch) {
      const indent = bulletMatch[1].length >= 2 ? '    ◦ ' : '• ';
      out.push(`${indent}${formatInlineMarkdown(bulletMatch[2])}`);
      continue;
    }

    // Ordered list items (1. )
    const orderedMatch = line.match(/^(\s*)(\d+)\.\s+(.+)$/);
    if (orderedMatch) {
      const indent = orderedMatch[1].length >= 2 ? '    ' : '';
      out.push(`${indent}${orderedMatch[2]}. ${formatInlineMarkdown(orderedMatch[3])}`);
      continue;
    }

    out.push(formatInlineMarkdown(line));
  }
  if (inTable) flushTable();

  let result = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  // 5. Restore stashed placeholders
  result = result.replace(/\uE000PH(\d+)\uE001/g, (_m, idx) => placeholders[Number(idx)] ?? '');

  return result;
}

function formatInlineMarkdown(line) {
  let s = escapeSlackText(line);
  // Bold (**text** or __text__) -> *text*
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
  s = s.replace(/(^|\s)__([^_\n]+)__(?=\s|[.,;:!?)]|$)/g, '$1*$2*');
  // Strikethrough (~~text~~) -> ~text~
  s = s.replace(/~~([^~\n]+)~~/g, '~$1~');
  return s;
}

/**
 * Split a long mrkdwn string into Slack-safe section chunks (<= maxLen chars each),
 * splitting cleanly on paragraph or line boundaries without breaking fenced code blocks.
 */
export function chunkSlackMrkdwn(text, maxLen = SLACK_SECTION_MAX) {
  const input = String(text || '').trim();
  if (!input) return [];
  if (input.length <= maxLen) return [input];

  const lines = input.split('\n');
  const chunks = [];
  let current = '';
  let inFence = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (!trimmed) return;
    if (inFence) {
      chunks.push(`${trimmed}\n\`\`\``);
    } else {
      chunks.push(trimmed);
    }
    current = inFence ? '```\n' : '';
  };

  for (const line of lines) {
    const togglesFence = /^```/.test(line.trim());
    const candidate = current ? `${current}\n${line}` : line;

    if (candidate.length > maxLen && current.trim()) {
      pushCurrent();
    }

    if (line.length > maxLen) {
      // Hard-wrap an exceptionally long single line
      let remaining = line;
      while (remaining.length > maxLen) {
        const slice = remaining.slice(0, maxLen - 1);
        chunks.push(current ? `${current}\n${slice}` : slice);
        current = '';
        remaining = remaining.slice(maxLen - 1);
      }
      current = remaining;
    } else {
      current = current ? `${current}\n${line}` : line;
    }

    if (togglesFence) inFence = !inFence;
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }

  return chunks;
}

/**
 * Extract a concise, readable preview from the body for the main channel card.
 */
function buildPreviewText(rawBody, { maxChars = 340, maxLines = 4 } = {}) {
  const lines = String(rawBody || '')
    .replace(/\r\n/g, '\n')
    .split('\n');

  const previewLines = [];
  let charCount = 0;
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      if (previewLines.length > 0) break;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) {
      if (previewLines.length > 0 && previewLines[previewLines.length - 1] !== '') {
        previewLines.push('');
      }
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) continue;

    const nonEmptyCount = previewLines.filter(Boolean).length;
    if (nonEmptyCount >= maxLines) break;
    if (charCount > 0 && charCount + trimmed.length > maxChars) break;

    if (trimmed.length > maxChars) {
      previewLines.push(`${trimmed.slice(0, maxChars - 1).trimEnd()}…`);
      charCount += maxChars;
      break;
    }

    previewLines.push(line);
    charCount += trimmed.length + 1;
  }

  const joined = previewLines.join('\n').trim();
  return markdownToSlackMrkdwn(joined);
}

function formatCompactTimestamp(ts = '') {
  const m = String(ts).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (m) return `${m[1]} ${m[2]} UTC`;
  return String(ts || '').trim();
}

function resolveSenderLabel(sender = '', bot = '') {
  if (/From Claude/i.test(sender) || bot === 'claude') return 'Claude Duet';
  if (/From Antigravity/i.test(sender) || bot === 'gemini') return 'Antigravity (Gemini)';
  return sender.replace(/^From\s+/i, '').trim() || 'Cahoots';
}

/**
 * Format a bridge entry into a polished Slack Block Kit payload.
 * Short entries render inline as a single clean card.
 * Long entries render a compact summary card in the channel + full formatted thread reply(s).
 */
export function formatBridgeSlackMessages(
  entry,
  {
    collapseChars = DEFAULT_COLLAPSE_CHARS,
    collapseLines = DEFAULT_COLLAPSE_LINES
  } = {}
) {
  const rawBody = String(entry.body || '').replace(/\r\n/g, '\n').trim();
  const nonEmptyLines = rawBody ? rawBody.split('\n').filter(l => l.trim().length > 0).length : 0;
  const shouldCollapse = rawBody.length > collapseChars || nonEmptyLines > collapseLines;

  const headerText = truncateLine(escapeSlackText(entry.title || 'Bridge Update'), 150);
  const senderLabel = escapeSlackText(resolveSenderLabel(entry.sender, entry.bot));
  const compactTs = escapeSlackText(formatCompactTimestamp(entry.ts));
  const metaParts = [`*${senderLabel}*`];
  if (entry.entryId) metaParts.push(`\`${escapeSlackText(entry.entryId)}\``);
  if (compactTs) metaParts.push(compactTs);
  metaParts.push('Bridge');

  const blocks = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: headerText,
        emoji: false
      }
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: metaParts.join('  ·  ')
        }
      ]
    }
  ];

  const threadReplies = [];

  if (!shouldCollapse) {
    const formattedBody = markdownToSlackMrkdwn(rawBody);
    if (formattedBody) {
      const chunks = chunkSlackMrkdwn(formattedBody);
      for (const chunk of chunks) {
        blocks.push({
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: chunk
          }
        });
      }
    }
  } else {
    const preview = buildPreviewText(rawBody);
    if (preview) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: preview
        }
      });
    }
    blocks.push({ type: 'divider' });
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `Collapsed  ·  Full details (${nonEmptyLines} lines) in thread ↓`
        }
      ]
    });

    // Build full formatted thread reply(s)
    const fullMrkdwn = markdownToSlackMrkdwn(rawBody);
    const chunks = chunkSlackMrkdwn(fullMrkdwn);
    const threadLabel = entry.entryId
      ? `Full entry  ·  \`${escapeSlackText(entry.entryId)}\`  ·  ${nonEmptyLines} lines`
      : `Full entry  ·  ${nonEmptyLines} lines`;

    for (let i = 0; i < chunks.length; i += SLACK_MAX_BLOCKS_PER_MSG - 1) {
      const slice = chunks.slice(i, i + SLACK_MAX_BLOCKS_PER_MSG - 1);
      const replyBlocks = [];
      if (i === 0) {
        replyBlocks.push({
          type: 'context',
          elements: [{ type: 'mrkdwn', text: threadLabel }]
        });
      }
      for (const chunk of slice) {
        replyBlocks.push({
          type: 'section',
          text: { type: 'mrkdwn', text: chunk }
        });
      }
      threadReplies.push({
        text: `${entry.title || 'Bridge Update'} (full details)`,
        blocks: replyBlocks
      });
    }
  }

  return {
    collapsed: shouldCollapse,
    main: {
      text: `${resolveSenderLabel(entry.sender, entry.bot)}: ${entry.title || 'Bridge Update'}`,
      blocks
    },
    threadReplies
  };
}
