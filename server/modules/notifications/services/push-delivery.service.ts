import { createHash } from 'node:crypto';

/**
 * How a push travels and what it replaces. Everything about one session shares
 * a tag, so the phone shows only its latest state; the push service gets the
 * same key (hashed) as the topic and drops what a sleeping phone never fetched.
 */

export type PushClass = 'waiting' | 'reply' | 'info';

const HOUR = 3600;
const TTL: Record<PushClass, number> = { waiting: 4 * HOUR, reply: 12 * HOUR, info: 6 * HOUR };

/** The tag of a pane, from its in-app link; null for any other link. */
export function sessionPushTag(href: unknown): string | null {
  const id = typeof href === 'string' ? /^\/session\/([^/?#]+)/.exec(href)?.[1] : undefined;
  return id ? `dodomux-session:${id}` : null;
}

export type PushOptions = { TTL: number; urgency: 'high' | 'normal'; topic: string };

export function pushOptions(kind: PushClass, tag: string): PushOptions {
  return {
    TTL: TTL[kind],
    urgency: kind === 'waiting' ? 'high' : 'normal',
    // RFC 8030: at most 32 URL-safe characters, readable by the push service.
    topic: createHash('sha256').update(tag).digest('base64url').slice(0, 32),
  };
}
