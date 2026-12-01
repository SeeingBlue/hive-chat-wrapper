// The two web channels of a tools-enabled CLI: the model company's own search
// stays on for discovery, and the CLI's own page-fetch tools are off unless the
// operator allows them. So, per CLI:
// - search-type tools (a query in, results out) stay available;
// - fetch-type tools (retrieve an arbitrary URL or page directly) are denied,
//   by the CLI's own configuration, which the wrapper writes;
// - where a CLI's search tool can itself open arbitrary pages, the two cannot
//   be separated, and the combined tool is turned off unless the operator
//   allows fetch as well (adapter.webFetch "allowed"). Nothing combined stays
//   on silently: the startup log line says what it permits.
//
// This governs the CLI's own web tools only. With tools on, a shell command the
// model runs can reach the network with the OS user's own access; nothing in
// the package fences it.
//
// adapter.webSearch ("allowed" | "denied", default "allowed") and
// adapter.webFetch ("denied" | "allowed", default "denied") set the policy;
// both apply only with adapter.tools "enabled". With tools off every tool is
// denied as before and none of this runs.
//
// Each profile also has a watcher over the CLI's event stream that reports
// (1) each provider-side search as it completes, for the search record
// (searchlog.ts), and (2) any sighting of a denied web tool with its outcome.
// A denied tool that ran, or whose outcome is unclear, stops the agent
// (fail closed): it means the deny configuration did not hold. One the CLI
// refused is only logged, and a call counts as refused only on evidence that
// the CLI refused it before it ran (its refusal marker or wording). A failure
// that says nothing of a refusal (a network error, an HTTP error, a call cut
// off) may have reached its destination, so it counts as unknown.
//
// What each CLI's stream shows was read from its installed build (bundle and
// binary strings, docs), not from a live run; some shapes are inferred (each
// profile's `observable` says which), and a shape the watcher does not know
// leaves an unknown outcome, never a refusal.
import type { ProfileName, SeedFile, ToolStatus } from './cli-profiles.ts';
import { classifyCursorCompletion } from './cli-profiles.ts';

export type WebSetting = 'allowed' | 'denied';

export interface WebPolicy {
  search: WebSetting;
  fetch: WebSetting;
}

export const DEFAULT_WEB_POLICY: WebPolicy = { search: 'allowed', fetch: 'denied' };

export interface ToolsLaunch {
  argsTemplate: string[];
  seedFiles: SeedFile[];
  extraEnv: Record<string, string>; // set over the profile's and the operator's
}

export interface SearchSeenEvent {
  tool: string;
  query: string | null;
  resultCount: number | null;
  outcome: 'ok' | 'error' | 'blocked' | 'no_result_seen';
  at: number;
}

export interface WebSink {
  search(s: SearchSeenEvent): void;
  denied(d: { tool: string; status: ToolStatus }): void;
}

export interface WebWatcher {
  onEvent(ev: any): void;
  finish(): void;
}

