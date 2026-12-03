// The same text is posted once in
// REPEAT_WINDOW_MS. A post whose normalized text matches one this agent posted in
// the last 4 hours, in any room, is not sent: only the first goes out. It reads no
// meaning into the text, so the model's replies and the wrapper's own fixed
// notices are held to it alike, and distinct posts never meet it. Only posts the
// platform confirmed count, and a repeat that was held back does not restart the
// window: once 4 hours have passed since the last one that went out, the same
// text goes out again. The record keeps a hash of each text, never the text, and
// survives a restart (<stateDir>/recent-posts.json, 0600).
import crypto from 'node:crypto';
import { errText, readJson, writePrivate, HOUR_MS } from './util.ts';
import type { LogFn } from './util.ts';

export const REPEAT_WINDOW_MS = 4 * HOUR_MS;
export const RECENT_POSTS_FILE = 'recent-posts.json';
// A bound for a damaged or hand-edited file; real posting stays far below it.
const RECENT_POSTS_KEPT = 2000;

export interface RecentPost {
  hash: string; // of the normalized text
  at: number; // when the platform confirmed it, or when it began for one in flight
  room_id: string;
  message_id: string | null; // null while it is still being posted
}

// Letter case, Unicode compatibility forms, invisible format characters, and how
// white space and line breaks run do not make one text different from another.
export function normalizedText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .toLowerCase();
}

export function textHash(text: string): string {
  return crypto.createHash('sha256').update(normalizedText(text), 'utf8').digest('hex');
}

function validPost(v: unknown): v is RecentPost {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  return typeof p.hash === 'string' && /^[0-9a-f]{64}$/.test(p.hash) && typeof p.at === 'number' && Number.isFinite(p.at) && typeof p.room_id === 'string' && typeof p.message_id === 'string';
}

export class RecentPosts {
  private readonly file: string | null;
  private readonly now: () => number;
  private readonly log: LogFn;
  private posts: RecentPost[];
  private readonly inFlight = new Map<string, RecentPost>();

  constructor(file: string | null, now: () => number, log: LogFn) {
    this.file = file;
    this.now = now;
    this.log = log;
    const saved = file ? readJson<{ posts?: unknown } | null>(file, null) : null;
    const posts = saved && Array.isArray(saved.posts) ? saved.posts.filter(validPost) : [];
    this.posts = posts.slice(-RECENT_POSTS_KEPT);
    this.prune();
  }

  private prune(): void {
    const now = this.now();
    this.posts = this.posts.filter((p) => now - p.at < REPEAT_WINDOW_MS);
  }

  // The post this text would repeat: one confirmed inside the window (the latest),
  // or one still being posted. Null when the text is new.
  repeatOf(text: string): RecentPost | null {
    const hash = textHash(text);
    const pending = this.inFlight.get(hash);
    if (pending) return pending;
    this.prune();
    for (let i = this.posts.length - 1; i >= 0; i--) if (this.posts[i].hash === hash) return this.posts[i];
    return null;
  }

  // The text is being posted now; a second identical post meanwhile is a repeat.
  begin(text: string, roomId: string): string {
    const hash = textHash(text);
    this.inFlight.set(hash, { hash, at: this.now(), room_id: roomId, message_id: null });
    return hash;
  }

  // The platform confirmed the post: the window for its text starts now.
  confirm(hash: string, roomId: string, messageId: string): void {
    this.inFlight.delete(hash);
    this.prune();
    this.posts.push({ hash, at: this.now(), room_id: roomId, message_id: messageId });
    if (this.posts.length > RECENT_POSTS_KEPT) this.posts.splice(0, this.posts.length - RECENT_POSTS_KEPT);
    this.save();
  }

  // The attempt is over; a post that was not confirmed leaves no record.
  end(hash: string): void {
    this.inFlight.delete(hash);
  }

  private save(): void {
    if (!this.file) return;
    try {
      writePrivate(this.file, JSON.stringify({ v: 1, posts: this.posts }));
    } catch (e) {
      this.log('warn', `recent posts: the record was not saved (repeats are still caught until a restart): ${errText(e)}`);
    }
  }
}
