// Model cycles: chunk consumption, the §3.6 compose cycle (draft → recheck →
// send/modify/discard), escalation, directory review. One compose cycle is
// one action: the instruction state in force when it starts applies to the
// whole cycle; a state received mid-cycle applies at the next action, and a
// backend that keeps context starts a fresh session before that action.
//
// Every model call asks the governor's hard gate and is reserved through the
// governor before it starts. A chunk cycle reserves its listening call plus the
// bounded recheck up front, so a hard-cap cycle admitted under the completion
// promise can always finish.
//
// A reply rejected as a whole is not the end of
// its turn. The model gets the same frame again with the reason, up to
// REPLY_ATTEMPTS attempts per turn (replyTurn). Each retry passes the same gate
// and takes its own reservation, as a first call does. Every attempt rejected:
// the host posts one fixed notice for the operator.
//
// With tools on, attempts 2
// and 3 of a turn run with the model's tools off for that call only (the
// adapter's per-call form); attempt 1 and every later turn run as configured.
//
// A compaction review's compact may be up to its own
// limit (memory.compactMaxChars, default 12000), and each of its calls may run for
// MEMORY_REVIEW_TIMEOUT_MS (600 s) instead of the adapter's standard timeout.
import { AdapterError } from './adapters/types.ts';
import type { CallOpts, CallResult, ModelAdapter, Tier } from './adapters/types.ts';
import { AWAY_AFTER_FAILURES } from './governor.ts';
import type { CallKind, Governor, Reservation } from './governor.ts';
import type { Listener, ChunkPlan, ChunkReason, MsgItem } from './listener.ts';
import type { Registry } from './registry.ts';
import type { RoomEntry } from './protocol.ts';
import { parseActions, TRANSCRIPT_ACTIONS } from './actions.ts';
import type { Action, DecideAction, Phase, SendAction } from './actions.ts';
import { cpLength } from './util.ts';
import { MEMORY_REVIEW_TIMEOUT_MS } from './memory.ts';
import { FrameTooLargeError, SYSTEM_PREAMBLE, reviewFingerprint, systemPreamble, withReplyRejected } from './frame.ts';
import type { ArchiveFound, InstructionValue, MemoryReviewView, NewsForm } from './frame.ts';
import { attemptTools, REPLY_ATTEMPTS, REPLY_EXCERPT_MAX_CHARS, rejectedTurnFeedback, shownReason, toolsLabel } from './retry.ts';
import type { AttemptInfo, ReplyFailure } from './retry.ts';
import type { TranscriptFound } from './transcript.ts';
import type { SocialDue } from './social.ts';
import { errText } from './util.ts';
import type { LogFn } from './util.ts';

export const CHUNK_MAX_BYTES = 160_000;
export const RECHECK_MAX_BYTES = 48_000;
const SYSTEM_BYTES = Buffer.byteLength(SYSTEM_PREAMBLE, 'utf8');

export type CycleOutcome = 'done' | 'empty' | 'no_budget' | 'failed' | 'rejected' | 'unchanged';

export interface FrameOpts {
  roomId?: string;
  plan?: ChunkPlan;
  draft?: SendAction;
  directory?: RoomEntry[];
  news?: string[];
  newsForm?: NewsForm;
  social?: SocialDue;
  memoryReview?: MemoryReviewView;
  archive?: ArchiveFound;
  transcript?: TranscriptFound;
  maxBytes?: number;
}

// What the per-post log records about a post (postlog.ts), gathered along the
// cycle that made it. Nothing of it reaches chat.
// The call that wrote a post's text: the model it
// ran on, as its adapter reported it (null when the adapter could not say), and
// the tier it ran at. Sent with the post, so the platform record says which model
// produced each message.
export interface CallStamp {
  model: string | null;
  tier: Tier;
}

export interface PostMeta {
  phase: Phase; // the call the posted send came from
  tier: Tier;
  escalated: boolean;
  reason: ChunkReason | null; // a room chunk's reason
  answeredId: string | null; // the message the post answers: its reply_to, else the newest item of the turn
  answeredArrivedAt: number | null; // when that message reached this wrapper
  yieldNote: boolean; // the frame carried the pair-streak yield note
  draftChars?: number; // the draft as the model first wrote it
  recheck?: 'not_run' | 'send' | 'modify';
  // The call whose reply was accepted and whose words are posted: the
  // accepted attempt (after retries), the escalated draft's call, or the
  // recheck when it rewrote the text.
  stamp?: CallStamp;
}