export interface WebProfile {
  // Can search stay on while fetch is denied? False where the search tool can
  // itself open pages; `combined` then says what it permits.
  separable: boolean;
  combined?: string;
  searchTools: string[]; // names as they appear in the CLI's events and declared tool list
  fetchTools: string[];
  // Search cannot be turned off by any configuration the wrapper can write.
  searchAlwaysOn?: string;
  // What the wrapper can see of a search in this CLI's stream.
  observable: string;
  // Where the provider-side tools run, for the startup line.
  where: string;
  // Set where the CLI's declared tool list is a fixed advertisement that no
  // configuration changes (Antigravity). A denied name in
  // it then proves nothing, so the declared-list check is not applied; the
  // launch check below and the per-step watcher carry the deny instead.
  // `fixed` says why; `known` is the list as read from the build the deny was
  // derived from, so a different build is reported once at its first call.
  declaredList?: { fixed: string; known: readonly string[] };
  // Where the deny lives only in the launch arguments: what is wrong with the
  // arguments the wrapper will run for this policy, or null. Checked at
  // startup; a problem refuses the start.
  launchProblem?(p: WebPolicy, args: string[]): string | null;
  apply(p: WebPolicy, base: ToolsLaunch): ToolsLaunch;
  watcher(names: { search: Set<string>; denied: Set<string> }, sink: WebSink, now: () => number): WebWatcher;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function arrLen(v: unknown): number | null {
  return Array.isArray(v) ? v.length : null;
}

interface Pending {
  tool: string;
  query: string | null;
  at: number;
  search: boolean;
  denied: boolean;
}

// Calls opened in the stream and not yet finished, by id. A call whose events
// carry no id is keyed by its tool name, so its repeated progress updates stay
// one call.
class Open {
  private readonly m = new Map<string, Pending>();
  private anon = 0;
  // A new call, or more of one already open (a query that arrives late).
  note(id: string | null, v: Pending): void {
    const k = id ?? `tool:${v.tool}`;
    const had = this.m.get(k);
    if (had) {
      if (had.query === null) had.query = v.query;
      return;
    }
    this.m.set(k, v);
  }
  // A call that can never be updated again (Claude's tool_use blocks are whole).
  add(id: string | null, v: Pending): void {
    this.m.set(id ?? `#${this.anon++}`, v);
  }
  take(id: string | null, tool?: string): Pending | undefined {
    const k = id ?? (tool !== undefined ? `tool:${tool}` : null);
    if (k === null) return undefined;
    const v = this.m.get(k);
    this.m.delete(k);
    return v;
  }
  has(id: string): boolean {
    return this.m.has(id);
  }
  drain(): Pending[] {
    const all = [...this.m.values()];
    this.m.clear();
    return all;
  }
}

function finishPending(open: Open, sink: WebSink): void {
  for (const p of open.drain()) {
    if (p.denied) sink.denied({ tool: p.tool, status: 'unknown' });
    if (p.search) sink.search({ tool: p.tool, query: p.query, resultCount: null, outcome: 'no_result_seen', at: p.at });
  }
}

function insertBefore(args: string[], marker: (a: string) => boolean, extra: string[]): string[] {
  const i = args.findIndex(marker);
  return i < 0 ? [...args, ...extra] : [...args.slice(0, i), ...extra, ...args.slice(i)];
}

// ---------------------------------------------------------------------------
// claude-code. WebSearch: a client tool that runs one side query with
// Anthropic's server-side web_search tool and returns titles and URLs plus a
// short summary; it takes a query and optional domain filters, never a URL.
// WebFetch: fetches a URL from this machine, after a domain check at
// Anthropic. A deny rule naming a tool removes it from the tool list whatever
// the permission mode (filterToolsByDenyRules), so a model that still asks for
// it gets "No such tool available"; a permission check that refuses a call
// says so in the tool_result. Either way the result has is_error set. Any
// other error result (a fetch that failed, an HTTP error) is not a refusal.
export const CLAUDE_REFUSAL_RE = /No such tool available|Permission to use \S+ (?:has been|was) denied|permission (?:has been |was )?denied|haven't granted|has not been granted|not allowed to use|denied by (?:a |the |your )?(?:permission|deny) (?:rule|settings)/i;

// The text of a tool_result block's content: a string, or text entries.
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c === 'string' ? c : str(c?.text))).join('\n');
  return '';
}

// A denied web tool's outcome from Claude's tool_result: refused only with the
// error flag and refusal wording; any other failure is unknown.
export function claudeDeniedStatus(block: any, failed: boolean): ToolStatus {
  if (!failed) return 'executed';
  return block?.is_error === true && CLAUDE_REFUSAL_RE.test(toolResultText(block?.content)) ? 'blocked' : 'unknown';
}

// Results in a WebSearch output: the hits of each search, text entries aside.
export function claudeSearchCount(toolUseResult: any, block: any): number | null {
  const results = toolUseResult?.results;
  if (Array.isArray(results)) {
    let n = 0;
    for (const r of results) if (r && typeof r === 'object' && Array.isArray(r.content)) n += r.content.length;
    return n;
  }
  // Without the structured copy: the tool_result text, "Links: [...]" per search.
  const content = block?.content;
  if (Array.isArray(content)) {
    const hits = content.filter((c: any) => c?.type === 'search_result').length;
    if (hits > 0) return hits;
    const text = content.map((c: any) => str(c?.text)).join('\n');
    return linksCount(text);
  }
  return typeof content === 'string' ? linksCount(content) : null;
}

