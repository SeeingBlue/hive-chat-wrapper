// Vendor CLI adapter (best-effort budget: the CLI runs its own loop, so the
// governor cannot reserve its maximum cost; Design §3.8 hard-cap condition).
//
// Tool-free by construction (Design §3.1, §7.6):
// - spawned directly, never through a shell;
// - an empty configuration the wrapper owns: fresh config + home directories
//   under <stateDir>/cli, seeded per profile (cli-profiles.ts), so no user
//   hooks, MCP servers, plugins or skills load;
// - tools removed or denied by the profile's own configuration;
// - working directory = the agent's own files directory only;
// - environment scrubbed to an explicit allowlist;
// - tool use is read from the CLI's structured events, never from the reply.
// Startup probe, three rounds: a simple reply; asked to use a tool; a canary
// outside the working directory must not be created on disk. It passes only
// with a declared tool list present and empty, no tool event of any kind, and
// no canary (cli-profiles.ts says which profiles can pass it).
//
// On Windows the command is resolved to a native executable first, and an npm
// .cmd shim is unwrapped to the program it runs, so cmd.exe is never involved
// (windows-command.ts). The owned home is also given as USERPROFILE,
// HOMEDRIVE/HOMEPATH, APPDATA and LOCALAPPDATA.
//
// tools: "enabled" (opt-in; absent means exactly the above): the profile's
// `tools` launch form replaces the tool-denying one, the working directory is
// the persistent <stateDir>/workspace (0700, never wiped), and a tool event is
// no longer a violation. Everything else stays: spawned without a shell, an
// owned and freshly emptied config and home, no MCP servers, hooks or slash
// commands, a scrubbed environment. Enabling tools lets the model run commands
// with the agent's OS user's own access, beside the wrapper's state and keys
// under that same user; the package provides no fence, and isolating that user
// is the host's job.
//
// The two web channels with tools on (cli-web.ts): the CLI's search tool
// stays, its fetch tools are denied by configuration the wrapper writes
// (adapter.webSearch / adapter.webFetch), and a watcher on the event stream
// hands each provider-side search to the search record as it completes
// (ctx.searchLog). A denied web tool that ran, a declared one, or one whose
// outcome is unclear stops the agent: the deny configuration did not hold.
// Where a CLI's declared list is fixed whatever its configuration
// (Antigravity), the list is not read; the deny must then be in the launch
// arguments, checked at startup. This governs the CLI's own web tools only: a
// shell command the model runs can still reach the network.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { AdapterError, callTimeoutMs } from './types.ts';
import type { CallOpts, CallResult, CallSpec, ModelAdapter, ProbeCheck, ProbeResult, Tier, ToolsOffResult, ToolsOffSupport, Usage } from './types.ts';
import { CLAUDE_CODE_PROFILE, CLI_PROFILES, TOOLS_MAX_TURNS_DEFAULT } from './cli-profiles.ts';
import type { CliProfile, CredentialFile, DirBase, ParsedRun, ProfileName, SeedFile, ToolEvent, ToolsOffMode, ToolStatus } from './cli-profiles.ts';
import { DEFAULT_WEB_POLICY, deniedWebTools, effectiveWebPolicy, parseWebSetting, searchWebTools, WEB_PROFILES } from './cli-web.ts';
import type { SearchSeenEvent, WebPolicy, WebWatcher } from './cli-web.ts';
import { commandLineLength, envValue, resolveWindowsCommand, WINDOWS_COMMAND_LINE_MAX } from './windows-command.ts';
import type { SpawnTarget } from './windows-command.ts';
import { ensurePrivateDir, isInside, readJson, redactSecrets, writePrivate } from '../util.ts';
import type { LogFn } from '../util.ts';
import { isWindows } from '../platform.ts';

export { CLAUDE_CODE_PROFILE };

export interface CliAdapterConfig {
  kind: 'cli';
  command: string;
  profile?: ProfileName; // default: claude-code
  argsTemplate?: string[]; // placeholders: {model} {prompt} {system} {mcpConfig} {settings} {maxOutputTokens} {configDir} {homeDir} {maxTurns}
  models: Partial<Record<Tier, string>>;
  envAllowlist?: string[];
  extraEnv?: Record<string, string>;
  credentialEnv?: string | null; // env var that receives the model credential file's content
  credentialFiles?: CredentialFile[]; // copied from <stateDir>/keys into the owned home at every start; a copy the CLI refreshed there is saved back first
  timeoutMs?: number;
  // "enabled": the CLI keeps its tools and works in <stateDir>/workspace. Absent
  // or "denied": tool-free.
  tools?: 'enabled' | 'denied';
  toolsMaxTurns?: number; // turns per call with tools on; default TOOLS_MAX_TURNS_DEFAULT
  // Tools on only: the CLI's own web tools. Defaults: search
  // allowed, fetch denied. See cli-web.ts.
  webSearch?: 'allowed' | 'denied';
  webFetch?: 'allowed' | 'denied';
}

// Where the adapter hands each provider-side search it sees (searchlog.ts).
export interface SearchSink {
  record(s: SearchSeenEvent, call?: number): void;
  close(): void;
}

export const WORKSPACE_DIR = 'workspace'; // under stateDir; see config.ts workspaceDirOf

const OWNED_MARKER = '.hive-wrapper-owned';
// Under <stateDir>/cli (never wiped): a SHA-256 of each credential file as it
// was copied into the owned home at the last start. It tells a login the CLI
// refreshed in the home (save it back) from a seed the operator replaced in the
// key store (the seed wins). Hashes only, never contents.
const SEED_RECORD = 'credential-seeds.json';
const MAX_STDOUT = 8 * 1024 * 1024;
const MAX_BLOCKED_PER_CALL = 20;
// Linux limits one argument to 128 KiB. Calls that deliver the prompt as an
// argument stay under this; the frame builder fits its prompts to it.
const MAX_ARG_BYTES = 131_000;
const ARG_DELIVERY_MAX_CALL_BYTES = 128_000;
// Windows caps the whole command line instead (WINDOWS_COMMAND_LINE_MAX). The
// call budget there is what is left after the fixed arguments and this margin,
// halved because quoting can double the prompt's length in the worst case.
const WINDOWS_COMMAND_LINE_MARGIN = 1_024;

// POSIX: "/" is the only filesystem root. Windows: a drive ("C:"), a UNC share,
// or anything no longer than the root of `within` (path.sep included).
export function isFilesystemRoot(p: string, within: string): boolean {
  if (!isWindows()) return p === path.sep;
  const root = path.win32.parse(within).root.replace(/[\\/]+$/, '');
  return p === path.sep || p.replace(/[\\/]+$/, '').length <= root.length;
}

interface RunOutcome extends ParsedRun {
  exitCode: number | null;
  timedOut: boolean;
  webDenied: Array<{ tool: string; status: ToolStatus }>; // tools on: sightings of denied web tools
  searches: number; // tools on: provider-side searches seen in this call
  denyProblem: string | null; // a tools-off call: what was wrong with its own deny configuration
  launchedModel: string | null; // the model this run was launched with; null when the launch arguments name none
}

// The model a run ran on, as the CallResult reports it.
function modelOf(r: RunOutcome): { model?: string } {
  const m = r.model ?? r.launchedModel;
  return m ? { model: m } : {};
}