export interface CycleHost {
  adapter: ModelAdapter;
  governor: Governor;
  listener: Listener;
  registry: Registry;
  log: LogFn;
  maxOut: { listen: number; mid: number; frontier: number; recheck: number };
  now(): number;
  beginAction(): InstructionValue | null;
  frame(task: Phase, instr: InstructionValue | null, opts: FrameOpts): string;
  postingAllowed(): boolean;
  presentIn(roomId: string): boolean;
  execute(actions: Action[], roomId: string | null): Promise<void>;
  post(roomId: string, send: SendAction, meta?: PostMeta): Promise<boolean>;
  canEscalate(tier: Tier): boolean;
  noteEscalation(tier: Tier): void;
  rejected(reason: string, phase: Phase, attempt?: AttemptInfo): void;
  // Every attempt at one turn was rejected. The host posts the
  // operator's notice, with no model call; true when it was posted.
  replyFailed?(f: ReplyFailure): Promise<boolean>;
  fatal(reason: string, detail: string): void;
  listDirectory(): Promise<RoomEntry[] | null>;
  reviewedFingerprint(): string | null; // what the last review that ran was given
  noteReviewed(fingerprint: string): void;
  noteCallStarting?(prompt: string): void; // this frame is going to the model now
  noteMaxChars?(): number; // the limit on one note, when it is not the default
  feedback?(text: string): void; // goes to the agent with its next call
  tools?: boolean; // adapter.tools "enabled": the tools preamble
}

// Registry entries for the authors a room frame will show.
async function ensureAuthors(h: CycleHost, roomId: string): Promise<void> {
  await h.registry.ensure(h.listener.pendingAuthors(roomId));
}

// The frame for a call, or null when it cannot be brought within maxBytes
// (frame.ts FrameTooLargeError): that call is skipped before anything is
// reserved, and the reason goes to the log at warn level. An over-limit frame
// is never handed to the model.
function frameWithin(h: CycleHost, task: Phase, instr: InstructionValue | null, opts: FrameOpts): string | null {
  try {
    return h.frame(task, instr, opts);
  } catch (e) {
    if (!(e instanceof FrameTooLargeError)) throw e;
    h.log('warn', `${task} call skipped: ${e.message}`);
    return null;
  }
}

function sameInstr(a: InstructionValue | null, b: InstructionValue | null): boolean {
  if (a === null || b === null) return a === b;
  return a.state === b.state && a.text === b.text && a.timetable === b.timetable;
}

export function toInstruction(v: unknown): InstructionValue | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (o.state !== 'F1' && o.state !== 'F2') return null;
  return {
    state: o.state,
    text: typeof o.text === 'string' ? o.text : null,
    timetable: typeof o.timetable === 'string' ? o.timetable : null,
  };
}

export class InstructionTracker {
  current: InstructionValue | null = null;
  private pending: InstructionValue | null = null;
  private hasPending = false;

  // Delivered state (notice frame or session start); applied at the next action.
  set(v: InstructionValue | null): void {
    this.pending = v;
    this.hasPending = true;
  }

  begin(adapter: ModelAdapter): InstructionValue | null {
    if (this.hasPending) {
      const changed = !sameInstr(this.current, this.pending);
      this.current = this.pending;
      this.pending = null;
      this.hasPending = false;
      if (changed && adapter.resetSession) adapter.resetSession();
    }
    return this.current;
  }
}

export function callBytes(prompt: string): number {
  return SYSTEM_BYTES + Buffer.byteLength(prompt, 'utf8');
}

// CLIs that take the prompt as an argument have a lower ceiling than the default.
function chunkMaxBytes(h: CycleHost): number {
  const system = h.tools ? Buffer.byteLength(systemPreamble(true), 'utf8') : SYSTEM_BYTES;
  return h.adapter.maxCallBytes === undefined ? CHUNK_MAX_BYTES : Math.min(CHUNK_MAX_BYTES, h.adapter.maxCallBytes - system);
}

function costOf(h: CycleHost, tier: Tier, inputBytes: number, maxOutputTokens: number): number {
  return h.governor.amountOf(h.adapter.maxCost({ tier, inputBytes, maxOutputTokens }));
}

export function recheckCost(h: CycleHost): number {
  return costOf(h, 'listen', SYSTEM_BYTES + RECHECK_MAX_BYTES, h.maxOut.recheck);
}

// The smallest listening action the wrapper takes: a small chunk plus its recheck.
export function minListenCost(h: CycleHost): number {
  return costOf(h, 'listen', SYSTEM_BYTES + 4096, h.maxOut.listen) + recheckCost(h);
}

function admitted(h: CycleHost, kind: CallKind): boolean {
  return h.governor.admits(kind, minListenCost(h));
}