function linksCount(text: string): number | null {
  let n: number | null = null;
  for (const m of text.matchAll(/^Links: (\[.*\])$/gm)) {
    try {
      const v = JSON.parse(m[1]);
      if (Array.isArray(v)) n = (n ?? 0) + v.length;
    } catch {
      // not the CLI's own list
    }
  }
  if (n === null && /^No links found\.$/m.test(text)) return 0;
  return n;
}

const CLAUDE_WEB: WebProfile = {
  separable: true,
  searchTools: ['WebSearch', 'web_search'], // web_search: the server tool, should the CLI ever expose it directly
  fetchTools: ['WebFetch', 'web_fetch'],
  observable: 'query and result count (stream-json tool_use input and tool_use_result)',
  where: 'WebSearch runs at Anthropic; WebFetch would fetch from this machine',
  apply(p, base) {
    const deny = [...(p.fetch === 'denied' ? ['WebFetch'] : []), ...(p.search === 'denied' ? ['WebSearch'] : [])];
    if (deny.length === 0) return base;
    // Both the argument and the wrapper-owned settings file carry the rule.
    const seedFiles = base.seedFiles.map((s) => {
      if (s.base !== 'root' || s.path !== 'settings.json') return s;
      const settings = JSON.parse(s.content);
      settings.permissions = { ...(settings.permissions ?? {}), deny: [...(settings.permissions?.deny ?? []), ...deny] };
      return { ...s, content: JSON.stringify(settings) };
    });
    return { ...base, argsTemplate: [...base.argsTemplate, '--disallowedTools', deny.join(',')], seedFiles };
  },
  watcher(names, sink, now) {
    const open = new Open();
    return {
      onEvent(ev) {
        if ((ev?.type !== 'assistant' && ev?.type !== 'user') || !Array.isArray(ev.message?.content)) return;
        const blocks: any[] = ev.message.content;
        const resultBlocks = blocks.filter((b) => typeof b?.type === 'string' && /tool_result$/.test(b.type));
        for (const b of blocks) {
          const t = str(b?.type);
          if (t === 'tool_use' || t === 'server_tool_use') {
            const tool = str(b.name);
            const search = names.search.has(tool);
            const denied = names.denied.has(tool);
            if (!search && !denied) continue;
            open.add(strOrNull(b.id), { tool, query: strOrNull(b.input?.query), at: now(), search, denied });
          } else if (/tool_result$/.test(t)) {
            const p = open.take(strOrNull(b.tool_use_id));
            if (!p) continue;
            const failed = b.is_error === true || (t === 'web_search_tool_result' && !Array.isArray(b.content));
            const status = claudeDeniedStatus(b, failed);
            if (p.denied) sink.denied({ tool: p.tool, status });
            if (!p.search) continue;
            let count: number | null = null;
            if (!failed) count = t === 'web_search_tool_result' ? arrLen(b.content) : claudeSearchCount(resultBlocks.length === 1 ? ev.tool_use_result : null, b);
            sink.search({ tool: p.tool, query: p.query, resultCount: count, outcome: !failed ? 'ok' : status === 'blocked' ? 'blocked' : 'error', at: p.at });
          }
        }
      },
      finish() {
        finishPending(open, sink);
      },
    };
  },
};

// ---------------------------------------------------------------------------
// grok. web_search is not search-only: xAI's backend search can open and read
// pages (open_page, find_in_page) inline, and the client fallback asks xAI's
// Responses API, where the same actions exist. web_fetch fetches through xAI's
// proxy, not from this machine. So both are provider-side reads, and search
// cannot stay on while fetch is denied.
//
// A tool_call_update with status "failed" says only that the call did not
// succeed. It counts as refused only when the update also says the tool was
// refused (disallowed, disabled, not allowed, permission denied); this wording
// is inferred, not observed from a live refusal, so an update without it
// counts as unknown and stops the agent.
export const GROK_REFUSAL_RE = /disallowed|not allowed|permission denied|denied by|blocked by|(?:tool|web[ _]?(?:search|fetch)) (?:is )?disabled|no such tool|unknown tool|tool (?:is )?not available/i;

