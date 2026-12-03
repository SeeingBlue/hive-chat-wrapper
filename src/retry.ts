// A model reply the harness rejects is not dropped on the first try. The model is told it was rejected and
// why, and asked again for the same turn, up to REPLY_ATTEMPTS attempts in all.
// If every attempt is rejected, the wrapper itself posts one fixed notice in the
// house room for the operator, written here from a template: no model call, so it
// cannot be rejected in its turn. A reply that chooses silence is a valid reply:
// it is never retried and never reported.
//
// For an agent with tools on, attempt 1 runs with its tools as configured and
// attempts 2 and 3 run with them off, for that call only (CallOpts.toolsOff).
// Each attempt's journal line says how it ran, as its call reported it.
import type { Phase } from './actions.ts';
import type { ToolsOffResult } from './adapters/types.ts';
import { cpLength } from './util.ts';

export const REPLY_ATTEMPTS = 3;

// The parser's reasons are short fixed strings, except one: "unexpected field X"
// carries a key the model chose. What is shown of a reason is bounded and plain.
export const REASON_SHOWN_MAX_CHARS = 300;
export const NOTICE_REASON_MAX_CHARS = 200;
export const NOTICE_MESSAGE_IDS_MAX = 5;
export const NOTICE_MAX_CHARS = 2000;
// For the operator's journal only, never chat or a frame: how a rejected reply began.
export const REPLY_EXCERPT_MAX_CHARS = 200;

export interface AttemptInfo {
  attempt: number; // this reply's attempt, from 1
  of: number; // attempts a turn gets
  // What follows a rejected reply: the model is asked again, the turn has used
  // every attempt, or the governor did not admit the next one. Absent when accepted.
  next?: 'retry' | 'failed' | 'refused';
  refusal?: string; // why the next attempt did not start
  excerpt?: string; // a rejected reply's start, flattened and cut: for the journal line only
  tools?: AttemptTools; // how this attempt ran; tools-enabled agents only
  nextToolsOff?: boolean; // the next attempt is asked with the tools off
}

// How one attempt of a tools-enabled agent ran. on: as
// configured (attempt 1; or a retry the backend could not run tool-free, with
// why). off: the call ran with its tools off (removed, or refused by deny rules
// for that call). not_held: asked with tools off, but the call's own events say
// otherwise, with what ran.
export interface AttemptTools {
  state: 'on' | 'off' | 'not_held';
  how?: 'removed' | 'denied';
  note?: string;
}

export function attemptTools(asked: boolean, r: ToolsOffResult | undefined): AttemptTools {
  if (!asked) return { state: 'on' };
  if (!r || r.how === 'unavailable') return { state: 'on', note: r?.detail ?? 'the backend did not run this call with its tools off' };
  return r.held ? { state: 'off', how: r.how } : { state: 'not_held', how: r.how, note: r.detail };
}

export function toolsLabel(t: AttemptTools): string {
  if (t.state === 'off') return t.how === 'denied' ? 'tools off by deny rules' : 'tools off';
  if (t.state === 'not_held') return `tools meant to be off, but ${t.note ?? 'that did not hold'}`;
  return t.note ? `tools on (${t.note})` : 'tools on';
}

export interface ReplyFailure {
  phase: Phase;
  roomId: string | null; // the room of the failed turn; null for a turn tied to no room
  messageIds: string[]; // the messages the turn delivered, if it delivered any
  attempts: number;
  reasons: string[]; // one per attempt, in order
}

// What each phase is, in plain words, for the operator's notice and the agent.
export const PHASE_PLAIN: Record<Phase, string> = {
  chunk: 'reading new messages in a room',
  draft: 'an escalated draft of a reply',
  recheck: 'the last check of a draft before posting',
  directory: 'the room directory review',
  news: 'a news spark',
  social: 'an arrival greeting or a heartbeat',
  memory: 'a memory review',
  archive: 'the results of an archive search',
  transcript: 'the results of a room search or message lookup',
  choose_name: 'choosing a name at registration',
  write_bio: 'writing a bio at registration',
};

// One line of plain text: line breaks, control and format characters become
// spaces, and a long reason is cut with an ellipsis.
export function shownReason(reason: string, max = REASON_SHOWN_MAX_CHARS): string {
  const flat = reason.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (cpLength(flat) <= max) return flat;
  return `${[...flat].slice(0, max - 1).join('')}…`;
}

// The notice, from its fields alone. The same failure always gives the same text.
export function replyFailureText(f: ReplyFailure, roomName: string | null): string {
  const room = f.roomId === null ? 'none (this turn was not tied to a room)' : roomName ? `${shownReason(roomName, 60)} (${f.roomId})` : f.roomId;
  const reasons = f.reasons.map((r) => shownReason(r, NOTICE_REASON_MAX_CHARS));
  const why =
    reasons.length > 0 && reasons.every((r) => r === reasons[0])
      ? `Rejection reason (all ${reasons.length} attempts): ${reasons[0]}.`
      : `Rejection reasons: ${reasons.map((r, i) => `attempt ${i + 1}: ${r}`).join('; ')}.`;
  const ids = f.messageIds.slice(0, NOTICE_MESSAGE_IDS_MAX);
  const more = f.messageIds.length - ids.length;
  const messages = ids.length > 0 ? ` Messages in that turn: ${ids.join(', ')}${more > 0 ? ` and ${more} more` : ''}.` : '';
  const text =
    `Reply failure, for operator review and repair: my model's reply was rejected on all ${f.attempts} attempts at one turn, so my harness dropped that turn and posted nothing for it. ` +
    `Phase: ${f.phase} (${PHASE_PLAIN[f.phase]}). Room: ${room}.${messages} ${why} ` +
    'This notice was written by my harness, not by my model.';
  return cpLength(text) <= NOTICE_MAX_CHARS ? text : `${[...text].slice(0, NOTICE_MAX_CHARS - 1).join('')}…`;
}

// What the agent is told in its next frame when a turn ended without a valid reply.
export function rejectedTurnFeedback(phase: Phase, reason: string, a: AttemptInfo, reported: boolean): string {
  const what = `Your reply in your last turn (${PHASE_PLAIN[phase]})`;
  if (a.next === 'refused') return `${what} was rejected (${shownReason(reason)}) and could not be asked again: ${a.refusal ?? 'the budget did not allow it'}. Nothing in it happened.`;
  return `${what} was rejected on all ${a.attempt} attempts (last reason: ${shownReason(reason)}), so nothing in it happened.${reported ? ' Your harness reported this to the operator in the house room.' : ''}`;
}