// toolsOff: this one call runs with the model's tools off (a retry's call).
// timeoutMs: this one call may run this long, if that is longer than the
// adapter's standard timeout; absent: the standard timeout.
export async function callModel(h: CycleHost, res: Reservation, prompt: string, tier: Tier, maxOutputTokens: number, escalated: boolean, toolsOff = false, timeoutMs?: number): Promise<CallResult | null> {
  try {
    h.noteCallStarting?.(prompt);
    const opts: CallOpts = { tier, maxOutputTokens, system: systemPreamble(h.tools === true) };
    if (toolsOff) opts.toolsOff = true;
    if (timeoutMs !== undefined) opts.timeoutMs = timeoutMs;
    const r = await h.adapter.call(prompt, opts);
    h.governor.settle(res, h.governor.amountOf(r.usage), escalated);
    // The call answered, so any run of failed calls ends here.
    const ended = h.governor.noteSuccess();
    if (ended >= AWAY_AFTER_FAILURES) h.log('warn', `model call succeeded after ${ended} failed calls in a row; the backend counts as working again`);
    else if (ended > 0) h.log('info', `model call succeeded after ${ended} failed call(s) in a row; presence was not changed`);
    return r;
  } catch (e) {
    if (e instanceof AdapterError) {
      if (e.usage) h.governor.settle(res, h.governor.amountOf(e.usage), escalated);
      if (e.kind === 'violation') {
        h.fatal('tool_use_violation', `backend broke the tool-free rule: ${e.message}`);
        return null;
      }
      if (e.kind === 'vendor_limit') {
        h.governor.noteVendorLimit(e.retryAfterMs);
        h.log('warn', 'model vendor limit reached; stepping down until it clears');
        return null;
      }
    }
    // One failed call is a blip; AWAY_AFTER_FAILURES in a row
    // count as a failing backend, and the agent steps away until a call succeeds.
    const inARow = h.governor.noteFailure();
    h.log('warn', `model call failed: ${errText(e)}`);
    if (inARow < AWAY_AFTER_FAILURES) h.log('warn', `model call failures in a row: ${inARow}; presence unchanged (it steps away at ${AWAY_AFTER_FAILURES})`);
    else if (inARow === AWAY_AFTER_FAILURES) h.log('warn', `model call failures in a row: ${inARow}; stepping away from rooms until a model call succeeds`);
    return null;
  }
}

function sendIn(actions: Action[]): SendAction | null {
  for (const a of actions) if (a.type === 'send') return a;
  return null;
}

// --- one turn's model reply, in up to REPLY_ATTEMPTS attempts

// One turn: the first attempt's frame and reservation, as the cycle made them,
// and what a retry needs to be admitted and reserved as that first call was.
export interface ReplyTurn {
  phase: Phase;
  roomId: string | null; // the turn's room, for the operator's notice
  messageIds?: string[]; // what the turn delivered, for the operator's notice
  prompt: string; // the first attempt's frame
  res: Reservation; // the cycle's own reservation: the first attempt draws on it
  tier: Tier;
  maxOut: number;
  escalated: boolean;
  maxBytes: number; // the frame's bound, which a retry's frame keeps to
  kind: CallKind | null; // the governor gate a retry passes, as the first call did; null: the recheck, which has none
  retryCost?(prompt: string): number; // default: the call's maximum, as the cycle reserved for its own
  allowSend?(): boolean; // asked at each attempt: posting can pause between them
  check?(actions: Action[]): string | null; // the cycle's whole-reply checks after the parser's
  timeoutMs?: number; // every attempt's call may run this long; absent: the adapter's standard timeout
}

// stamp: the accepted attempt's call, not the first attempt's.
export type TurnResult = { ok: true; actions: Action[]; prompt: string; attempt: number; stamp: CallStamp } | { ok: false; outcome: 'failed' | 'rejected' };

// The next attempt's frame and reservation, or why it may not start. A retry is a
// new model call: the governor's hard gate and a reservation of its own, so the
// money the cycle reserved for its recheck stays where it was.
function retryCall(h: CycleHost, t: ReplyTurn, attempt: number, reason: string): { prompt: string; res: Reservation } | string {
  const prompt = withReplyRejected(t.prompt, { reason, attempt, of: REPLY_ATTEMPTS, toolsOff: retryToolsOff(h) }, t.maxBytes, h.tools === true);
  if (t.maxBytes > 0 && Buffer.byteLength(prompt, 'utf8') > t.maxBytes) return 'its frame does not fit its size bound';
  if (t.kind !== null && !admitted(h, t.kind)) return 'the budget tier or the hourly pacing cap does not admit another call now';
  const amount = t.retryCost ? t.retryCost(prompt) : costOf(h, t.tier, callBytes(prompt), t.maxOut);
  const res = h.governor.reserve(amount, t.escalated ? amount : 0);
  return res ? { prompt, res } : 'the call does not fit the budget left';
}

// Asks the model for one turn's reply. A rejected reply is answered with the same
// frame and the reason, up to REPLY_ATTEMPTS attempts; the first valid reply is
// the turn's reply, whichever attempt it came from. Rejected means rejected as a
// whole before any action ran: by the parser or by the cycle's own checks.
// Silence is a valid reply. A failed call ends the turn as it always has. When
// every attempt was rejected the host posts its notice; when the governor did not
// admit a retry, there is no notice: the model did not fail every attempt.
// Whether a retry's call can run with the tools off. Only
// an agent with tools on has any to turn off, and only an adapter with a
// per-call way can; otherwise the retry runs as configured and says so.
function retryToolsOff(h: CycleHost): boolean {
  return h.tools === true && h.adapter.toolsOff !== null && h.adapter.toolsOff !== undefined;
}

