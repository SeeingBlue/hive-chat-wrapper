// The search record's sending side. When a tools-enabled agent's CLI performs
// a provider-side web search, the CLI adapter sees it in the CLI's event stream
// and hands it here as it happens. With searchLog configured, this client
// forwards each record to a collector on the host over a Unix socket, one JSON
// line per search, and reads one "ok" or "refused <code>" back. It cannot read
// anything back: the protocol has no such command. No collector ships with the
// wrapper; docs/REFERENCE.md describes the protocol for anyone who runs one.
//
// It never holds up a conversation call: record() only queues and returns. If
// the collector is down, records wait in memory (at most MAX_QUEUE, oldest
// dropped first) and are retried with a growing delay, keeping the time each
// search happened. Every failure is visible: a warn line in the wrapper log
// (first failure, then at most every five minutes while it lasts, then the
// recovery), and counters in <stateDir>/searchlog.json, which a host-side
// monitor may read. Records still queued
// when the wrapper stops are lost, and are counted in its last log line.
//
// Each search also goes to the wrapper log (the CLI adapter writes it), so the
// journal keeps a copy whatever happens to this channel.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { LogFn } from './util.ts';
import { redactSecrets, writePrivate } from './util.ts';

export const SEARCH_LOG_STATUS_FILE = 'searchlog.json';
export const MAX_QUEUE = 1_000;
export const MAX_LINES_PER_CONNECTION = 100; // the collector's own limit
export const CONNECT_TIMEOUT_MS = 3_000;
export const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 60_000, 120_000];
export const FAILURE_NOTE_MS = 5 * 60_000;
export const MAX_QUERY_CHARS = 2_000;

export interface SearchSeen {
  tool: string; // the CLI's tool name
  query: string | null;
  resultCount: number | null;
  // ok: results came back; error: the search failed; blocked: the CLI refused
  // to run it; no_result_seen: the call ended before any result showed.
  outcome: 'ok' | 'error' | 'blocked' | 'no_result_seen';
  at: number; // when the wrapper saw the search start (ms)
}

export interface SearchLogStatus {
  v: 1;
  configured: boolean;
  updated_at: string;
  sent: number; // stored by the collector
  refused: number; // turned away by the collector (rate, shape)
  failed_attempts: number; // connections that could not deliver
  dropped: number; // lost: queue overflow, or still queued when the wrapper stopped
  pending: number;
  last_ok_at: string | null;
  last_failure_at: string | null;
  last_failure: string | null;
}

export interface SearchLogOptions {
  socketPath: string | null; // null: not configured; searches go to the wrapper log only
  stateDir: string | null; // where searchlog.json goes; null: nowhere (tests)
  profile: string;
  agentId: () => string | null;
  log: LogFn;
  now?: () => number;
  retryDelaysMs?: number[];
  connectTimeoutMs?: number;
}

// The agent's id from <stateDir>/identity.json, once registration has written
// it (read lazily: the adapter exists before the agent registers).
export function identityAgentId(stateDir: string): () => string | null {
  let id: string | null = null;
  return () => {
    if (id !== null) return id;
    try {
      const v = JSON.parse(fs.readFileSync(path.join(stateDir, 'identity.json'), 'utf8'));
      if (typeof v?.agentId === 'string' && /^a\d{1,12}$/.test(v.agentId)) id = v.agentId;
    } catch {
      // not registered yet
    }
    return id;
  };
}

function cutChars(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(0, max).join('');
}

export class SearchLogClient {
  private readonly opts: SearchLogOptions;
  private readonly now: () => number;
  private readonly queue: string[] = [];
  private readonly status: SearchLogStatus;
  private sending = false;
  private failures = 0; // consecutive
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFailureNote = 0;
  private failingSince: number | null = null;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private idle: Array<() => void> = [];

  constructor(opts: SearchLogOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.status = {
      v: 1,
      configured: opts.socketPath !== null,
      updated_at: new Date(this.now()).toISOString(),
      sent: 0,
      refused: 0,
      failed_attempts: 0,
      dropped: 0,
      pending: 0,
      last_ok_at: null,
      last_failure_at: null,
      last_failure: null,
    };
    this.saveStatus();
  }

  get counters(): Readonly<SearchLogStatus> {
    return { ...this.status, pending: this.queue.length };
  }

