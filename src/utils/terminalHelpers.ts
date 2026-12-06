import type { CtrlLetterKey } from '../types/dodo';

const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const URL_FIND_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;

export type SafeTextSegment = {
  text: string;
  href?: string;
};

function sanitizeMatchedUrl(rawMatch: string): { cleanUrl: string; href: string; trailing: string } | null {
  const trailingMatch = /[.,;:!?]+$/.exec(rawMatch);
  const trailing = trailingMatch ? trailingMatch[0] : '';
  const cleanUrl = trailing ? rawMatch.slice(0, -trailing.length) : rawMatch;
  if (!cleanUrl) return null;
  try {
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return { cleanUrl, href: parsed.toString(), trailing };
  } catch {
    return null;
  }
}

/**
 * Extracts up to 12 deduplicated, newest-first HTTP(S) URLs from raw or
 * ANSI-decorated terminal text, rejecting any non-HTTP(S) schemes.
 */
export function extractSafeTerminalUrls(rawText: string): string[] {
  if (!rawText) return [];
  const plain = rawText.replace(ANSI_STRIP_RE, '');
  const matches = plain.match(URL_FIND_RE) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of matches) {
    const valid = sanitizeMatchedUrl(raw);
    if (!valid) continue;
    if (!seen.has(valid.href)) {
      seen.add(valid.href);
      urls.push(valid.href);
    }
  }
  return urls.slice(-12).reverse();
}

/**
 * Splits a plain terminal text span into literal text and validated HTTP(S)
 * link tokens while preserving exact character sequence (including trailing punctuation).
 */
export function splitTextWithSafeUrls(text: string): SafeTextSegment[] {
  if (!text || !text.includes('http')) return [{ text }];
  const parts: SafeTextSegment[] = [];
  let cursor = 0;
  URL_FIND_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_FIND_RE.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    if (start > cursor) {
      parts.push({ text: text.slice(cursor, start) });
    }
    const valid = sanitizeMatchedUrl(raw);
    if (valid) {
      parts.push({ text: valid.cleanUrl, href: valid.href });
      if (valid.trailing) {
        parts.push({ text: valid.trailing });
      }
    } else {
      parts.push({ text: raw });
    }
    cursor = start + raw.length;
  }
  if (cursor < text.length) {
    parts.push({ text: text.slice(cursor) });
  }
  return parts.length > 0 ? parts : [{ text }];
}

/**
 * Maps an ASCII letter `a`..`z` / `A`..`Z` to both its PTY control byte
 * (`\x01`..`\x1a`) and its allowlisted `CtrlA`..`CtrlZ` tmux raw key token.
 */
export function ctrlComboForLetter(letter: string): { ptyData: string; rawKey: CtrlLetterKey } | null {
  if (!/^[a-zA-Z]$/.test(letter)) return null;
  const upper = letter.toUpperCase();
  const code = upper.charCodeAt(0) - 64;
  return {
    ptyData: String.fromCharCode(code),
    rawKey: `Ctrl${upper}` as CtrlLetterKey,
  };
}