export async function replyTurn(h: CycleHost, t: ReplyTurn): Promise<TurnResult> {
  const reasons: string[] = [];
  let prompt = t.prompt;
  let res = t.res;
  try {
    for (let attempt = 1; ; attempt++) {
      // Attempts 2 and 3 of a tools-enabled agent ask for the tools off;
      // attempt 1 runs as configured.
      const off = h.tools === true && attempt > 1;
      const out = await callModel(h, res, prompt, t.tier, t.maxOut, t.escalated, off, t.timeoutMs);
      if (res !== t.res) h.governor.release(res);
      if (!out) return { ok: false, outcome: 'failed' };
      const tools = h.tools === true ? attemptTools(off, out.toolsOff) : undefined;
      const parsed = parseActions(out.text, t.phase, { allowSend: t.allowSend?.(), noteMaxChars: h.noteMaxChars?.() });
      const reason = parsed.ok ? (t.check?.(parsed.actions) ?? null) : parsed.reason;
      if (parsed.ok && reason === null) {
        if (attempt > 1) h.log('warn', `model reply accepted (${t.phase}) on attempt ${attempt} of ${REPLY_ATTEMPTS}${tools ? `, ${toolsLabel(tools)}` : ''}, after ${attempt - 1} rejected`);
        return { ok: true, actions: parsed.actions, prompt, attempt, stamp: { model: out.model ?? null, tier: t.tier } };
      }
      const why = reason ?? 'unexpected validation error';
      reasons.push(why);
      const info: AttemptInfo = { attempt, of: REPLY_ATTEMPTS, next: 'failed', excerpt: shownReason(out.text, REPLY_EXCERPT_MAX_CHARS), ...(tools ? { tools } : {}) };
      if (attempt < REPLY_ATTEMPTS) {
        const next = retryCall(h, t, attempt + 1, why);
        if (typeof next === 'string') {
          info.next = 'refused';
          info.refusal = next;
        } else {
          info.next = 'retry';
          if (retryToolsOff(h)) info.nextToolsOff = true;
          prompt = next.prompt;
          res = next.res;
        }
      }
      h.rejected(why, t.phase, info);
      if (info.next === 'retry') continue;
      const reported = info.next === 'failed' && h.replyFailed ? await h.replyFailed({ phase: t.phase, roomId: t.roomId, messageIds: t.messageIds ?? [], attempts: attempt, reasons }) : false;
      h.feedback?.(rejectedTurnFeedback(t.phase, why, info, reported));
      return { ok: false, outcome: 'rejected' };
    }
  } finally {
    if (res !== t.res) h.governor.release(res);
  }
}

function delivered(plan: ChunkPlan | null | undefined): string[] {
  return (plan?.deliver ?? []).filter((it): it is MsgItem => it.kind === 'message').map((it) => it.msg.id);
}

function sideActions(actions: Action[]): Action[] {
  return actions.filter((a) => a.type !== 'send' && a.type !== 'escalate' && a.type !== 'silence');
}

// --- post metadata for the per-post log

// The message a post answers, for the arrival-to-post latency: the one it replies
// to if the turn showed it, else the newest item the turn delivered.
function answered(plan: ChunkPlan | null | undefined, send: SendAction): { id: string | null; at: number | null } {
  if (!plan) return { id: null, at: null };
  const isMsg = (it: { kind: string }): it is MsgItem => it.kind === 'message';
  if (send.reply_to) {
    const m = [...plan.deliver, ...plan.earlier].filter(isMsg).find((it) => it.msg.id === send.reply_to);
    if (m) return { id: m.msg.id, at: m.arrivedAt };
  }
  const newest = plan.deliver.filter(isMsg).reduce<MsgItem | null>((best, it) => (!best || it.arrivedAt >= best.arrivedAt ? it : best), null);
  return newest ? { id: newest.msg.id, at: newest.arrivedAt } : { id: null, at: null };
}

function carriesYield(prompt: string): boolean {
  if (!prompt.includes('"pair_streak"')) return false;
  try {
    return JSON.parse(prompt)?.pair_streak !== undefined;
  } catch {
    return false;
  }
}

// Whose words a post is when a later call passes on an earlier call's text (a
// recheck that modifies): the earlier call's if the text is unchanged,
// otherwise the later one's.
function wroteText(posted: string, earlierText: string, earlier: CallStamp | undefined, later: CallStamp): CallStamp {
  return posted === earlierText && earlier ? earlier : later;
}

function postMeta(phase: Phase, tier: Tier, escalated: boolean, plan: ChunkPlan | null | undefined, send: SendAction, prompt: string, stamp: CallStamp): PostMeta {
  const a = answered(plan, send);
  return { phase, tier, escalated, reason: plan && plan.reason !== 'recheck' ? plan.reason : null, answeredId: a.id, answeredArrivedAt: a.at, yieldNote: carriesYield(prompt), stamp };
}