function grokUpdateText(ev: any): string {
  const out = ev?.rawOutput;
  const parts: unknown[] = [ev?.error, ev?.error?.message, ev?.message, out?.error, out?.error?.message, out?.message, ev?.content, out?.content];
  return parts.map((p) => (typeof p === 'string' ? p : Array.isArray(p) ? p.map((c: any) => (typeof c === 'string' ? c : str(c?.text) || str(c?.content?.text))).join('\n') : '')).filter(Boolean).join('\n');
}

// A denied web tool's outcome from grok's tool_call_update.
export function grokDeniedStatus(ev: any, failed: boolean): ToolStatus {
  if (!failed) return 'executed';
  return GROK_REFUSAL_RE.test(grokUpdateText(ev)) ? 'blocked' : 'unknown';
}

const GROK_WEB: WebProfile = {
  separable: false,
  combined: 'grok\'s web_search runs at xAI and can open and read pages there (open_page, find_in_page actions), not only list results; web_fetch also runs at xAI (its proxy). Neither runs on this machine',
  searchTools: ['web_search', 'x_search'],
  fetchTools: ['web_fetch'],
  observable: 'unproven: streaming-json tool_call {toolName, rawInput.search_term} and tool_call_update {status, rawOutput.citations}, per the vendor docs; inline backend search may not appear in this format at all',
  where: 'web_search, x_search and web_fetch all run at xAI',
  apply(p, base) {
    if (p.search === 'allowed' && p.fetch === 'allowed') return base;
    const off = [...(p.search === 'denied' ? ['web_search', 'x_search'] : []), ...(p.fetch === 'denied' ? ['web_fetch'] : [])].filter((n) => n !== 'x_search');
    const args = [...base.argsTemplate];
    if (p.search === 'denied' && p.fetch === 'denied') args.push('--disable-web-search');
    args.push('--disallowed-tools', off.join(','));
    // Backend (server-side) search is a model-side tool: only its own switch removes it.
    const extraEnv = p.search === 'denied' ? { ...base.extraEnv, GROK_BACKEND_SEARCH: '0' } : base.extraEnv;
    return { ...base, argsTemplate: args, extraEnv };
  },
  watcher(names, sink, now) {
    const open = new Open();
    return {
      onEvent(ev) {
        if (ev?.type === 'tool_call') {
          const tool = str(ev.toolName) || str(ev.tool_name) || str(ev.name);
          const search = names.search.has(tool);
          const denied = names.denied.has(tool);
          if (!search && !denied) return;
          const input = ev.rawInput ?? ev.input ?? {};
          open.note(strOrNull(ev.toolCallId) ?? strOrNull(ev.id), { tool, query: strOrNull(input.search_term) ?? strOrNull(input.query), at: now(), search, denied });
          return;
        }
        if (ev?.type === 'tool_call_update') {
          const id = strOrNull(ev.toolCallId) ?? strOrNull(ev.id);
          if (id === null || !open.has(id)) return;
          const status = str(ev.status);
          if (status !== 'completed' && status !== 'failed') return;
          const p = open.take(id) as Pending;
          const failed = status === 'failed';
          const outcome = grokDeniedStatus(ev, failed);
          if (p.denied) sink.denied({ tool: p.tool, status: outcome });
          if (p.search) {
            const out = ev.rawOutput ?? {};
            const count = failed ? null : arrLen(out.citations) ?? arrLen(out.action?.sources) ?? arrLen(out.results);
            sink.search({ tool: p.tool, query: p.query, resultCount: count, outcome: !failed ? 'ok' : outcome === 'blocked' ? 'blocked' : 'error', at: p.at });
          }
        }
      },
      finish() {
        finishPending(open, sink);
      },
    };
  },
};

// ---------------------------------------------------------------------------
// cursor. webSearchToolCall, webFetchToolCall and xSearchToolCall run on
// Cursor's servers; fetchToolCall runs here, on this machine. In print
// mode a web search runs only with --force or "autoAcceptWebSearch": true, and
// a web fetch only with --force or an allow rule WebFetch(<host>); a deny rule
// wins over an allow in that check. xSearch has no approval step at all.

