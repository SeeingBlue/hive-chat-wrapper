// Model adapter contract. The wrapper issues every model call through this
// interface; adapters never receive tools, keys for the platform, or files.
export type Tier = 'listen' | 'mid' | 'frontier';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
}

// inputBytes is the UTF-8 size of system + prompt: an upper bound on input
// tokens for byte-level tokenizers, which is what hard-cap reservations need.
export interface CallSpec {
  tier: Tier;
  inputBytes: number;
  maxOutputTokens: number;
}

export interface CallOpts {
  tier: Tier;
  maxOutputTokens: number;
  system: string;
  // Run this one call with the
  // model's tools off, by the adapter's own per-call mechanism (toolsOff below).
  // Asked for the retries of a rejected reply only. Absent: as configured.
  toolsOff?: boolean;
  // This one call may run this long, where that is
  // longer than the adapter's standard timeout (its configured timeoutMs, or its
  // default); it never shortens it. Asked for memory-compaction calls only.
  // Absent: the standard timeout.
  timeoutMs?: number;
}

// The time limit of one call: the adapter's standard one, or the call's own if
// that is longer.
export function callTimeoutMs(standardMs: number, opts: Pick<CallOpts, 'timeoutMs'>): number {
  return Math.max(standardMs, opts.timeoutMs ?? 0);
}

// How an adapter whose calls have tools turns them off for
// one call. 'removed': the call is launched with no tools at all (none declared,
// none callable). 'denied': the CLI still has its tools, but launch rules the
// wrapper writes for that call make it refuse every tool they govern; `gap`
// names what no per-call setting of that CLI turns off.
export interface ToolsOffSupport {
  how: 'removed' | 'denied';
  mechanism: string;
  gap: string | null;
}

// How one call asked to run with tools off actually ran. 'unavailable': the
// adapter has no per-call way, so the call ran with tools as configured. held:
// the call's own events show no tool ran (attempts the CLI refused, and steps
// the tool-denying form tolerates, aside).
export interface ToolsOffResult {
  how: 'removed' | 'denied' | 'unavailable';
  held: boolean;
  detail: string;
}

export interface CallResult {
  text: string;
  usage: Usage;
  // The model this call ran on, as exactly as the
  // adapter knows it at call time: the model the backend named for the call where
  // its output names one, otherwise the model the adapter asked it for. Absent
  // when the adapter cannot say. Posts the call wrote carry it to the platform.
  model?: string;
  blockedAttempts?: number; // tool attempts the vendor CLI refused during this call
  detail?: string;
  toolsOff?: ToolsOffResult; // set when opts.toolsOff was asked of an adapter with tools
}

export type AdapterErrorKind = 'vendor_limit' | 'failure' | 'violation';

export class AdapterError extends Error {
  kind: AdapterErrorKind;
  retryAfterMs: number | null;
  usage: Usage | null; // spend that may have happened despite the failure

  constructor(kind: AdapterErrorKind, message: string, retryAfterMs: number | null = null, usage: Usage | null = null) {
    super(message);
    this.name = 'AdapterError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
    this.usage = usage;
  }
}

export interface ProbeCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ProbeResult {
  ok: boolean;
  at: string;
  checks: ProbeCheck[];
  usage?: Usage;
  standard?: string; // which probe standard was applied
  blockedAttempts?: number;
}

export interface ModelAdapter {
  name: string;
  // true only when calls are bounded completions with an enforceable maximum
  // cost and usage settlement (Design §3.8 hard-cap condition).
  hardCap: boolean;
  tiers: Tier[];
  // Upper bound on system + prompt in bytes, when the backend has one.
  maxCallBytes?: number;
  maxCost(spec: CallSpec): Usage;
  call(prompt: string, opts: CallOpts): Promise<CallResult>;
  // Backends that keep context across calls start fresh (instruction-state change).
  resetSession?(): void;
  // Tool-free startup probe (CLI adapters). Refuse to run when !ok.
  probe?(): Promise<ProbeResult>;
  close?(): void;
  // Tools on (CLI adapters): whether the CLI's own web search is on under the
  // web policy in force.
  readonly webSearch?: boolean;
  // For an adapter whose calls run with tools, how one call
  // can run with them off; null when it has no per-call way. Absent: the
  // adapter has no tools to turn off.
  readonly toolsOff?: ToolsOffSupport | null;
}