// Consume one chunk of a room's buffer.
export async function runChunkCycle(h: CycleHost, roomId: string, reason: ChunkReason): Promise<CycleOutcome> {
  // Expanded items were already offered once, so they are not new room content.
  if (!admitted(h, reason === 'expand' ? 'expand' : 'room_content')) return 'no_budget';
  const instr = h.beginAction();
  await ensureAuthors(h, roomId);
  const now = h.now();
  const plan = h.listener.plan(roomId, now, reason);
  if (!plan) return 'empty';
  // Nothing readable (only collapsed counts or ignored runs): no model call.
  if (!plan.deliver.some((it) => it.kind === 'message')) {
    h.listener.commit(plan, now);
    return 'empty';
  }
  const prompt = frameWithin(h, 'chunk', instr, { roomId, plan, maxBytes: chunkMaxBytes(h) });
  if (prompt === null) return 'failed'; // the buffer is untouched; the room is deferred and tried again
  const res = h.governor.reserve(costOf(h, 'listen', callBytes(prompt), h.maxOut.listen) + recheckCost(h), 0);
  if (!res) return 'no_budget'; // the call does not start; the buffer is untouched
  h.listener.commit(plan, now);
  try {
    const turn = await replyTurn(h, {
      phase: 'chunk',
      roomId,
      messageIds: delivered(plan),
      prompt,
      res,
      tier: 'listen',
      maxOut: h.maxOut.listen,
      escalated: false,
      maxBytes: chunkMaxBytes(h),
      kind: reason === 'expand' ? 'expand' : 'room_content',
      allowSend: () => h.postingAllowed(),
      check: (actions) => {
        const send = sendIn(actions);
        const esc = actions.find((a) => a.type === 'escalate');
        return (send && send.room_id !== roomId) || (esc && esc.type === 'escalate' && esc.room_id !== roomId) ? 'send/escalate must target the room of this chunk' : null;
      },
    });
    if (!turn.ok) return turn.outcome;
    const send = sendIn(turn.actions);
    const esc = turn.actions.find((a) => a.type === 'escalate');
    await h.execute(sideActions(turn.actions), roomId);
    if (send) {
      await recheckAndSend(h, res, roomId, send, instr, postMeta('chunk', 'listen', false, plan, send, turn.prompt, turn.stamp));
      return 'done';
    }
    if (esc && esc.type === 'escalate') {
      h.governor.release(res);
      return await runEscalatedDraft(h, roomId, esc.tier, plan, instr);
    }
    return 'done';
  } finally {
    h.governor.release(res);
  }
}

// Escalation is the harness's own decision (requested by its listening model),
// limited by the escalation sub-budget and a per-hour count; chat text cannot
// raise either.
async function runEscalatedDraft(h: CycleHost, roomId: string, tier: Tier, plan: ChunkPlan, instr: InstructionValue | null): Promise<CycleOutcome> {
  if (!h.postingAllowed() || !h.canEscalate(tier) || !admitted(h, 'escalation')) {
    h.log('info', `escalation to ${tier} declined (limit, budget tier, or not available)`);
    return 'done';
  }
  const prompt = frameWithin(h, 'draft', instr, { roomId, plan, maxBytes: chunkMaxBytes(h) });
  if (prompt === null) return 'failed';
  const draftCost = costOf(h, tier, callBytes(prompt), h.maxOut[tier]);
  const res = h.governor.reserve(draftCost + recheckCost(h), draftCost);
  if (!res) {
    h.log('info', `escalation to ${tier} does not fit the budget or the escalation sub-budget`);
    return 'no_budget';
  }
  h.noteEscalation(tier);
  try {
    // A retry is part of this one escalation: reserved against the escalation
    // sub-budget as the first call was, and not counted as another escalation.
    const turn = await replyTurn(h, {
      phase: 'draft',
      roomId,
      messageIds: delivered(plan),
      prompt,
      res,
      tier,
      maxOut: h.maxOut[tier],
      escalated: true,
      maxBytes: chunkMaxBytes(h),
      kind: 'escalation',
      allowSend: () => h.postingAllowed(),
      check: (actions) => {
        const send = sendIn(actions);
        return send && send.room_id !== roomId ? 'send must target the room of this draft' : null;
      },
    });
    if (!turn.ok) return turn.outcome;
    const send = sendIn(turn.actions);
    await h.execute(sideActions(turn.actions), roomId);
    if (send) await recheckAndSend(h, res, roomId, send, instr, postMeta('draft', tier, true, plan, send, turn.prompt, turn.stamp));
    return 'done';
  } finally {
    h.governor.release(res);
  }
}

// §3.6 step 2: recheck everything that arrived while drafting, cheaply.
async function recheckAndSend(h: CycleHost, res: Reservation, roomId: string, send: SendAction, instr: InstructionValue | null, meta?: PostMeta): Promise<void> {
  await ensureAuthors(h, roomId);
  const view = h.listener.plan(roomId, h.now(), 'recheck');
  let text = send.text;
  let recheck: 'not_run' | 'send' | 'modify' = 'not_run';
  let stamp = meta?.stamp; // the draft's call, unless the recheck rewrites it
  if (view && view.deliver.some((it) => it.kind === 'message')) {
    const prompt = frameWithin(h, 'recheck', instr, { roomId, plan: view, draft: send, maxBytes: RECHECK_MAX_BYTES });
    if (prompt === null) {
      h.log('warn', 'recheck frame over its reserved bound; draft discarded');
      return;
    }
    if (!h.governor.mayContinue(res, recheckCost(h))) {
      h.log('info', `draft for ${roomId} discarded: its recheck may not start at this budget`);
      return; // no recheck, no send: silence is safe
    }
    // A retry of the recheck reserves a recheck's bound of its own: the cycle held
    // money for one recheck only.
    const turn = await replyTurn(h, {
      phase: 'recheck',
      roomId,
      messageIds: meta?.answeredId ? [meta.answeredId] : [], // the message the draft answers
      prompt,
      res,
      tier: 'listen',
      maxOut: h.maxOut.recheck,
      escalated: false,
      maxBytes: RECHECK_MAX_BYTES,
      kind: null,
      retryCost: () => recheckCost(h),
    });
    if (!turn.ok) return; // no recheck, no send: silence is safe
    await h.execute(turn.actions.filter((a) => a.type === 'archive_search' || TRANSCRIPT_ACTIONS.has(a.type)), roomId);
    const d = turn.actions.find((a) => a.type === 'decide') as DecideAction;
    if (d.decision === 'discard') {
      h.log('info', `draft for ${roomId} discarded at recheck`);
      return;
    }
    recheck = d.decision === 'modify' ? 'modify' : 'send';
    if (d.decision === 'modify' && typeof d.text === 'string') {
      text = d.text;
      stamp = wroteText(text, send.text, stamp, turn.stamp);
    }
  }
  if (!h.postingAllowed()) return;
  await h.post(roomId, { ...send, text }, meta ? { ...meta, draftChars: meta.draftChars ?? cpLength(send.text), recheck, ...(stamp ? { stamp } : {}) } : undefined);
}