  // Queues one search and returns at once. Never throws.
  record(s: SearchSeen, call?: number): void {
    try {
      if (this.closed || this.opts.socketPath === null) return;
      const line = JSON.stringify({
        v: 1,
        t: new Date(s.at).toISOString(),
        agent: this.opts.agentId(),
        profile: this.opts.profile,
        tool: s.tool,
        query: s.query === null ? null : cutChars(redactSecrets(s.query), MAX_QUERY_CHARS),
        result_count: s.resultCount,
        outcome: s.outcome,
        ...(call !== undefined ? { call } : {}),
      });
      this.queue.push(line);
      if (this.queue.length > MAX_QUEUE) {
        this.queue.shift();
        this.status.dropped++;
        this.opts.log('warn', `search log: queue full (${MAX_QUEUE}); the oldest unsent search record was dropped (${this.status.dropped} dropped so far)`);
      }
      this.scheduleStatus();
      if (this.retryTimer === null) void this.pump();
    } catch (e) {
      this.opts.log('warn', `search log: could not queue a record: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Resolves when nothing is being sent and nothing is queued, or the queue is
  // waiting for a retry (tests, shutdown).
  whenIdle(): Promise<void> {
    if (!this.sending && (this.queue.length === 0 || this.retryTimer !== null)) return Promise.resolve();
    return new Promise((ok) => this.idle.push(ok));
  }

  private settle(): void {
    if (this.sending || (this.queue.length > 0 && this.retryTimer === null)) return;
    const waiting = this.idle;
    this.idle = [];
    for (const w of waiting) w();
  }

  private async pump(): Promise<void> {
    if (this.sending || this.closed || this.opts.socketPath === null) return;
    this.sending = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        const batch = this.queue.slice(0, MAX_LINES_PER_CONNECTION);
        const replies = await this.deliver(this.opts.socketPath, batch);
        if (replies === null) {
          this.noteFailure(this.lastError);
          return;
        }
        // The collector answers in order. A missing answer means the line may
        // not have been stored: it stays queued and is tried again.
        let done = 0;
        let storeFailed = false;
        for (const reply of replies) {
          if (reply === 'ok') this.status.sent++;
          else if (reply === 'refused store_failed') {
            storeFailed = true;
            break;
          } else {
            this.status.refused++;
            this.opts.log('warn', `search log: the collector refused a record (${reply.replace(/^refused /, '').slice(0, 40)})`);
          }
          done++;
        }
        this.queue.splice(0, done);
        this.status.pending = this.queue.length;
        if (done > 0) this.noteSuccess();
        if (storeFailed || done < batch.length) {
          this.noteFailure(storeFailed ? 'the collector could not store the record' : 'the connection closed before every record was answered');
          return;
        }
      }
    } finally {
      this.sending = false;
      this.scheduleStatus();
      this.settle();
    }
  }

  private lastError = '';

  // One connection: write the lines, read one reply per line. Null when the
  // connection failed before any reply.
  private deliver(socketPath: string, lines: string[]): Promise<string[] | null> {
    return new Promise((resolve) => {
      const replies: string[] = [];
      let buf = '';
      let finished = false;
      const sock = net.createConnection({ path: socketPath });
      const end = (ok: boolean, why?: string): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        sock.destroy();
        if (!ok && replies.length === 0) {
          this.lastError = why ?? 'connection failed';
          resolve(null);
        } else resolve(replies);
      };
      const timer = setTimeout(() => end(false, 'no answer in time'), this.opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
      sock.setEncoding('utf8');
      sock.on('connect', () => sock.write(lines.map((l) => l + '\n').join('')));
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          replies.push(buf.slice(0, nl).trim());
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
        }
        if (replies.length >= lines.length) end(true);
      });
      sock.on('error', (e: NodeJS.ErrnoException) => end(false, e.code ?? e.message));
      sock.on('close', () => end(replies.length > 0, 'closed'));
    });
  }

  private noteSuccess(): void {
    const t = this.now();
    if (this.failingSince !== null) {
      this.opts.log('warn', `search log: the collector is reachable again after ${Math.round((t - this.failingSince) / 1000)} s; queued records are being delivered`);
    }
    this.failingSince = null;
    this.failures = 0;
    this.status.last_ok_at = new Date(t).toISOString();
  }

  private noteFailure(why: string): void {
    const t = this.now();
    this.failures++;
    this.status.failed_attempts++;
    this.status.last_failure_at = new Date(t).toISOString();
    this.status.last_failure = why.slice(0, 120);
    this.status.pending = this.queue.length;
    if (this.failingSince === null || t - this.lastFailureNote >= FAILURE_NOTE_MS) {
      this.opts.log('warn', `search log: cannot deliver to the collector (${why.slice(0, 120)}); ${this.queue.length} search record(s) waiting, ${this.status.failed_attempts} failed attempt(s) so far; conversation continues`);
      this.lastFailureNote = t;
    }
    if (this.failingSince === null) this.failingSince = t;
    const delays = this.opts.retryDelaysMs ?? RETRY_DELAYS_MS;
    const delay = delays[Math.min(this.failures - 1, delays.length - 1)];
    if (this.closed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.pump();
    }, delay);
    this.retryTimer.unref?.();
  }

  private scheduleStatus(): void {
    if (this.statusTimer !== null || this.opts.stateDir === null) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.saveStatus();
    }, 500);
    this.statusTimer.unref?.();
  }

  private saveStatus(): void {
    if (this.opts.stateDir === null) return;
    this.status.pending = this.queue.length;
    this.status.updated_at = new Date(this.now()).toISOString();
    try {
      writePrivate(path.join(this.opts.stateDir, SEARCH_LOG_STATUS_FILE), JSON.stringify(this.status) + '\n');
    } catch (e) {
      this.opts.log('warn', `search log: could not write ${SEARCH_LOG_STATUS_FILE}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Stops sending. What is still queued is counted as dropped and said once.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    if (this.queue.length > 0) {
      this.status.dropped += this.queue.length;
      this.opts.log('warn', `search log: stopping with ${this.queue.length} undelivered search record(s); they are in this log only`);
      this.queue.length = 0;
    }
    this.saveStatus();
    this.settle();
  }
}