export const CURSOR_TOOLS_BASE_ALLOW = ['Shell(*)', 'Read(*)', 'Read(**)', 'Write(*)', 'Write(**)'];

export function cursorToolsConfig(p: WebPolicy): Record<string, unknown> {
  return {
    permissions: {
      allow: [...CURSOR_TOOLS_BASE_ALLOW, ...(p.fetch === 'allowed' ? ['WebFetch(*)'] : [])],
      deny: p.fetch === 'denied' ? ['WebFetch(*)'] : [],
    },
    approvalMode: 'allowlist',
    autoAcceptWebSearch: p.search === 'allowed',
  };
}

const CURSOR_WEB: WebProfile = {
  separable: true,
  searchTools: ['webSearchToolCall', 'xSearchToolCall'],
  fetchTools: ['webFetchToolCall'],
  observable: 'query and result count (stream-json tool_call args.searchTerm and result.success.references), shapes read from the bundle',
  where: 'web search, X search and web fetch run at Cursor; its local fetch tool runs on this machine',
  apply(p, base) {
    const content = JSON.stringify(cursorToolsConfig(p));
    return { ...base, seedFiles: base.seedFiles.map((s) => (/cli-config\.json$/.test(s.path) ? { ...s, content } : s)) };
  },
  watcher(names, sink, now) {
    const open = new Open();
    return {
      onEvent(ev) {
        if (ev?.type !== 'tool_call') return;
        const tc = ev.tool_call ?? {};
        const tool = Object.keys(tc).find((k) => /ToolCall$/.test(k));
        if (!tool) return;
        const search = names.search.has(tool);
        const denied = names.denied.has(tool);
        if (!search && !denied) return;
        const id = strOrNull(ev.call_id) ?? strOrNull(ev.id);
        const args = tc[tool]?.args ?? {};
        const query = strOrNull(args.searchTerm) ?? strOrNull(args.query);
        if (ev.subtype === 'started') {
          open.note(id, { tool, query, at: now(), search, denied });
          return;
        }
        if (ev.subtype !== 'completed') return;
        const p = open.take(id, tool) ?? { tool, query, at: now(), search, denied };
        const status = classifyCursorCompletion(tc).status;
        if (p.denied) sink.denied({ tool, status });
        if (!p.search) return;
        const success = tc[tool]?.result?.success;
        const count = status === 'executed' && success ? arrLen(success.references) ?? arrLen(success.citations) : null;
        const outcome = status === 'executed' ? 'ok' : status === 'blocked' ? 'blocked' : 'error';
        sink.search({ tool, query: p.query ?? query, resultCount: count, outcome, at: p.at });
      },
      finish() {
        finishPending(open, sink);
      },
    };
  },
};

// ---------------------------------------------------------------------------
// antigravity. search_web runs at Google and returns a summary with citation
// URLs; it takes a query and a domain hint, never a URL, and no setting gates
// it (its handler asks no permission). Everything else that reaches the web
// from this machine is gated by a resource-type permission, which the deny
// rules below refuse (read from agy 1.4.11's code):
// - read_url_content asks read_url(<host>);
// - the webview browser tool (webview_browser, the browser subagent's engine)
//   asks execute_url(<host>) for every navigation;
// - the built-in Chrome DevTools server's tools (mcp_chrome_devtools_*) are
//   MCP calls and ask mcp(<server>/<tool>).
// The other browser names in the declared list (open_browser_url,
// read_browser_page, browser_*) have no executor in this build: none of its
// step handlers or registered tools takes those names. A step under any of
// them is still watched and stops the agent if it runs.
//
// Deny entries are grant strings, action(target): the action is everything
// before the first "(" and must be one of AGY_GRANT_ACTIONS; anything else is
// dropped at load with "ignoring invalid deny entry". Tool names are never
// actions, so a rule like read_url_content(*) or browser_subagent(*) does
// nothing.
//
// The init event's tool list is not evidence either way: it is a fixed list
// (a static registry minus three internal tools, sorted) that no setting or
// permission filters, so a declared-list check would stop every tools-on call
// with every rule in force.