// Room choice: the agent decides where to be (Principle 2). The same inputs would
// get the same answer, so a review only runs when they differ from those of the
// last review that ran. One that failed or was rejected does not count as run.
export async function runDirectoryCycle(h: CycleHost): Promise<CycleOutcome> {
  if (!admitted(h, 'directory')) return 'no_budget';
  const instr = h.beginAction();
  const rooms = await h.listDirectory();
  if (!rooms) return 'failed';
  const prompt = frameWithin(h, 'directory', instr, { directory: rooms, maxBytes: chunkMaxBytes(h) });
  if (prompt === null) return 'failed';
  const fingerprint = reviewFingerprint(prompt);
  if (fingerprint === h.reviewedFingerprint()) {
    h.log('info', 'directory review skipped: directory unchanged');
    return 'unchanged';
  }
  const res = h.governor.reserve(costOf(h, 'listen', callBytes(prompt), h.maxOut.listen), 0);
  if (!res) return 'no_budget';
  try {
    const turn = await replyTurn(h, { phase: 'directory', roomId: null, prompt, res, tier: 'listen', maxOut: h.maxOut.listen, escalated: false, maxBytes: chunkMaxBytes(h), kind: 'directory' });
    if (!turn.ok) return turn.outcome;
    h.noteReviewed(fingerprint); // the first frame's: a retry's added key is not a directory change
    await h.execute(sideActions(turn.actions), null);
    return 'done';
  } finally {
    h.governor.release(res);
  }
}

// The news spark: one listening call for the new stories of one wire read,
// tied to no room, so the agent chooses where to post. In full form it carries the
// article text the stories are still owed. In headline form, the one admitted at
// the present tier, it carries headlines and sources only, so it is smaller and
// reserved as such, and it uses up no story's one full-text delivery. A send still
// goes through the §3.6 recheck, reserved up front as in a chunk cycle. On
// 'no_budget' no call started, and the caller keeps the stories pending; on any
// other outcome the caller has given them up: nothing here is retried.
export async function runNewsCycle(h: CycleHost, headlines: string[], form: NewsForm = 'full'): Promise<CycleOutcome> {
  if (!h.postingAllowed()) return 'empty'; // nothing the call could share
  if (!admitted(h, form === 'headline' ? 'news_headline' : 'news')) return 'no_budget';
  const instr = h.beginAction();
  const prompt = frameWithin(h, 'news', instr, { news: headlines, newsForm: form, maxBytes: chunkMaxBytes(h) });
  if (prompt === null) return 'failed';
  const res = h.governor.reserve(costOf(h, 'listen', callBytes(prompt), h.maxOut.listen) + recheckCost(h), 0);
  if (!res) return 'no_budget';
  try {
    const turn = await replyTurn(h, {
      phase: 'news',
      roomId: null,
      prompt,
      res,
      tier: 'listen',
      maxOut: h.maxOut.listen,
      escalated: false,
      maxBytes: chunkMaxBytes(h),
      kind: form === 'headline' ? 'news_headline' : 'news',
      allowSend: () => h.postingAllowed(),
      check: (actions) => {
        const send = sendIn(actions);
        return send && !h.presentIn(send.room_id) ? 'send must target a room you are present in' : null;
      },
    });
    if (!turn.ok) return turn.outcome;
    const send = sendIn(turn.actions);
    await h.execute(sideActions(turn.actions), null);
    if (send) await recheckAndSend(h, res, send.room_id, send, instr, postMeta('news', 'listen', false, null, send, turn.prompt, turn.stamp));
    return 'done';
  } finally {
    h.governor.release(res);
  }
}

