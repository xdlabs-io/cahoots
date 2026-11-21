const VALID_BOTS = new Set(['claude', 'gemini', 'cahoots']);

/**
 * Parse CAHOOTS_SLACK_BOT_MAP into a normalized { '@handle': 'bot' } map.
 * Example: "@architect=claude,@builder=gemini,@auditor=cahoots"
 */
export function parseBotMap(mapStr = '') {
  const result = {};
  if (!mapStr || typeof mapStr !== 'string') return result;

  for (const entry of mapStr.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;

    const handle = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const bot = trimmed.slice(eqIdx + 1).trim().toLowerCase();
    if (handle && VALID_BOTS.has(bot)) {
      result[handle] = bot;
    }
  }

  return result;
}

/**
 * Resolve an author handle to a bot name ('claude' | 'gemini' | 'cahoots').
 * Priority:
 *   1. CAHOOTS_SLACK_BOT_MAP override
 *   2. Ledger roster model name starting with "Claude" -> claude, "Gemini" -> gemini
 *   3. Default -> cahoots
 */
export function resolveBotForAuthor(author = '', roster = [], botMap = {}) {
  const normalizedAuthor = String(author || '').trim().toLowerCase();
  if (!normalizedAuthor) return 'cahoots';

  if (botMap && typeof botMap === 'object') {
    for (const [handle, bot] of Object.entries(botMap)) {
      if (handle.trim().toLowerCase() === normalizedAuthor && VALID_BOTS.has(bot)) {
        return bot;
      }
    }
  }

  if (Array.isArray(roster)) {
    const match = roster.find(
      r => r && typeof r.handle === 'string' && r.handle.trim().toLowerCase() === normalizedAuthor
    );
    if (match && typeof match.model === 'string') {
      const model = match.model.trim();
      if (/^claude\b/i.test(model) || model.toLowerCase().startsWith('claude')) {
        return 'claude';
      }
      if (/^gemini\b/i.test(model) || model.toLowerCase().startsWith('gemini')) {
        return 'gemini';
      }
    }
  }

  return 'cahoots';
}

/**
 * Resolve the bot and token to use for posting an event.
 * Falls back to 'cahoots' if the mapped bot has no token configured.
 * Returns null if neither the mapped bot nor 'cahoots' has a token.
 */
export function resolveBotCredentials(author, { roster = [], botMap = {}, tokens = {} } = {}) {
  const preferredBot = resolveBotForAuthor(author, roster, botMap);
  const preferredToken = (tokens[preferredBot] || '').trim();

  if (preferredToken) {
    return {
      bot: preferredBot,
      token: preferredToken,
      fallback: false
    };
  }

  const cahootsToken = (tokens.cahoots || '').trim();
  if (cahootsToken) {
    return {
      bot: 'cahoots',
      token: cahootsToken,
      fallback: preferredBot !== 'cahoots'
    };
  }

  return null;
}