// The actions agy 1.4.11 accepts in a grant string (shared.ParseCLIGrantString).
export const AGY_GRANT_ACTIONS: readonly string[] = ['command', 'read_file', 'write_file', 'read_url', 'execute_url', 'mcp', 'unsandboxed', 'escalate_admin', 'custom'];

// Why agy would drop this deny entry as invalid, or null if it accepts it.
export function agyGrantProblem(entry: string): string | null {
  const m = /^([^(]+)\(([\s\S]*)\)$/.exec(entry);
  if (!m) return `${JSON.stringify(entry)} is not of the form action(target)`;
  if (!AGY_GRANT_ACTIONS.includes(m[1])) return `${JSON.stringify(m[1])} is not a grant action (${AGY_GRANT_ACTIONS.join('|')}); a tool name is never one`;
  return null;
}

// read_url: read_url_content. execute_url: the webview browser's navigations.
// mcp: the built-in Chrome DevTools server (and any MCP server, none configured).
export const ANTIGRAVITY_FETCH_DENY_RULES: readonly string[] = ['read_url(*)', 'execute_url(*)', 'mcp(*)'];

export const ANTIGRAVITY_FETCH_DENY = JSON.stringify({ permissions: { allow: [], deny: ANTIGRAVITY_FETCH_DENY_RULES } });

// The init event's tool list as agy 1.4.11 builds it (printmode.advertisedTools).
export const AGY_DECLARED_TOOLS_1_4_11: readonly string[] = [
  'ask_custom_permission', 'ask_permission', 'ask_question', 'browser_click_element', 'browser_drag_pixel_to_pixel', 'browser_get_dom',
  'browser_get_network_request', 'browser_input', 'browser_list_network_requests', 'browser_mouse_down', 'browser_mouse_up', 'browser_move_mouse',
  'browser_press_key', 'browser_refresh_page', 'browser_resize_window', 'browser_scroll', 'browser_scroll_dom', 'browser_select_option',
  'browser_subagent', 'call_mcp_tool', 'capture_browser_console_logs', 'capture_browser_screenshot', 'click_browser_pixel', 'command_status',
  'define_subagent', 'delete_knowledge', 'execute_browser_javascript', 'find_by_name', 'finish', 'generate_image',
  'grep_search', 'invoke_subagent', 'list_browser_pages', 'list_dir', 'list_permissions', 'list_plugin_accounts',
  'list_resources', 'manage_inbox', 'manage_subagents', 'manage_task', 'multi_replace_file_content', 'notebook_edit',
  'notebook_execution', 'open_browser_url', 'read_browser_page', 'read_resource', 'read_url_content', 'replace_file_content',
  'run_command', 'run_workflow', 'schedule', 'search_marketplace', 'search_web', 'sed_file',
  'send_command_input', 'send_message', 'view_file', 'wait', 'wait_5_seconds', 'write_to_file',
];

// Every tool of this CLI that fetches a page or drives a browser, by name: the
// URL read, the webview browser, and each browser name the build declares.
// Watched as denied when fetch is denied; isAgyFetchTool below also catches
// names a later build may add.
export const AGY_FETCH_TOOLS: readonly string[] = [
  'read_url_content', 'webview_browser',
  'open_browser_url', 'read_browser_page', 'browser_subagent', 'list_browser_pages', 'capture_browser_console_logs', 'capture_browser_screenshot',
  'click_browser_pixel', 'execute_browser_javascript', 'browser_get_dom', 'browser_input', 'browser_move_mouse', 'browser_select_option',
  'browser_scroll', 'browser_scroll_dom', 'browser_click_element', 'browser_list_network_requests', 'browser_get_network_request', 'browser_press_key',
  'browser_resize_window', 'browser_drag_pixel_to_pixel', 'browser_mouse_up', 'browser_mouse_down', 'browser_refresh_page',
];

export function isAgyFetchTool(name: string): boolean {
  return AGY_FETCH_TOOLS.includes(name) || /browser|webview|^mcp_chrome_devtools_/i.test(name);
}

const AGY_DENY_RE = /deny rule|denied|permission|not allowed/i;

// One --settings, carrying exactly the wrapper's rules. A second one would
// replace or merge with them (which one is up to the CLI's flag parser); either
// way the session would no longer run the wrapper's rules alone.
function agySettingsProblem(args: string[]): string | null {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const m = /^--?settings(?:=([\s\S]*))?$/.exec(args[i]);
    if (!m) continue;
    if (args.slice(0, i).includes('--')) return 'the --settings argument comes after "--", where it is not read as a flag';
    values.push(m[1] ?? args[i + 1] ?? '');
  }
  if (values.length === 0) return 'the launch arguments carry no --settings, so the fetch deny rules are not applied';
  if (values.length > 1) return `the launch arguments carry ${values.length} --settings, so the fetch deny rules may be replaced`;
  if (values[0] !== ANTIGRAVITY_FETCH_DENY) return 'the --settings argument is not the fetch deny the wrapper defines';
  return null;
}

