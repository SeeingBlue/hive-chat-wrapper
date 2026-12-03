// The per-post record. One JSON line per message this agent posted, appended to
// <stateDir>/post-log.jsonl once the platform has confirmed the post: length,
// phase, tier, what the recheck did, and how long after the message it answers
// the post landed. It never holds message text.
// Nothing here reaches chat or any frame, and a record that cannot be written
// never stops a post. The file is append-only and the wrapper never rotates or
// trims it.
import fs from 'node:fs';
import path from 'node:path';
import type { PostMeta } from './compose.ts';
import { shownReason } from './retry.ts';
import type { ReplyFailure } from './retry.ts';
import { cpLength, errText } from './util.ts';
import type { LogFn } from './util.ts';

export const POST_LOG_FILE = 'post-log.jsonl';

export interface PostRecord {
  v: 1;
  at: string; // when the platform confirmed the post (the wrapper's clock)
  agent: string;
  message_id: string;
  room_id: string;
  room_name: string | null;
  kind: string; // 'reply' for a model's send; 'step_down_notice' and 'reply_failure_notice' for the fixed notices
  phase: string | null; // the call the send came from: chunk, draft, news, social, archive, transcript
  tier: string | null; // listen, mid, frontier
  escalated: boolean;
  reason: string | null; // a room chunk's reason: trigger, rhythm, size, catchup, expand
  chars: number; // the posted text, in code points
  draft_chars: number | null; // the draft as first written, before the recheck
  recheck: string | null; // not_run, send or modify
  answered_id: string | null; // the message the post answers: its reply_to, else the newest item of the turn
  latency_ms: number | null; // from that message reaching this wrapper to the post being confirmed
  reply_to: string | null;
  yield_note: boolean; // the frame carried the pair-streak yield note
  // The acting model the post was sent with (null: none).
  model: string | null;
  model_tier: string | null;
  // On a reply_failure_notice only, the turn it reports.
  failure?: { phase: string; room_id: string | null; attempts: number; reasons: string[]; message_ids: string[] };
}

export function postRecord(p: { now: number; agent: string; messageId: string; roomId: string; roomName: string | null; kind: string; text: string; replyTo: string | null; meta?: PostMeta; failure?: ReplyFailure; stamp?: { model: string; modelTier: string } | null }): PostRecord {
  const m = p.meta;
  return {
    v: 1,
    at: new Date(p.now).toISOString(),
    agent: p.agent,
    message_id: p.messageId,
    room_id: p.roomId,
    room_name: p.roomName,
    kind: p.kind,
    phase: m?.phase ?? null,
    tier: m?.tier ?? null,
    escalated: m?.escalated === true,
    reason: m?.reason ?? null,
    chars: cpLength(p.text),
    draft_chars: m?.draftChars ?? null,
    recheck: m?.recheck ?? null,
    answered_id: m?.answeredId ?? null,
    latency_ms: m && m.answeredArrivedAt !== null ? Math.max(0, p.now - m.answeredArrivedAt) : null,
    reply_to: p.replyTo,
    yield_note: m?.yieldNote === true,
    model: p.stamp?.model ?? null,
    model_tier: p.stamp?.modelTier ?? null,
    ...(p.failure ? { failure: { phase: p.failure.phase, room_id: p.failure.roomId, attempts: p.failure.attempts, reasons: p.failure.reasons.map((r) => shownReason(r)), message_ids: [...p.failure.messageIds] } } : {}),
  };
}

export function appendPostRecord(stateDir: string, rec: PostRecord, log: LogFn): void {
  try {
    fs.appendFileSync(path.join(stateDir, POST_LOG_FILE), JSON.stringify(rec) + '\n', { mode: 0o600 });
  } catch (e) {
    log('warn', `post log: record for ${rec.message_id} not written: ${errText(e)}`);
  }
}