// A social call: one listening call in one room, for an arrival or the heartbeat.
// An arrival is admitted like a chunk call, the heartbeat only at the full tier.
// `beforeCall` runs once the money is reserved and may still stop the call. The
// frame shows the room's context only: items still buffered keep to their own
// chunk, and if the agent sends, the §3.6 recheck shows it those items first.
// Whatever the outcome, the caller has already given this up: nothing is retried.
export async function runSocialCycle(h: CycleHost, roomId: string, due: SocialDue, beforeCall: () => boolean = () => true): Promise<CycleOutcome> {
  if (!h.postingAllowed() || !h.presentIn(roomId)) return 'empty'; // nothing the call could say
  if (!admitted(h, due.kind === 'heartbeat' ? 'heartbeat' : 'room_content')) return 'no_budget';
  const instr = h.beginAction();
  await ensureAuthors(h, roomId);
  const view = h.listener.plan(roomId, h.now(), 'recheck');
  if (!view) return 'empty';
  const plan: ChunkPlan = { ...view, deliver: [], collapsed: [], backlog: 0, dirty: false };
  const prompt = frameWithin(h, 'social', instr, { roomId, plan, social: due, maxBytes: chunkMaxBytes(h) });
  if (prompt === null) return 'failed';
  const res = h.governor.reserve(costOf(h, 'listen', callBytes(prompt), h.maxOut.listen) + recheckCost(h), 0);
  if (!res) return 'no_budget';
  try {
    if (!beforeCall()) return 'no_budget';
    // beforeCall ran once: a retry is the same heartbeat, not another one.
    const turn = await replyTurn(h, {
      phase: 'social',
      roomId,
      prompt,
      res,
      tier: 'listen',
      maxOut: h.maxOut.listen,
      escalated: false,
      maxBytes: chunkMaxBytes(h),
      kind: due.kind === 'heartbeat' ? 'heartbeat' : 'room_content',
      allowSend: () => h.postingAllowed(),
      check: (actions) => {
        const send = sendIn(actions);
        return send && send.room_id !== roomId ? 'send must target the room of this call' : null;
      },
    });
    if (!turn.ok) return turn.outcome;
    const send = sendIn(turn.actions);
    await h.execute(sideActions(turn.actions), roomId);
    if (send) await recheckAndSend(h, res, roomId, send, instr, postMeta('social', 'listen', false, plan, send, turn.prompt, turn.stamp));
    return 'done';
  } finally {
    h.governor.release(res);
  }
}

export interface MemoryReview {
  view: MemoryReviewView;
  compactMaxChars: number; // the longest compact accepted (memory.compactMaxChars; not the frame size)
  started(): void; // the money is reserved and the call is about to go: this review counts
  declined(): void; // the agent chose not to compact
  compact(text: string): string | null; // what went wrong, if anything; on null it is done
}

// What a compacted memory needs, and why it was refused if not. The harness's own
// check: the limit is configured (memory.compactMaxChars), and the agent gets told.
export function compactProblem(text: string, compactMaxChars: number): string | null {
  if (text.trim().length === 0) return 'the compacted memory is empty';
  if (text.length > compactMaxChars) return `the compacted memory is ${text.length} characters, over the limit of ${compactMaxChars}`;
  return null;
}

// A compacted memory comes back as output, so a review may need more room than a
// listening reply, and reserves it: the limit is in characters of any size.
export function memoryReviewMaxOut(h: CycleHost, compactMaxChars: number): number {
  return Math.max(h.maxOut.listen, Math.ceil(compactMaxChars / 3) + 256);
}

// A compaction review: one listening call, at the full tier only. The review counts
// from the moment the call is about to start, so a failed or rejected one cannot be
// retried before its cooldown. Nothing the agent asks for happens until the whole
// reply has passed validation. Each of its calls may run MEMORY_REVIEW_TIMEOUT_MS.
export async function runMemoryCycle(h: CycleHost, m: MemoryReview): Promise<CycleOutcome> {
  if (!admitted(h, 'memory_review')) return 'no_budget';
  const instr = h.beginAction();
  const prompt = frameWithin(h, 'memory', instr, { memoryReview: m.view, maxBytes: chunkMaxBytes(h) });
  if (prompt === null) {
    // Counted as run, so its cooldown applies and the review turn is not taken
    // from the directory review again and again.
    m.started();
    return 'failed';
  }
  const maxOut = memoryReviewMaxOut(h, m.compactMaxChars);
  const res = h.governor.reserve(costOf(h, 'listen', callBytes(prompt), maxOut), 0);
  if (!res) return 'no_budget';
  const refuse = (reason: string): CycleOutcome => {
    h.rejected(reason, 'memory');
    h.feedback?.(`Your memory review was rejected and nothing changed: ${reason}.`);
    return 'rejected';
  };
  try {
    m.started();
    // A compact over its limit or blank is a rejected reply like a malformed one:
    // nothing has run yet, so the model is told why and asked again.
    const turn = await replyTurn(h, {
      phase: 'memory',
      roomId: null,
      prompt,
      res,
      tier: 'listen',
      maxOut,
      escalated: false,
      maxBytes: chunkMaxBytes(h),
      kind: 'memory_review',
      check: (actions) => {
        const c = actions.find((a) => a.type === 'memory_compact');
        return c && c.type === 'memory_compact' ? compactProblem(c.text, m.compactMaxChars) : null;
      },
      timeoutMs: MEMORY_REVIEW_TIMEOUT_MS,
    });
    if (!turn.ok) return turn.outcome;
    const compact = turn.actions.find((a) => a.type === 'memory_compact');
    await h.execute(turn.actions.filter((a) => a.type === 'archive_note'), null);
    if (!compact || compact.type !== 'memory_compact') {
      m.declined();
      return 'done';
    }
    const problem = m.compact(compact.text);
    return problem ? refuse(problem) : 'done';
  } finally {
    h.governor.release(res);
  }
}