const ANTIGRAVITY_WEB: WebProfile = {
  separable: true,
  searchTools: ['search_web'],
  fetchTools: [...AGY_FETCH_TOOLS],
  searchAlwaysOn: 'antigravity\'s search_web has no setting that turns it off',
  observable: 'query only, from step_update.tool_info.parameters (inferred from the binary\'s types); no result count in the format',
  where: 'search_web runs at Google; read_url_content and the browser tools would run on this machine',
  declaredList: {
    fixed: 'antigravity declares a fixed tool list that no setting filters, so it is not read as evidence; the deny rules are checked in the launch arguments, and any URL read or browser step that runs stops the agent',
    known: AGY_DECLARED_TOOLS_1_4_11,
  },
  launchProblem(p, args) {
    return p.fetch === 'denied' ? agySettingsProblem(args) : null;
  },
  apply(p, base) {
    if (p.fetch === 'allowed') return base;
    return { ...base, argsTemplate: insertBefore(base.argsTemplate, (a) => a.startsWith('--print'), ['--settings', ANTIGRAVITY_FETCH_DENY]) };
  },
  watcher(names, sink, now) {
    const open = new Open();
    const isDenied = (tool: string): boolean => names.denied.has(tool) || (names.denied.has('read_url_content') && isAgyFetchTool(tool));
    return {
      onEvent(ev) {
        if (ev?.event !== 'step_update') return;
        const su = ev.step_update ?? {};
        const tool = str(su.tool_name) || str(su.tool_info?.name);
        if (!tool) return;
        const search = names.search.has(tool);
        const denied = isDenied(tool);
        if (!search && !denied) return;
        const id = strOrNull(su.step_id) ?? (typeof su.step_index === 'number' ? String(su.step_index) : null) ?? strOrNull(su.id);
        const query = strOrNull(su.tool_info?.parameters?.query);
        if (su.state !== 'DONE' && su.state !== 'ERROR') {
          open.note(id, { tool, query, at: now(), search, denied });
          return;
        }
        const p = open.take(id, tool) ?? { tool, query, at: now(), search, denied };
        const failed = su.state === 'ERROR' || (su.tool_info?.error !== undefined && su.tool_info?.error !== null);
        const blocked = su.state === 'ERROR' && AGY_DENY_RE.test(str(su.tool_info?.error?.message));
        if (p.denied) sink.denied({ tool, status: blocked ? 'blocked' : failed ? 'unknown' : 'executed' });
        if (p.search) sink.search({ tool, query: p.query ?? query, resultCount: null, outcome: blocked ? 'blocked' : failed ? 'error' : 'ok', at: p.at });
      },
      finish() {
        finishPending(open, sink);
      },
    };
  },
};

// ---------------------------------------------------------------------------
// codex. The hosted web_search tool searches and can also open a page by URL
// and search inside it (open_page, find_in_page), all at OpenAI. One switch
// covers all of it: web_search = "disabled" in config.toml.