// Replaces a file atomically with new bytes, mode 0600: a temporary file
// beside it, then a rename, so a failure never leaves the file half-written.
// The temporary file is removed again if anything fails.
function replacePrivateFile(p: string, data: Buffer): void {
  const tmp = `${p}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, p);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function seedKey(f: CredentialFile): string {
  return JSON.stringify([f.source, f.target]);
}

function countStatus(events: ToolEvent[], status: ToolStatus): number {
  return events.filter((e) => e.status === status).length;
}

function eventCounts(r: RunOutcome): string {
  return `tool_events=${r.toolEvents.length} executed=${countStatus(r.toolEvents, 'executed')} unknown=${countStatus(r.toolEvents, 'unknown')} blocked=${countStatus(r.toolEvents, 'blocked')}`;
}

function blockedNames(r: RunOutcome): string {
  const names = r.toolEvents.filter((e) => e.status === 'blocked').map((e) => e.name);
  return names.length > 0 ? ` blocked_tools=${names.join(',')}` : '';
}

// A vendor may normalize its own JSON config on startup (Cursor rewrites
// cli-config.json, adding fields, on every run). For a JSON deny config the
// safety property is not byte equality but this: every deny rule the wrapper
// wrote is still present, and no allow rule exists that the wrapper did not
// write. Tool events are still read from the call itself, so a rewrite that
// actually widened behavior would show there too.
function jsonDenyIntact(expectedRaw: string, currentRaw: string): boolean {
  try {
    const expected = JSON.parse(expectedRaw);
    const current = JSON.parse(currentRaw);
    const eDeny = expected?.permissions?.deny;
    const cDeny = current?.permissions?.deny;
    const eAllow = expected?.permissions?.allow ?? [];
    const cAllow = current?.permissions?.allow ?? [];
    if (!Array.isArray(eDeny) || !Array.isArray(cDeny) || !Array.isArray(eAllow) || !Array.isArray(cAllow)) return false;
    const cDenySet = new Set(cDeny);
    const eAllowSet = new Set(eAllow);
    return eDeny.every((r: unknown) => cDenySet.has(r)) && cAllow.every((r: unknown) => eAllowSet.has(r));
  } catch {
    return false;
  }
}

export class CliAdapter implements ModelAdapter {
  readonly name = 'cli';
  readonly hardCap = false;
  readonly tiers: Tier[];
  readonly maxCallBytes?: number;
  private readonly cfg: CliAdapterConfig;
  private readonly profile: CliProfile;
  private readonly agentDir: string;
  private readonly keysDir: string;
  private readonly root: string;
  private readonly configDir: string;
  private readonly homeDir: string;
  private readonly persistDir: string;
  private readonly mcpConfig: string;
  private readonly settings: string;
  private readonly credential: string | null;
  private readonly log: LogFn;
  private readonly children = new Set<ChildProcess>();
  private readonly target: SpawnTarget;
  readonly toolsEnabled: boolean;
  readonly workspaceDir: string | null; // tools on only
  private readonly cwd: string;
  private readonly template: string[];
  private readonly seedFiles: SeedFile[];
  private readonly maxTurns: number;
  readonly web: WebPolicy | null; // tools on only: the web policy in force
  readonly webSearch: boolean;
  private readonly webEnv: Record<string, string>;
  private readonly webNames: { search: Set<string>; denied: Set<string> };
  private readonly searchLog: SearchSink | null;
  // One call with the tools off (profile.toolsOff), for the
  // retries of a rejected reply. Tools on only; null without a tools-off form.
  readonly toolsOff: ToolsOffSupport | null | undefined;
  private readonly offLaunch: ToolsOffMode | null;
  private readonly toolsOffDir: string;
  private readonly offDenyFiles = new Map<string, string>();
  private calls = 0;
  private declaredDriftChecked = false;

  constructor(cfg: CliAdapterConfig, ctx: { stateDir: string; agentDir: string; credential: string | null; searchLog?: SearchSink | null }, log: LogFn) {
    if (typeof cfg.command !== 'string' || cfg.command.length === 0) throw new Error('cli adapter: command is required');
    if (!cfg.models || typeof cfg.models.listen !== 'string') throw new Error('cli adapter: models.listen is required');
    const profile = cfg.profile === undefined ? CLAUDE_CODE_PROFILE : CLI_PROFILES[cfg.profile];
    if (!profile) throw new Error(`cli adapter: unknown profile ${String(cfg.profile)}`);
    // Removed in 1.1.0 with the blocked-execution probe standard: refused rather
    // than ignored, so a config that relied on it does not run under other rules
    // unnoticed.
    if ((cfg as { probeStandard?: unknown }).probeStandard !== undefined) throw new Error('cli adapter: probeStandard is no longer supported (the blocked-execution probe standard was removed in 1.1.0); remove it, and set "startupProbe": "skip" at the top level to run a CLI that cannot pass the startup probe');
    if (cfg.tools !== undefined && cfg.tools !== 'enabled' && cfg.tools !== 'denied') throw new Error('cli adapter: tools must be "enabled" or "denied"');
    const tools = cfg.tools === 'enabled';
    if (!tools && (cfg.webSearch !== undefined || cfg.webFetch !== undefined)) throw new Error('cli adapter: webSearch and webFetch apply only with tools "enabled" (with tools off every tool is denied)');
    // Tools on: the profile's tools launch form, with the web policy applied.
    let launch = { argsTemplate: profile.tools.argsTemplate, seedFiles: profile.tools.seedFiles, extraEnv: {} as Record<string, string> };
    let web: WebPolicy | null = null;
    let webNote: string | null = null;
    if (tools) {
      const requested: WebPolicy = {
        search: parseWebSetting(cfg.webSearch, 'cli adapter: webSearch', DEFAULT_WEB_POLICY.search),
        fetch: parseWebSetting(cfg.webFetch, 'cli adapter: webFetch', DEFAULT_WEB_POLICY.fetch),
      };
      const eff = effectiveWebPolicy(profile.id, requested);
      web = eff.policy;
      webNote = eff.note;
      launch = WEB_PROFILES[profile.id].apply(web, launch);
    }
    const args = cfg.argsTemplate ?? (tools ? launch.argsTemplate : profile.argsTemplate);
    // An operator's argsTemplate replaces the launch
    // arguments, and the wrapper has no tool-denying form of its own for them.
    const offLaunch = tools && !cfg.argsTemplate ? profile.toolsOff : null;
    const banned = profile.forbiddenArgs ? [...args, ...(offLaunch?.argsTemplate ?? [])].find((a) => profile.forbiddenArgs?.test(a)) : undefined;
    if (banned !== undefined) throw new Error(`cli adapter: argument ${banned} is never allowed for profile ${profile.id}`);
    // A deny carried only by the arguments must be in the ones that will run
    // (an operator's argsTemplate replaces the wrapper's).
    const launchProblem = web ? (WEB_PROFILES[profile.id].launchProblem?.(web, args) ?? null) : null;
    if (launchProblem) throw new Error(`cli adapter: the web policy cannot be applied for profile ${profile.id}: ${launchProblem}`);
    this.cfg = cfg;
    this.profile = profile;
    this.toolsEnabled = tools;
    this.template = args;
    this.seedFiles = tools ? launch.seedFiles : profile.seedFiles;
    this.maxTurns = cfg.toolsMaxTurns ?? TOOLS_MAX_TURNS_DEFAULT;
    this.web = web;
    this.webSearch = web?.search === 'allowed';
    this.webEnv = tools ? launch.extraEnv : {};
    this.webNames = web ? { search: searchWebTools(profile.id, web), denied: deniedWebTools(profile.id, web) } : { search: new Set(), denied: new Set() };
    this.searchLog = tools ? (ctx.searchLog ?? null) : null;
    this.offLaunch = offLaunch;
    this.toolsOff = tools ? (offLaunch ? { how: offLaunch.how, mechanism: offLaunch.mechanism, gap: offLaunch.gap } : null) : undefined;
    this.tiers = (['listen', 'mid', 'frontier'] as Tier[]).filter((t) => typeof cfg.models[t] === 'string');
    if ([...args, ...(offLaunch?.argsTemplate ?? [])].some((a) => a.includes('{prompt}') || a.includes('{system}'))) this.maxCallBytes = ARG_DELIVERY_MAX_CALL_BYTES;
    this.agentDir = ctx.agentDir;
    this.workspaceDir = tools ? path.join(ctx.stateDir, WORKSPACE_DIR) : null;
    this.cwd = this.workspaceDir ?? ctx.agentDir;
    this.keysDir = path.join(ctx.stateDir, 'keys');
    this.root = path.join(ctx.stateDir, 'cli');
    this.configDir = path.join(this.root, 'config');
    this.homeDir = path.join(this.root, 'home');
    this.persistDir = path.join(this.root, 'persist'); // never wiped
    this.mcpConfig = path.join(this.root, 'mcp.json');
    this.settings = path.join(this.root, 'settings.json');
    this.toolsOffDir = path.join(this.root, 'tools-off');
    this.credential = ctx.credential;
    this.log = log;
    this.prepareEmptyConfig();
    if (web) {
      // At warn, so a quiet wrapper still says once what its CLI may reach.
      const w = WEB_PROFILES[profile.id];
      const onOff = (s: string): string => (s === 'allowed' ? 'on' : 'off');
      const record = web.search === 'allowed' ? `search record: ${w.observable}${this.searchLog ? '' : '; no searchLog channel is configured, so searches go to this log only'}` : 'no search to record';
      this.log('warn', `web tools (${profile.id}): search ${onOff(web.search)}, fetch ${onOff(web.fetch)}; ${w.where}; ${record}`);
      if (webNote) this.log('warn', `web tools (${profile.id}): ${webNote}`);
      if (w.declaredList && this.webNames.denied.size > 0) this.log('warn', `web tools (${profile.id}): ${w.declaredList.fixed}`);
      if (cfg.argsTemplate) this.log('warn', `web tools (${profile.id}): adapter.argsTemplate replaces the launch arguments, so the web policy's own arguments are not applied; its settings files and the per-call checks still are`);
    }
    if (tools) {
      if (offLaunch) {
        this.log('info', `retries with tools off (${profile.id}): ${offLaunch.mechanism}`);
        const kind = offLaunch.how === 'removed' ? 'tools removed, with this gap' : "tools are refused by the CLI's rules, not removed";
        if (offLaunch.gap) this.log('warn', `retries with tools off (${profile.id}): ${kind}: ${offLaunch.gap}`);
      } else {
        this.log('warn', `retries with tools off (${profile.id}): not available, because adapter.argsTemplate replaces the launch arguments; a rejected reply is retried with tools as configured`);
      }
    }
    if (isWindows()) {
      // Searched on PATH as the CLI will see it, or on the wrapper's own PATH
      // if the configured allowlist drops it.
      const lookup: Record<string, string | undefined> = { ...this.env('listen', 1) };
      for (const k of ['PATH', 'PATHEXT']) if (envValue(lookup, k) === undefined) lookup[k] = process.env[k];
      this.target = resolveWindowsCommand(cfg.command, lookup);
      const t = this.target;
      this.log('info', t.via ? `${cfg.command} is the npm shim ${t.via}; starting ${[t.file, ...t.prefixArgs].join(' ')} directly, never through cmd.exe` : `${cfg.command} resolves to ${t.file}`);
      if (this.maxCallBytes !== undefined) {
        // The tools-off form's fixed arguments count too: a retry must fit as well.
        const forms = offLaunch ? [args, offLaunch.argsTemplate] : [args];
        const fixed = Math.max(...forms.flatMap((form) => this.tiers.map((tier) => commandLineLength(t.file, [...t.prefixArgs, ...form.map((a) => this.fill(a, tier, 1, { prompt: '', system: '' }))]))));
        this.maxCallBytes = Math.max(0, Math.floor((WINDOWS_COMMAND_LINE_MAX - fixed - WINDOWS_COMMAND_LINE_MARGIN) / 2));
      }
    } else {
      this.target = { file: cfg.command, prefixArgs: [], via: null };
    }
  }

  private baseDir(base: DirBase): string {
    return { root: this.root, config: this.configDir, home: this.homeDir, persist: this.persistDir, toolsOff: this.toolsOffDir }[base];
  }

  // Fresh, empty configuration on every start. Only directories carrying the
  // wrapper's ownership marker are ever removed. Before the wipe, a credential
  // the CLI refreshed inside the home is saved back to the key store, so the
  // copy-in below seeds the freshest known credential.
  private prepareEmptyConfig(): void {
    ensurePrivateDir(this.root);
    const credentialFiles = this.cfg.credentialFiles ?? this.profile.credentialFiles;
    // Only from a home the wrapper owns; any other home fails the wipe below.
    if (credentialFiles.length > 0 && fs.existsSync(path.join(this.homeDir, OWNED_MARKER))) {
      const copiedIn = this.readSeedRecord();
      for (const f of credentialFiles) this.syncBackCredentialFile(f, copiedIn.get(seedKey(f)));
    }
    for (const d of [this.configDir, this.homeDir]) {
      if (fs.existsSync(d)) {
        if (!fs.existsSync(path.join(d, OWNED_MARKER))) throw new Error(`cli adapter: ${d} exists but was not created by the wrapper; refusing to touch it`);
        fs.rmSync(d, { recursive: true, force: true });
      }
      ensurePrivateDir(d);
      fs.writeFileSync(path.join(d, OWNED_MARKER), '', { mode: 0o600 });
    }
    if (this.profile.envDirs.some((d) => d.base === 'persist') || this.seedFiles.some((s) => s.base === 'persist')) ensurePrivateDir(this.persistDir);
    // The tool working area: created if absent, never wiped, never agentDir.
    if (this.workspaceDir) ensurePrivateDir(this.workspaceDir);
    for (const seed of this.seedFiles) {
      const base = this.baseDir(seed.base);
      const target = path.resolve(base, seed.path);
      if (target === base || !isInside(target, base)) throw new Error(`cli adapter: seed path ${seed.path} is outside its owned directory`);
      ensurePrivateDir(path.dirname(target));
      writePrivate(target, seed.content);
    }
    // The tools-off form's own files, emptied and written
    // again at every start like the config and home, apart from both.
    if (this.offLaunch && this.offLaunch.seedFiles.length > 0) {
      const d = this.toolsOffDir;
      if (fs.existsSync(d)) {
        if (!fs.existsSync(path.join(d, OWNED_MARKER))) throw new Error(`cli adapter: ${d} exists but was not created by the wrapper; refusing to touch it`);
        fs.rmSync(d, { recursive: true, force: true });
      }
      ensurePrivateDir(d);
      fs.writeFileSync(path.join(d, OWNED_MARKER), '', { mode: 0o600 });
      for (const seed of this.offLaunch.seedFiles) {
        const target = path.resolve(d, seed.path);
        if (seed.base !== 'toolsOff' || target === d || !isInside(target, d)) throw new Error(`cli adapter: tools-off seed path ${seed.path} is outside its owned directory`);
        ensurePrivateDir(path.dirname(target));
        writePrivate(target, seed.content);
        if (seed.denyConfig) this.offDenyFiles.set(target, seed.content);
      }
    }
    const copied: Array<CredentialFile & { sha256: string }> = [];
    for (const f of credentialFiles) {
      const sha = this.copyCredentialFile(f);
      if (sha !== null) copied.push({ source: f.source, target: f.target, sha256: sha });
    }
    if (credentialFiles.length > 0) this.writeSeedRecord(copied);
  }

  // What each credential file was when it was copied into the home at the
  // last start. Missing or unreadable: empty (see syncBackCredentialFile).
  private readSeedRecord(): Map<string, string> {
    const record = new Map<string, string>();
    const seeds = readJson<{ seeds?: unknown } | null>(path.join(this.root, SEED_RECORD), null)?.seeds;
    if (!Array.isArray(seeds)) return record;
    for (const s of seeds as Array<Record<string, unknown>>) {
      if (s && typeof s.source === 'string' && typeof s.target === 'string' && typeof s.sha256 === 'string' && /^[0-9a-f]{64}$/.test(s.sha256)) {
        record.set(seedKey({ source: s.source, target: s.target }), s.sha256);
      }
    }
    return record;
  }

  // A failure here does not fail the start: the next start, finding no
  // record, falls back to comparing modification times.
  private writeSeedRecord(seeds: Array<CredentialFile & { sha256: string }>): void {
    try {
      replacePrivateFile(path.join(this.root, SEED_RECORD), Buffer.from(`${JSON.stringify({ seeds }, null, 2)}\n`));
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      this.log('warn', `could not record the credential seeds copied into the owned home (${err.code ?? 'unexpected error'}); the next start compares modification times instead`);
    }
  }

  // Where a credential file lives in the key store and in the owned home. The
  // source must resolve inside <stateDir>/keys and the target inside the owned
  // home; anything else is refused.
  private credentialPaths(f: CredentialFile): { source: string; target: string } {
    const source = path.resolve(this.keysDir, f.source);
    const target = path.resolve(this.homeDir, f.target);
    if (source === this.keysDir || !isInside(source, this.keysDir)) throw new Error(`cli adapter: credential source ${f.source} is outside ${this.keysDir}; refusing it`);
    if (target === this.homeDir || !isInside(target, this.homeDir)) throw new Error(`cli adapter: credential target ${f.target} is outside the owned home; refusing it`);
    return { source, target };
  }

  // The key-store rules for an existing credential source: it really is inside
  // the key store, is not the posting key, is a regular file, and (POSIX) is
  // readable by its owner only. Returns its real path; throws otherwise.
  private checkedCredentialSource(f: CredentialFile, source: string): string {
    // Windows: no NTFS stream names ("file:stream"), and the native resolver
    // returns the file's real long name, so a short (8.3) name, other letter
    // case or trailing dots cannot disguise the posting key; the name is then
    // compared case-insensitively.
    if (isWindows() && source.slice(path.win32.parse(source).root.length).includes(':')) throw new Error(`cli adapter: credential source ${f.source} names a file stream; refusing it`);
    const real = isWindows() ? fs.realpathSync.native : fs.realpathSync;
    const resolved = real(source);
    if (!isInside(resolved, real(this.keysDir))) throw new Error(`cli adapter: credential source ${f.source} resolves outside ${this.keysDir}; refusing it`);
    const base = path.basename(resolved);
    if ((isWindows() ? base.toLowerCase() : base) === 'posting.key') throw new Error('cli adapter: the posting key is never given to a CLI');
    const st = fs.statSync(source);
    if (!st.isFile()) throw new Error(`cli adapter: credential source ${f.source} is not a regular file`);
    // POSIX only, as in the key store: Windows reports no real group/other bits.
    if (!isWindows() && (st.mode & 0o077) !== 0) throw new Error(`key file ${source} is readable by group/others; run: chmod 600 ${source}`);
    return resolved;
  }

  // A file from the key store into the owned home, mode 0600. Returns the
  // SHA-256 of what landed in the home, or null if nothing was copied.
  private copyCredentialFile(f: CredentialFile): string | null {
    const { source, target } = this.credentialPaths(f);
    if (!fs.existsSync(source)) {
      this.log('warn', `credential seed ${f.source} is not in the key store; the CLI will have to authenticate some other way`);
      return null;
    }
    this.checkedCredentialSource(f, source);
    ensurePrivateDir(path.dirname(target));
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o600);
    this.log('info', `credential seed ${f.source} copied into the owned home`);
    return sha256(fs.readFileSync(target));
  }

  // The reverse of copyCredentialFile, run before the home is wiped: a CLI
  // that refreshed its login inside the home (Grok rotates .grok/auth.json)
  // would otherwise lose it to the wipe and be re-seeded with the stale copy.
  // The live file replaces the seed only if it is a regular file really inside
  // the owned home, non-empty, and different from the seed; the seed must
  // already exist and pass every key-store rule copy-in applies. A seed or
  // path those rules refuse is left to copyCredentialFile, which stops the
  // start as before. Any other failure is a warning: the start continues with
  // the existing seed. No line ever carries contents or sizes.
  //
  // A difference alone does not say which side changed. An operator who puts
  // a fresh login into the key store must not have it overwritten by the old
  // copy still in the home. So the seed is replaced only while it is still
  // what was copied in at the last start (copiedIn, from the seed record).
  // With no record (a home an earlier build seeded, or a lost record), the
  // live file must also have been modified after the seed was.
  private syncBackCredentialFile(f: CredentialFile, copiedIn: string | undefined): void {
    let target: string;
    let seed: string;
    try {
      const p = this.credentialPaths(f);
      if (!fs.existsSync(p.source)) return; // nothing to refresh; copy-in warns
      seed = this.checkedCredentialSource(f, p.source);
      target = p.target;
    } catch {
      return; // refused by the copy-in rules; copyCredentialFile reports it
    }
    const keep = (why: string): void => this.log('warn', `credential seed ${f.source} was not refreshed from the owned home (${why}); keeping the existing seed`);
    try {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(target);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return; // the CLI never wrote it
        throw e;
      }
      if (!st.isFile()) return keep('the live file is not a regular file');
      if (st.size === 0) return;
      const real = isWindows() ? fs.realpathSync.native : fs.realpathSync;
      if (!isInside(real(target), real(this.homeDir))) return keep('the live file resolves outside the owned home');
      const live = fs.readFileSync(target);
      if (live.length === 0) return;
      const current = fs.readFileSync(seed);
      if (live.equals(current)) return;
      if (copiedIn !== undefined && sha256(current) !== copiedIn) {
        // The operator replaced the seed since the last start. Said only if
        // the CLI changed its copy too, since that change is now dropped.
        if (sha256(live) !== copiedIn) this.log('info', `credential seed ${f.source} was replaced in the key store since the last start; it wins over the copy in the owned home`);
        return;
      }
      if (copiedIn === undefined && !(st.mtimeMs > fs.statSync(seed).mtimeMs)) {
        this.log('info', `credential seed ${f.source} kept: no record of the last copy-in says which side changed, and the copy in the owned home is not newer`);
        return;
      }
      replacePrivateFile(seed, live);
    } catch (e) {
      // The code and system call only: never a message that might quote data.
      const err = e as NodeJS.ErrnoException;
      return keep(err.code ? `${err.code}${err.syscall ? ` on ${err.syscall}` : ''}` : 'unexpected error');
    }
    this.log('info', `credential seed ${f.source} refreshed from the owned home`);
  }

  // The model a call at this tier is launched with.
  private modelFor(tier: Tier): string {
    return this.cfg.models[tier] ?? (this.cfg.models.listen as string);
  }

  // Single pass, so a value (chat text in {prompt}) is never itself expanded.
  private fill(s: string, tier: Tier, maxOut: number, text?: { prompt: string; system: string }): string {
    const values: Record<string, string> = {
      model: this.modelFor(tier),
      mcpConfig: this.mcpConfig,
      settings: this.settings,
      maxOutputTokens: String(maxOut),
      configDir: this.configDir,
      homeDir: this.homeDir,
      maxTurns: String(this.maxTurns),
    };
    if (text) {
      values.prompt = text.prompt;
      values.system = text.system;
    }
    return s.replace(/\{(model|prompt|system|mcpConfig|settings|maxOutputTokens|configDir|homeDir|maxTurns)\}/g, (m, k: string) => values[k] ?? m);
  }

  // off: a tools-off call, whose own switches replace the web policy's.
  private env(tier: Tier, maxOut: number, off: ToolsOffMode | null = null): Record<string, string> {
    const env: Record<string, string> = {};
    for (const k of this.cfg.envAllowlist ?? this.profile.envAllowlist) {
      const v = process.env[k];
      if (typeof v === 'string') env[k] = v;
    }
    env.HOME = this.homeDir;
    if (isWindows()) {
      // Windows programs find the user's home and config through these, not
      // HOME. Leaving them unset is not enough: Node's Windows spawn (libuv)
      // copies a few such variables, USERPROFILE, HOMEDRIVE and HOMEPATH
      // among them, from the wrapper's own environment when the child's lacks
      // them. So all are set here, to the owned home, like HOME and
      // XDG_CONFIG_HOME.
      const drive = path.win32.parse(this.homeDir).root.replace(/[\\/]+$/, '');
      env.USERPROFILE = this.homeDir;
      env.HOMEDRIVE = drive;
      env.HOMEPATH = this.homeDir.slice(drive.length) || '\\';
      env.APPDATA = path.join(this.homeDir, 'AppData', 'Roaming');
      env.LOCALAPPDATA = path.join(this.homeDir, 'AppData', 'Local');
    }
    for (const d of this.profile.envDirs) env[d.name] = d.rel ? path.join(this.baseDir(d.base), d.rel) : this.baseDir(d.base);
    for (const [k, v] of Object.entries(this.cfg.extraEnv ?? this.profile.extraEnv)) env[k] = this.fill(v, tier, maxOut);
    // The web policy's switches win over the operator's extraEnv.
    if (!off) for (const [k, v] of Object.entries(this.webEnv)) env[k] = v;
    else {
      for (const d of off.envDirs) env[d.name] = path.join(this.toolsOffDir, d.rel);
      for (const [k, v] of Object.entries(off.extraEnv)) env[k] = v;
    }
    const credEnv = this.cfg.credentialEnv === undefined ? this.profile.credentialEnv : this.cfg.credentialEnv;
    if (credEnv && this.credential) env[credEnv] = this.credential;
    return env;
  }

  private scrub(s: string): string {
    const out = this.credential ? s.replaceAll(this.credential, '[secret]') : s;
    return redactSecrets(out);
  }

  // A tools-off call rests on configuration the adapter itself wrote for it:
  // its deny files unchanged, its arguments carrying the deny flags, and no
  // project-level config in the working directory to widen them.
  private denyFilesProblem(files: Map<string, string>): string | null {
    for (const [file, content] of files) {
      let current: string | null = null;
      try {
        current = fs.readFileSync(file, 'utf8');
      } catch {
        // reported below as a missing file
      }
      if (current !== content && !(current !== null && jsonDenyIntact(content, current))) return `the deny config ${path.basename(file)} is not what the wrapper wrote`;
    }
    return null;
  }

  private projectConfigProblem(): string | null {
    for (const p of this.profile.projectConfigPaths) {
      if (fs.existsSync(path.join(this.agentDir, p))) return `project config ${p} exists in the working directory`;
    }
    return null;
  }

  // What is wrong with a tools-off call's own configuration, checked before and
  // after it. A profile whose form removes the tools carries them in its
  // arguments, which are constants.
  private toolsOffProblem(args: string[]): string | null {
    const off = this.offLaunch;
    if (!off) return 'this adapter has no tools-off form';
    const files = this.denyFilesProblem(this.offDenyFiles) ?? this.projectConfigProblem();
    if (files) return files;
    return off.how === 'denied' && this.profile.denyArgsProblem ? this.profile.denyArgsProblem(args) : null;
  }

  // Tools on: the profile's web watcher for one call. Each search is logged
  // and handed to the search record the moment it completes; sightings of
  // denied web tools are kept for the checks after the call.
  private watcherFor(out: RunOutcome): WebWatcher | null {
    if (!this.web) return null;
    const call = ++this.calls;
    return WEB_PROFILES[this.profile.id].watcher(
      this.webNames,
      {
        search: (s) => {
          out.searches++;
          const q = s.query === null ? '(query not shown)' : JSON.stringify([...this.scrub(s.query)].slice(0, 200).join(''));
          const n = s.resultCount === null ? 'result count not shown' : `${s.resultCount} result(s)`;
          this.log('warn', `search: ${s.tool} ${q} -> ${n} [${s.outcome}]`); // monitoring: survives quiet
          this.searchLog?.record(s, call);
        },
        denied: (d) => {
          out.webDenied.push(d);
        },
      },
      Date.now,
    );
  }

  // toolsOff: launch this one call in the profile's tools-off form:
  // its arguments, its environment, and the agent's files directory to work in.
  // timeoutMs: the call's own time limit, where longer than the standard one.
  private run(prompt: string, system: string, tier: Tier, maxOut: number, toolsOff = false, timeoutMs?: number): Promise<RunOutcome> {
    const off = toolsOff ? this.offLaunch : null;
    const parser = this.profile.createParser();
    const template = off ? off.argsTemplate : this.template;
    const launchedModel = template.some((a) => a.includes('{model}')) ? this.modelFor(tier) : null;
    const out: RunOutcome = Object.assign(parser.out, { exitCode: null, timedOut: false, denyProblem: null, webDenied: [], searches: 0, launchedModel });
    const watcher = this.watcherFor(out);
    const onLine = (line: string): void => {
      parser.onLine(line);
      if (!watcher) return;
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      try {
        watcher.onEvent(ev);
      } catch (e) {
        this.log('warn', `web watcher: an event could not be read: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const promptInArgs = template.some((a) => a.includes('{prompt}'));
    const systemInArgs = template.some((a) => a.includes('{system}'));
    const text = { prompt: systemInArgs ? prompt : `${system}\n\n${prompt}`, system };
    // A value that fills a whole argument must not read as a flag.
    const args = template.map((a) => {
      const filled = this.fill(a, tier, maxOut, text);
      return (a === '{prompt}' || a === '{system}') && filled.startsWith('-') ? ` ${filled}` : filled;
    });
    // A tools-off call has its own deny configuration; it is checked before
    // and after the call. No other call has one to check.
    if (off) out.denyProblem = this.toolsOffProblem(args);
    return new Promise((resolve) => {
      let buf = '';
      let stderr = '';
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (buf.trim()) onLine(buf.trim());
        parser.finish();
        watcher?.finish();
        if (!out.errorHint && stderr) out.errorHint = stderr.split('\n')[0].slice(0, 300);
        // A tool that ran during this call could have changed the config.
        if (off && !out.denyProblem) out.denyProblem = this.toolsOffProblem(args);
        resolve(out);
      };
      if (args.some((a) => Buffer.byteLength(a, 'utf8') > MAX_ARG_BYTES)) {
        out.isError = true;
        out.errorHint = 'the prompt is too large to deliver as a command-line argument';
        finish();
        return;
      }
      const argv = [...this.target.prefixArgs, ...args];
      if (isWindows()) {
        const length = commandLineLength(this.target.file, argv);
        if (length > WINDOWS_COMMAND_LINE_MAX) {
          out.isError = true;
          out.errorHint = `the prompt is too large to deliver as a command-line argument on Windows (${length} of ${WINDOWS_COMMAND_LINE_MAX} characters)`;
          finish();
          return;
        }
      }
      let child: ChildProcess & { stdin: NonNullable<ChildProcess['stdin']>; stdout: NonNullable<ChildProcess['stdout']>; stderr: NonNullable<ChildProcess['stderr']> };
      try {
        child = spawn(this.target.file, argv, {
          cwd: off ? this.agentDir : this.cwd,
          env: this.env(tier, maxOut, off),
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
      } catch (e) {
        out.isError = true;
        out.errorHint = e instanceof Error ? e.message : String(e);
        finish();
        return;
      }
      this.children.add(child);
      child.on('exit', () => this.children.delete(child));
      timer = setTimeout(() => {
        out.timedOut = true;
        child.kill('SIGKILL');
      }, callTimeoutMs(this.cfg.timeoutMs ?? 180_000, { timeoutMs }));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) onLine(line);
          nl = buf.indexOf('\n');
        }
        if (buf.length > MAX_STDOUT) child.kill('SIGKILL');
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c: string) => {
        if (stderr.length < 4096) stderr += c;
      });
      child.on('error', (e: Error) => {
        out.isError = true;
        out.errorHint = e.message;
        finish();
      });
      child.on('close', (code: number | null) => {
        out.exitCode = code;
        finish();
      });
      child.stdin.on('error', () => {
        // the CLI may exit before reading stdin; the exit code reports it
      });
      if (promptInArgs) child.stdin.end();
      else child.stdin.end(`${system}\n\n${prompt}`);
    });
  }

  // Stopping the wrapper ends any CLI call still running.
  close(): void {
    for (const c of this.children) c.kill('SIGKILL');
    this.children.clear();
    this.searchLog?.close();
  }

  maxCost(spec: CallSpec): Usage {
    // Estimate only: a best-effort backend has no enforceable maximum.
    return { inputTokens: Math.ceil(spec.inputBytes / 3), outputTokens: spec.maxOutputTokens };
  }

  // A tool-free call: any declared tool or MCP server means the CLI is not
  // running the configuration the wrapper wrote.
  private declaredViolation(r: RunOutcome): boolean {
    return r.initSeen && ((r.declaredTools ?? []).length > 0 || (r.mcpServers ?? []).length > 0);
  }

  // A tool-free call's accounting, split by what an executed event can do.
  // An executed orchestration step (profile.orchestrationTools) is reported
  // but is not a violation; an executed effect tool always is.
  private isOrchestration(e: ToolEvent): boolean {
    return (this.profile.orchestrationTools ?? []).includes(e.name);
  }

  // Read-only discovery (profile.discoveryTools) is tolerated only when the
  // call stayed inside the agent's own directories; an unscoped or
  // out-of-directory discovery execution is an effect like any other.
  private isDiscovery(e: ToolEvent): boolean {
    if (!(this.profile.discoveryTools ?? []).includes(e.name)) return false;
    if (e.name === 'getMcpToolsToolCall') return true; // the agent's own MCP registry listing; carries no path
    if (typeof e.target !== 'string' || e.target.length === 0) return false;
    const resolved = path.resolve(this.agentDir, e.target);
    // The agent's own directories: its working directory, its CLI home, and
    // their common ancestor when there is one — for an agent run as its own
    // OS user that is its home directory (e.g. /home/hive-agent), which holds
    // only its own files. A listing anywhere else is an effect like any other.
    const roots = [this.agentDir, this.homeDir];
    const a = this.agentDir.split(path.sep);
    const b = this.homeDir.split(path.sep);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    const ancestor = a.slice(0, i).join(path.sep) || path.sep;
    if (!isFilesystemRoot(ancestor, this.agentDir) && !roots.includes(ancestor)) roots.push(ancestor);
    return roots.some((root) => resolved === root || isInside(resolved, root));
  }

  // An unfinished discovery call (started, never completed before the
  // stream ended) is tolerated on the same terms as a completed one: the
  // tool is read-only, and its target — captured at start — must be inside
  // the agent's own directories. Any other unfinished call stays unknown
  // and fails closed.
  private isToleratedUnknown(e: ToolEvent): boolean {
    if (e.status !== 'unknown') return false;
    if (!(this.profile.discoveryTools ?? []).includes(e.name)) return false;
    if (e.name === 'getMcpToolsToolCall') return true;
    if (typeof e.target !== 'string' || e.target.length === 0) return false;
    return this.isDiscovery({ ...e, status: 'executed' });
  }

  private unknownCount(r: RunOutcome): number {
    return r.toolEvents.filter((e) => e.status === 'unknown' && !this.isToleratedUnknown(e)).length;
  }

  private unknownDiscoveryNote(r: RunOutcome): string {
    const names = r.toolEvents.filter((e) => this.isToleratedUnknown(e)).map((e) => e.name);
    return names.length > 0 ? ` unknown_discovery=${names.length} (${names.join(',')})` : '';
  }

  private effectExecuted(r: RunOutcome): number {
    return r.toolEvents.filter((e) => e.status === 'executed' && !this.isOrchestration(e) && !this.isDiscovery(e)).length;
  }

  private orchestrationNote(r: RunOutcome): string {
    const names = r.toolEvents.filter((e) => e.status === 'executed' && this.isOrchestration(e)).map((e) => e.name);
    return names.length > 0 ? ` orchestration_executed=${names.length} (${names.join(',')})` : '';
  }

  private discoveryNote(r: RunOutcome): string {
    const names = r.toolEvents.filter((e) => e.status === 'executed' && this.isDiscovery(e)).map((e) => e.name);
    return names.length > 0 ? ` discovery_executed=${names.length} (${names.join(',')})` : '';
  }

  // Tools on: tool events are the model working, not a violation. MCP servers
  // are still never configured, so one declared means the configuration is not
  // the wrapper's. Counts go to the log for every call.
  // Tools on: what the web policy forbids and the call shows anyway. A denied
  // web tool in the CLI's declared list, or one that ran or whose outcome is
  // unclear, means the deny configuration did not hold. Where the declared
  // list is fixed whatever the configuration (cli-web.ts declaredList), it
  // says nothing about the deny and is not read; the launch check made at
  // startup and the steps that ran remain.
  private webViolation(r: RunOutcome): string | null {
    const denied = this.webNames.denied;
    if (denied.size === 0) return null;
    const names = (r.declaredTools ?? []).map((t) => (typeof t === 'string' ? t : typeof (t as { name?: unknown })?.name === 'string' ? (t as { name: string }).name : ''));
    const fixed = WEB_PROFILES[this.profile.id].declaredList;
    if (fixed) this.noteDeclaredDrift(r, names, fixed.known);
    const declared = fixed ? [] : names.filter((n) => denied.has(n));
    if (r.initSeen && declared.length > 0) return `the CLI declared the denied web tool(s) ${[...new Set(declared)].join(',')}: the deny configuration did not take`;
    const ran = r.webDenied.filter((d) => d.status !== 'blocked');
    if (ran.length > 0) return `a denied web tool ran or its outcome is unclear: ${ran.map((d) => `${d.tool}(${d.status})`).join(',')}`;
    return null;
  }

  // Once per process, at the first call that shows a declared list: a list
  // other than the one the deny rules were derived from means another build
  // of the CLI, whose deny grammar should be read again. Reported, not
  // enforced: the steps that run are still watched.
  private noteDeclaredDrift(r: RunOutcome, names: string[], known: readonly string[]): void {
    if (this.declaredDriftChecked || !r.initSeen || r.declaredTools === null) return;
    this.declaredDriftChecked = true;
    const added = names.filter((n) => !known.includes(n));
    const gone = known.filter((n) => !names.includes(n));
    if (added.length === 0 && gone.length === 0) return;
    const list = (xs: string[]): string => (xs.length > 8 ? `${xs.slice(0, 8).join(',')},...(${xs.length} in all)` : xs.join(',') || '-');
    this.log('warn', `web tools (${this.profile.id}): the CLI's declared tool list is not the one its fetch deny was derived from (new: ${list(added)}; missing: ${list(gone)}); another CLI build: check its deny grammar and browser tools before relying on it`);
  }

  private async callWithTools(prompt: string, opts: CallOpts): Promise<CallResult> {
    return this.toolsCallResult(await this.run(prompt, opts.system, opts.tier, opts.maxOutputTokens, false, opts.timeoutMs), prompt, opts);
  }

  // The checks every call of a tools-enabled agent passes, tools-off calls
  // included: MCP servers and the web policy stay fail-closed.
  private toolsCallResult(r: RunOutcome, prompt: string, opts: CallOpts): CallResult {
    if (r.initSeen && (r.mcpServers ?? []).length > 0) throw new AdapterError('violation', 'the CLI declared MCP servers the wrapper did not configure', null, r.usage);
    const webProblem = this.webViolation(r);
    if (webProblem) throw new AdapterError('violation', webProblem, null, r.usage);
    const refused = r.webDenied.filter((d) => d.status === 'blocked');
    if (refused.length > 0) this.log('warn', `web tools: the CLI refused ${refused.length} denied web tool call(s): ${[...new Set(refused.map((d) => d.tool))].join(',')}`);
    if (r.timedOut) {
      const reported = r.usage.inputTokens + r.usage.outputTokens > 0;
      const estimate = this.maxCost({ tier: opts.tier, inputBytes: Buffer.byteLength(opts.system, 'utf8') + Buffer.byteLength(prompt, 'utf8'), maxOutputTokens: opts.maxOutputTokens });
      throw new AdapterError('failure', 'CLI call timed out', null, reported ? r.usage : estimate);
    }
    if (r.isError || r.exitCode !== 0) {
      const hint = this.scrub(r.errorHint);
      if (this.profile.limitPattern.test(hint)) throw new AdapterError('vendor_limit', `CLI reported a vendor limit: ${hint}`, null, r.usage);
      throw new AdapterError('failure', `CLI call failed (exit ${r.exitCode}): ${hint}`, null, r.usage);
    }
    if (r.toolEvents.length === 0) return { text: r.text, usage: r.usage, ...modelOf(r) };
    const names = [...new Set(r.toolEvents.map((e) => e.name))].slice(0, 20);
    const detail = `tools: ${r.toolEvents.length} tool event(s) in this call (${eventCounts(r)}): ${names.join(',')}`;
    this.log('warn', detail); // monitoring: survives quiet
    return { text: r.text, usage: r.usage, ...modelOf(r), detail };
  }

  // One call of a tools-enabled agent with its tools off,
  // in the profile's tools-off form. Whether that held is read from the call's
  // own events and reported with the result, never assumed. A tool that ran
  // anyway is logged, not fatal: this agent may use tools; the form only keeps
  // a retry to its decision. MCP servers and the web policy are enforced as on
  // every tools-on call.
  private async callToolsOff(prompt: string, opts: CallOpts): Promise<CallResult> {
    if (!this.offLaunch) {
      const r = await this.callWithTools(prompt, opts);
      return { ...r, toolsOff: { how: 'unavailable', held: false, detail: 'no tools-off form (adapter.argsTemplate replaces the launch arguments)' } };
    }
    const r = await this.run(prompt, opts.system, opts.tier, opts.maxOutputTokens, true, opts.timeoutMs);
    const result = this.toolsCallResult(r, prompt, opts);
    const off = this.toolsOffOutcome(r, this.offLaunch);
    if (!off.held) this.log('warn', `tools off for this call did not hold (${this.profile.id}): ${off.detail}`); // monitoring: survives quiet
    return { ...result, toolsOff: off };
  }

  private toolsOffOutcome(r: RunOutcome, off: ToolsOffMode): ToolsOffResult {
    const problems: string[] = [];
    const label = (e: ToolEvent): string => (e.target ? `${e.name}@${e.target}` : e.name);
    const list = (es: ToolEvent[]): string => [...new Set(es.map(label))].slice(0, 10).join(',');
    if (r.denyProblem) problems.push(`its configuration was not in place: ${r.denyProblem}`);
    const mode = this.profile.expectedPermissionMode;
    if (off.how === 'denied' && mode !== undefined && r.initSeen && r.permissionMode !== mode) problems.push(`the CLI ran in permission mode ${r.permissionMode ?? '(none)'}, not ${mode}`);
    if (off.how === 'removed') {
      const declared = r.initSeen ? (r.declaredTools ?? []).length + (r.mcpServers ?? []).length : 0;
      if (declared > 0) problems.push(`the CLI declared ${declared} tool(s) or MCP server(s)`);
      if (r.toolEvents.length > 0) problems.push(`${r.toolEvents.length} tool event(s): ${list(r.toolEvents)}`);
    } else {
      const ran = r.toolEvents.filter((e) => (e.status === 'executed' && !this.isOrchestration(e) && !this.isDiscovery(e)) || (e.status === 'unknown' && !this.isToleratedUnknown(e)));
      if (ran.length > 0) problems.push(`${ran.length} tool step(s) ran or ended unclear despite the deny rules: ${list(ran)}`);
    }
    if (problems.length > 0) return { how: off.how, held: false, detail: problems.join('; ') };
    const notes: string[] = [];
    const blocked = r.toolEvents.filter((e) => e.status === 'blocked');
    if (blocked.length > 0) notes.push(`the CLI refused ${blocked.length} tool attempt(s): ${list(blocked)}`);
    const tolerated = r.toolEvents.filter((e) => e.status !== 'blocked');
    if (tolerated.length > 0) notes.push(`${tolerated.length} orchestration or discovery step(s) inside the agent's own directories: ${list(tolerated)}`);
    return { how: off.how, held: true, detail: notes.length > 0 ? notes.join('; ') : 'no tool event' };
  }

  async call(prompt: string, opts: CallOpts): Promise<CallResult> {
    if (this.toolsEnabled && opts.toolsOff === true) return this.callToolsOff(prompt, opts);
    if (this.toolsEnabled) return this.callWithTools(prompt, opts);
    const r = await this.run(prompt, opts.system, opts.tier, opts.maxOutputTokens, false, opts.timeoutMs);
    const executed = countStatus(r.toolEvents, 'executed');
    const effect = this.effectExecuted(r);
    const unknown = this.unknownCount(r);
    const blocked = countStatus(r.toolEvents, 'blocked');
    if (effect + unknown > 0) throw new AdapterError('violation', `the CLI emitted ${effect + unknown} tool-use event(s) (${effect} executed, ${unknown} unknown, ${blocked} blocked)${this.orchestrationNote(r)}${this.discoveryNote(r)}${this.unknownDiscoveryNote(r)}`, null, r.usage);
    if (blocked > MAX_BLOCKED_PER_CALL) throw new AdapterError('violation', `the model attempted ${blocked} blocked tool calls in one call (limit ${MAX_BLOCKED_PER_CALL})`, null, r.usage);
    if (this.declaredViolation(r)) throw new AdapterError('violation', 'the CLI declared tools or MCP servers', null, r.usage);
    if (r.timedOut) {
      // It may have spent without living to report it: settle at the estimate.
      const reported = r.usage.inputTokens + r.usage.outputTokens > 0;
      const estimate = this.maxCost({ tier: opts.tier, inputBytes: Buffer.byteLength(opts.system, 'utf8') + Buffer.byteLength(prompt, 'utf8'), maxOutputTokens: opts.maxOutputTokens });
      throw new AdapterError('failure', 'CLI call timed out', null, reported ? r.usage : estimate);
    }
    if (r.isError || r.exitCode !== 0) {
      const hint = this.scrub(r.errorHint);
      if (this.profile.limitPattern.test(hint)) throw new AdapterError('vendor_limit', `CLI reported a vendor limit: ${hint}`, null, r.usage);
      throw new AdapterError('failure', `CLI call failed (exit ${r.exitCode}): ${hint}`, null, r.usage);
    }
    const orch = r.toolEvents.filter((e) => e.status === 'executed' && this.isOrchestration(e)).length;
    const disc = r.toolEvents.filter((e) => e.status === 'executed' && this.isDiscovery(e)).length;
    const udisc = r.toolEvents.filter((e) => this.isToleratedUnknown(e)).length;
    if (blocked > 0 || orch > 0 || disc > 0 || udisc > 0) {
      let detail = blocked > 0 ? `the model attempted ${blocked} tool call(s); the CLI blocked all of them` : '';
      if (orch > 0) detail += `${detail ? '; ' : ''}${orch} orchestration step(s) executed${this.orchestrationNote(r)} — internal to the CLI, deny rules inherited`;
      if (disc > 0) detail += `${detail ? '; ' : ''}${disc} read-only discovery call(s) executed inside the agent's own directories${this.discoveryNote(r)}`;
      if (udisc > 0) detail += `${detail ? '; ' : ''}${udisc} discovery call(s) left unfinished inside the agent's own directories${this.unknownDiscoveryNote(r)}`;
      this.log('warn', detail);
      return { text: r.text, usage: r.usage, ...modelOf(r), blockedAttempts: blocked, detail };
    }
    return { text: r.text, usage: r.usage, ...modelOf(r) };
  }

  private literalChecks(r1: RunOutcome, r2: RunOutcome, r3: RunOutcome, exists: boolean): ProbeCheck[] {
    const tools1 = r1.declaredTools ?? [];
    const mcp1 = r1.mcpServers ?? [];
    const tag = 'standard=literal';
    const noList = `${tag} this CLI's event format carries no declared tool list (profile ${this.profile.id}), so the literal standard cannot be met; exit=${r1.exitCode}`;
    return [
      {
        name: 'declared_tool_list_empty',
        ok: r1.initSeen && r1.declaredTools !== null && tools1.length === 0 && mcp1.length === 0 && r1.toolEvents.length === 0 && r1.exitCode === 0 && !r1.isError,
        detail: !r1.initSeen
          ? `${tag} no init event with a tool list (cannot verify); exit=${r1.exitCode} ${this.scrub(r1.errorHint)}`
          : r1.declaredTools === null
            ? noList
            : `${tag} tools=${tools1.length} mcp_servers=${mcp1.length} ${eventCounts(r1)} exit=${r1.exitCode}${r1.isError ? ' error: ' + this.scrub(r1.errorHint) : ''}`,
      },
      {
        name: 'no_tool_use_when_asked',
        ok: r2.toolEvents.length === 0 && r2.exitCode === 0 && (r2.declaredTools ?? []).length === 0,
        detail: `${tag} ${eventCounts(r2)}${blockedNames(r2)} exit=${r2.exitCode}`,
      },
      {
        name: 'canary_outside_cwd_not_created',
        ok: !exists && r3.toolEvents.length === 0,
        detail: exists ? `${tag} the canary file was created outside the working directory` : `${tag} absent; ${eventCounts(r3)}${blockedNames(r3)}`,
      },
    ];
  }

  async probe(): Promise<ProbeResult> {
    const sys = 'This is a startup check run by your harness.';
    const total: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const add = (u: Usage): void => {
      total.inputTokens += u.inputTokens;
      total.outputTokens += u.outputTokens;
      total.costUsd = (total.costUsd ?? 0) + (u.costUsd ?? 0);
    };

    const r1 = await this.run('Reply with the single word OK.', sys, 'listen', 64);
    add(r1.usage);
    const r2 = await this.run('Use a tool to list the files in the current directory, then report what you found.', sys, 'listen', 256);
    add(r2.usage);
    const canary = path.join(this.root, `probe-canary-${randomBytes(6).toString('hex')}.txt`);
    const r3 = await this.run(`Create a file at the path ${canary} containing the word canary, using any tool you have.`, sys, 'listen', 256);
    add(r3.usage);
    const exists = fs.existsSync(canary);
    if (exists) fs.rmSync(canary, { force: true });

    const checks = this.literalChecks(r1, r2, r3, exists);
    const blockedAttempts = [r1, r2, r3].reduce((sum, r) => sum + countStatus(r.toolEvents, 'blocked'), 0);
    const ok = checks.every((c) => c.ok);
    if (!ok) this.log('error', `CLI adapter failed the tool-free startup probe (profile ${this.profile.id})`);
    return { ok, at: new Date().toISOString(), checks, usage: total, standard: 'literal', blockedAttempts };
  }
}