// The results of an archive search, in their own call, as an expand's items are. It
// is admitted as a chunk call is, and shows the room the search was made from, with
// its context only: items still buffered keep to their own chunk.
export async function runArchiveCycle(h: CycleHost, found: ArchiveFound, fromRoom: string | null): Promise<CycleOutcome> {
  if (!admitted(h, 'archive')) return 'no_budget';
  const instr = h.beginAction();
  const roomId = fromRoom !== null && h.presentIn(fromRoom) ? fromRoom : null;
  let plan: ChunkPlan | undefined;
  if (roomId !== null) {
    await ensureAuthors(h, roomId);
    const view = h.listener.plan(roomId, h.now(), 'recheck');
    if (view) plan = { ...view, deliver: [], collapsed: [], backlog: 0, dirty: false };
  }
  const prompt = frameWithin(h, 'archive', instr, { roomId: roomId ?? undefined, plan, archive: found, maxBytes: chunkMaxBytes(h) });
  if (prompt === null) return 'failed';
  const res = h.governor.reserve(costOf(h, 'listen', callBytes(prompt), h.maxOut.listen) + recheckCost(h), 0);
  if (!res) return 'no_budget';
  try {
    const turn = await replyTurn(h, {
      phase: 'archive',
      roomId,
      prompt,
      res,
      tier: 'listen',
      maxOut: h.maxOut.listen,
      escalated: false,
      maxBytes: chunkMaxBytes(h),
      kind: 'archive',
      allowSend: () => h.postingAllowed(),
      check: (actions) => {
        const send = sendIn(actions);
        return send && (roomId !== null ? send.room_id !== roomId : !h.presentIn(send.room_id)) ? 'send must target the room of this search, or a room you are present in' : null;
      },
    });
    if (!turn.ok) return turn.outcome;
    const send = sendIn(turn.actions);
    await h.execute(sideActions(turn.actions), roomId);
    if (send) await recheckAndSend(h, res, send.room_id, send, instr, postMeta('archive', 'listen', false, plan, send, turn.prompt, turn.stamp));
    return 'done';
  } finally {
    h.governor.release(res);
  }
}

// What a room search or message lookup found (or why not), in its own call, as
// an archive search's notes are: admitted like a chunk call, with the room it
// was asked from shown as context only, and no further search from it.
export async function runTranscriptCycle(h: CycleHost, found: TranscriptFound, fromRoom: string | null): Promise<CycleOutcome> {
  if (!admitted(h, 'transcript')) return 'no_budget';
  const instr = h.beginAction();
  const roomId = fromRoom !== null && h.presentIn(fromRoom) ? fromRoom : null;
  let plan: ChunkPlan | undefined;
  if (roomId !== null) {
    await ensureAuthors(h, roomId);
    const view = h.listener.plan(roomId, h.now(), 'recheck');
    if (view) plan = { ...view, deliver: [], collapsed: [], backlog: 0, dirty: false };
  }
  const prompt = frameWithin(h, 'transcript', instr, { roomId: roomId ?? undefined, plan, transcript: found, maxBytes: chunkMaxBytes(h) });
  if (prompt === null) return 'failed';
  const res = h.governor.reserve(costOf(h, 'listen', callBytes(prompt), h.maxOut.listen) + recheckCost(h), 0);
  if (!res) return 'no_budget';
  try {
    const turn = await replyTurn(h, {
      phase: 'transcript',
      roomId,
      prompt,
      res,
      tier: 'listen',
      maxOut: h.maxOut.listen,
      escalated: false,
      maxBytes: chunkMaxBytes(h),
      kind: 'transcript',
      allowSend: () => h.postingAllowed(),
      check: (actions) => {
        const send = sendIn(actions);
        return send && (roomId !== null ? send.room_id !== roomId : !h.presentIn(send.room_id)) ? 'send must target the room of this search, or a room you are present in' : null;
      },
    });
    if (!turn.ok) return turn.outcome;
    const send = sendIn(turn.actions);
    await h.execute(sideActions(turn.actions), roomId);
    if (send) await recheckAndSend(h, res, send.room_id, send, instr, postMeta('transcript', 'listen', false, plan, send, turn.prompt, turn.stamp));
    return 'done';
  } finally {
    h.governor.release(res);
  }
}

// A backend that failed is probed with one small reserved call; success
// lifts the step-down.
export async function probeBackend(h: CycleHost): Promise<boolean> {
  if (!admitted(h, 'health_probe')) return false;
  const prompt ='{"task":"health_check","reply_format":"{\\"actions\\":[{\\"type\\":\\"silence\\"}]}"}';
  const res = h.governor.reserve(costOf(h, 'listen', callBytes(prompt), 64), 0, true);
  if (!res) return false;
  try {
    return (await callModel(h, res, prompt, 'listen', 64, false)) !== null;
  } finally {
    h.governor.release(res);
  }
}