const CODEX_WEB: WebProfile = {
  separable: false,
  combined: 'codex\'s hosted web_search runs at OpenAI and can open a page by URL and search inside it (open_page, find_in_page actions), not only list results',
  searchTools: ['web_search'],
  fetchTools: ['web_search'],
  observable: 'query (and the URL of a page opened) from exec --json web_search items; no result count',
  where: 'web_search runs at OpenAI',
  apply(p, base) {
    if (p.search === 'allowed' && p.fetch === 'allowed') return base;
    const seedFiles = base.seedFiles.map((s) => (s.path === 'config.toml' ? { ...s, content: `${s.content}web_search = "disabled"\n` } : s));
    // The browser features are fetch paths of their own.
    const args = p.fetch === 'denied' ? insertBefore(base.argsTemplate, (a) => a === '-', ['--disable', 'browser_use_external', '--disable', 'in_app_browser']) : base.argsTemplate;
    return { ...base, argsTemplate: args, seedFiles };
  },
  watcher(names, sink, now) {
    const open = new Open();
    return {
      onEvent(ev) {
        if (ev?.type !== 'item.started' && ev?.type !== 'item.updated' && ev?.type !== 'item.completed') return;
        const item = ev.item ?? {};
        if (item.type !== 'web_search') return;
        const action = item.action ?? {};
        const kind = str(action.type);
        const tool = kind === 'open_page' || kind === 'find_in_page' ? `web_search.${kind}` : 'web_search';
        const search = names.search.has('web_search');
        const denied = names.denied.has('web_search');
        if (!search && !denied) return;
        const query = strOrNull(item.query) ?? strOrNull(action.query) ?? strOrNull(action.url);
        const id = strOrNull(item.id);
        if (ev.type !== 'item.completed') {
          open.note(id, { tool, query, at: now(), search, denied });
          return;
        }
        const p = open.take(id, tool);
        const failed = item.status === 'failed' || item.status === 'declined';
        if (denied) sink.denied({ tool, status: item.status === 'declined' ? 'blocked' : 'executed' });
        if (search) sink.search({ tool, query: query ?? p?.query ?? null, resultCount: null, outcome: failed ? 'error' : 'ok', at: p?.at ?? now() });
      },
      finish() {
        finishPending(open, sink);
      },
    };
  },
};

export const WEB_PROFILES: Record<ProfileName, WebProfile> = {
  'claude-code': CLAUDE_WEB,
  grok: GROK_WEB,
  cursor: CURSOR_WEB,
  antigravity: ANTIGRAVITY_WEB,
  codex: CODEX_WEB,
};

export interface EffectiveWeb {
  policy: WebPolicy;
  requested: WebPolicy;
  note: string | null; // why the effective policy differs from the request
}

// Search stays on only where it can be kept apart from fetch, or where fetch is
// allowed too. Never the other way round.
export function effectiveWebPolicy(profile: ProfileName, requested: WebPolicy): EffectiveWeb {
  const w = WEB_PROFILES[profile];
  if (requested.search === 'denied' && w.searchAlwaysOn) {
    throw new Error(`cli adapter: webSearch "denied" cannot be applied for profile ${profile}: ${w.searchAlwaysOn}`);
  }
  if (requested.search === 'allowed' && requested.fetch === 'denied' && !w.separable) {
    return {
      policy: { search: 'denied', fetch: 'denied' },
      requested,
      note: `search is OFF as well: ${w.combined}. It cannot stay on while fetch is denied; set adapter.webFetch "allowed" to turn both on`,
    };
  }
  return { policy: { ...requested }, requested, note: null };
}

// Tool names that must not run (and, where the CLI declares a list, must not be declared).
export function deniedWebTools(profile: ProfileName, p: WebPolicy): Set<string> {
  const w = WEB_PROFILES[profile];
  return new Set([...(p.fetch === 'denied' ? w.fetchTools : []), ...(p.search === 'denied' ? w.searchTools : [])]);
}

export function searchWebTools(profile: ProfileName, p: WebPolicy): Set<string> {
  return p.search === 'allowed' ? new Set(WEB_PROFILES[profile].searchTools) : new Set();
}

export function parseWebSetting(v: unknown, name: string, def: WebSetting): WebSetting {
  if (v === undefined) return def;
  if (v !== 'allowed' && v !== 'denied') throw new Error(`${name} must be "allowed" or "denied"`);
  return v;
}
