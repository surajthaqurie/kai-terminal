// Fake Tauri backend for website screenshots. Sample data only: no real accounts,
// paths or people. Loaded with Playwright's addInitScript before the app boots.
(() => {
  const log = (window.__cmds = []);
  const callbacks = new Map();
  const listeners = new Map();
  let nextId = 1;
  const emit = (event, payload) => {
    for (const h of listeners.get(event) || []) {
      const cb = callbacks.get(h);
      if (cb) cb({ event, id: h, payload });
    }
  };
  window.__emit = emit;
  window.__ptys = [];
  window.__sizes = {};
  let pty = 0;

  const NOW = new Date('2026-12-17T09:45:00Z').getTime();
  const ago = (min) => new Date(NOW - min * 60000).toISOString();
  const usage = (input, output, runs, cost) => ({ input, output, cacheRead: input * 3, cacheWrite: Math.round(input / 4), runs, costUsd: cost });

  // ---- AI CLIs ----
  const cli = (id, name, available, version, extra = {}) => ({
    id, name, available, version, path: available ? `C:\\Users\\sam\\AppData\\Roaming\\npm\\${id}.cmd` : null,
    install_guidance: '', diagnostic: available ? 'Ready' : 'Not installed', state: available ? 'ready' : 'not_found',
    kai_wired: available, ...extra,
  });
  const AI_CLIS = [
    cli('claude', 'Claude Code', true, '2.0.58', { auth_status: 'Signed in' }),
    cli('codex', 'Codex CLI', true, '0.64.0', { auth_status: 'Signed in' }),
    cli('opencode', 'OpenCode', true, '1.0.119'),
    cli('gemini', 'Gemini CLI', true, '0.18.4', { kai_wired: false }),
    cli('copilot', 'GitHub Copilot CLI', false, null),
    cli('aider', 'Aider', false, null),
  ];

  // ---- Integrations (Azure DevOps, Microsoft Teams) ----
  const binding = {
    account: 'azure-devops:contoso', provider: 'azure-devops', project: 'Payments', repo: 'web-app',
    boundAt: '2026-11-18T10:00:00Z',
    rules: { mergeBranch: 'develop', branchPattern: '^(feature|bugfix)/\\d+-[a-z0-9-]+$' },
  };
  const integrationStatus = {
    provider: { id: 'azure-devops', label: 'Azure DevOps' },
    accounts: [{ id: 'azure-devops:contoso', provider: 'azure-devops', org: 'contoso', baseUrl: 'https://dev.azure.com/contoso', authMethod: 'oauth', user: 'Sam Rivera', hasCredential: true, usedByThisProject: true }],
    project: { dir: 'C:\\dev\\web-app', state: 'ready', binding, detected: { org: 'contoso', project: 'Payments', repo: 'web-app', baseUrl: 'https://dev.azure.com/contoso' }, otherProvider: null },
    azCli: true,
    oauth: { available: true, source: 'build' },
  };
  const teams = { configured: true, account: { id: 'u1', name: 'Sam Rivera', email: 'sam@contoso.example', signedInAt: '2026-11-20T09:00:00Z' }, channelHistory: true, storedIn: 'os' };
  const integrationRpc = (req) => {
    switch (req.op) {
      case 'status': return { status: integrationStatus };
      case 'teams_status': case 'teams_login': case 'teams_logout': case 'teams_set_client_id': return { teams };
      case 'teams_verify': return { access: { user: { name: 'Sam Rivera' }, teams: 4, chats: 12, channelHistory: true } };
      case 'set_rules': case 'bind': return { binding };
      case 'verify': return { user: { name: 'Sam Rivera', email: 'sam@contoso.example' } };
      case 'projects': return { projects: [{ name: 'Payments' }, { name: 'Storefront' }] };
      case 'repos': return { repos: [{ name: 'web-app', defaultBranch: 'main' }, { name: 'payments-api', defaultBranch: 'main' }] };
      default: return { done: true };
    }
  };

  // ---- Shared Agent ----
  const grants = { agents: { claude: true, opencode: true }, models: { claude: 'sonnet' }, maxMinutes: 30, terminal: true };
  const share = {
    enabled: true,
    port: 47615,
    listening: { port: 47615, urls: ['http://192.168.1.24:47615'], addresses: [{ url: 'http://192.168.1.24:47615', adapter: 'Wi-Fi', virtual: false }] },
    publicUrl: null,
    agents: [
      { id: 'claude', name: 'Claude Code', available: true, version: '2.0.58', error: '', enabled: true, model: 'sonnet' },
      { id: 'opencode', name: 'OpenCode', available: true, version: '1.0.119', error: '', enabled: true },
    ],
    otherClis: [],
    invites: [{ id: 'inv1', createdAt: ago(3), expiresInSeconds: 720 }],
    devices: [{
      id: 'dev1', name: "Priya's laptop", pcName: 'PRIYA-XPS', address: '192.168.1.31', state: 'connected', lastSeen: ago(1),
      usage: usage(182400, 41200, 14, 1.84), activeRunId: 'run1', grants,
      today: { claude: { tokens: 38200, lastHour: 9100 } },
      requests: [],
      messages: [
        { id: 'm1', from: 'pc', text: 'Can I use Claude for the refund tests?', at: ago(12) },
        { id: 'm2', from: 'host', text: 'Sure, Sonnet is on for you.', at: ago(11) },
      ],
    }],
    runs: [{ id: 'run1', deviceName: "Priya's laptop", agent: 'claude', startedAt: ago(2) }],
    safetyCode: 'K7QF-2M9D-XR4T',
  };
  const hosts = [{
    id: 'host1', name: 'Build PC', hostName: 'BUILD-01', address: '192.168.1.40', internet: false, connectedAt: ago(240),
    connected: true, active: true, online: true, latencyMs: 4, checkedAt: ago(0),
    agents: [{ id: 'claude', name: 'Claude Code', available: true, model: 'opus' }, { id: 'opencode', name: 'OpenCode', available: true }],
    usage: usage(96400, 22800, 7, 0.97), safetyCode: 'P3LM-8VQA-6TZC', terminal: false, terminalAllowed: true, requests: [],
    messages: [
      { id: 'h1', from: 'host', text: 'Build PC is free, the nightly run finished.', at: ago(30) },
      { id: 'h2', from: 'pc', text: 'Thanks! Using it for the checkout review.', at: ago(28) },
    ],
  }];
  const history = {
    deviceId: 'dev1', usage: share.devices[0].usage, byAgent: { claude: usage(160100, 36900, 11, 1.62), opencode: usage(22300, 4300, 3, 0.22) },
    lastUsedAt: ago(2),
    tasks: [
      { id: 't1', agent: 'claude', model: 'sonnet', title: 'Add tests for partial refunds', status: 'completed', startedAt: ago(48), endedAt: ago(44), durationS: 236, tokens: { input: 21400, output: 5200, cacheRead: 61000, cacheWrite: 4000 }, costUsd: 0.21, error: null },
      { id: 't2', agent: 'claude', model: 'sonnet', title: 'Explain the retry backoff in checkout', status: 'completed', startedAt: ago(95), endedAt: ago(93), durationS: 104, tokens: { input: 9800, output: 2100, cacheRead: 30000, cacheWrite: 1800 }, costUsd: 0.08, error: null },
    ],
  };
  const sharedRpc = (req) => {
    switch (req.op) {
      case 'share_status': case 'share_set': case 'share_agent': case 'share_agent_model': case 'share_public_url':
      case 'invite_cancel': case 'device_rename': case 'device_grants': case 'device_request': case 'device_message': case 'run_stop':
        return { share };
      case 'invite_create': return { share, invite: { id: 'inv2', link: 'kai://join/192.168.1.24:47615/0f3c9a7e', expiresInSeconds: 900 } };
      case 'hosts_list': case 'host_connect': case 'host_rename': case 'host_terminal': case 'host_message': case 'host_messages':
        return { hosts };
      case 'device_history': return { history };
      case 'firewall_status': case 'firewall_allow': return { firewall: { supported: true, port: 47615, allowed: true, message: 'Allowed on private networks' } };
      case 'port_check': return { port: { port: req.port, available: true, ours: true, message: '' } };
      case 'chat_send': return { chatId: req.chatId };
      default: return {};
    }
  };

  // ---- Git ----
  const gitChanges = {
    repo_root: 'C:\\dev\\web-app', branch: 'feature/4182-checkout-retry', clean: false,
    working_tree: [
      { path: 'src/checkout/retry.ts', status: 'M', staged: false, old_path: null, additions: 18, deletions: 4 },
      { path: 'src/components/CheckoutButton.tsx', status: 'M', staged: false, old_path: null, additions: 6, deletions: 2 },
    ],
    staged: [{ path: 'src/api/client.ts', status: 'M', staged: true, old_path: null, additions: 3, deletions: 1 }],
    untracked: [{ path: 'src/checkout/retry.test.ts', status: '?', staged: false, old_path: null, additions: 42, deletions: 0 }],
    total_changes: 4,
  };
  const DIFF = [
    'diff --git a/src/checkout/retry.ts b/src/checkout/retry.ts',
    '--- a/src/checkout/retry.ts',
    '+++ b/src/checkout/retry.ts',
    '@@ -1,12 +1,26 @@',
    ' import { request } from "../api/client";',
    '-export interface RetryOptions { attempts: number; baseDelayMs: number }',
    '+export interface RetryOptions {',
    '+  attempts: number;',
    '+  baseDelayMs: number;',
    '+  /** Only retry errors worth retrying: timeouts and 5xx. */',
    '+  shouldRetry?: (error: unknown) => boolean;',
    '+}',
    '+',
    '+const isTransient = (e: unknown) =>',
    '+  typeof e === "object" && e !== null && "status" in e && (e as { status: number }).status >= 500;',
    ' ',
    ' export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {',
    '   let last: unknown;',
    '   for (let i = 0; i < opts.attempts; i++) {',
    '-    try { return await fn(); } catch (e) { last = e; await sleep(opts.baseDelayMs * 2 ** i); }',
    '+    try {',
    '+      return await fn();',
    '+    } catch (e) {',
    '+      last = e;',
    '+      if (!(opts.shouldRetry ?? isTransient)(e)) break;',
    '+      await sleep(opts.baseDelayMs * 2 ** i);',
    '+    }',
    '   }',
    '   throw last;',
    ' }',
  ].join('\n') + '\n';
  const CLIENT_DIFF = [
    'diff --git a/src/api/client.ts b/src/api/client.ts',
    '--- a/src/api/client.ts',
    '+++ b/src/api/client.ts',
    '@@ -1,6 +1,8 @@',
    ' export interface ApiError { status: number; message: string }',
    ' export async function request<T>(path: string, init?: RequestInit): Promise<T> {',
    '-  const res = await fetch(`/api${path}`, init);',
    '+  const res = await fetch(`/api${path}`, { ...init, signal: AbortSignal.timeout(10_000) });',
    '   if (!res.ok) throw { status: res.status, message: res.statusText } as ApiError;',
    '+  if (res.status === 204) return undefined as T;',
    '+',
    '   return res.json() as Promise<T>;',
    ' }',
  ].join('\n') + '\n';

  // ---- Set Up Dependencies: a new Windows PC with winget, before Git and Node.js ----
  // Wording and commands as src-tauri/src/dependencies.rs builds them.
  const WINGET = '-e --source winget --accept-package-agreements --accept-source-agreements';
  const winget = (id) => ({ command: `winget install --id ${id} ${WINGET}`, via: 'winget', needs_admin: false, note: 'Windows may ask for permission to install.' });
  const dep = (id, name, kind, purpose, install, manual_url) => ({
    id, name, kind, purpose, available: false, version: null, path: null,
    problem: kind === 'ai-cli' ? 'Install Node.js and npm first.' : null, install, manual_url,
  });
  const aiDep = (id, name, url) => dep(id, name, 'ai-cli', 'Optional AI coding assistant', null, url);
  const NEW_PC = {
    platform: 'windows', package_manager: 'winget', flatpak: false, notes: [],
    items: [
      dep('git', 'Git', 'tool', 'Branch status, Review Changes and other Git features', winget('Git.Git'), 'https://git-scm.com/download/win'),
      dep('node', 'Node.js and npm', 'tool', 'Needed to install and run the AI coding CLIs', winget('OpenJS.NodeJS.LTS'), 'https://nodejs.org/en/download'),
      aiDep('claude', 'Claude Code', 'https://docs.anthropic.com/en/docs/claude-code'),
      aiDep('codex', 'Codex CLI', 'https://github.com/openai/codex'),
      aiDep('gemini', 'Gemini CLI', 'https://github.com/google-gemini/gemini-cli'),
      aiDep('opencode', 'opencode', 'https://opencode.ai/docs'),
      aiDep('copilot', 'GitHub Copilot CLI', 'https://docs.github.com/en/copilot'),
    ],
    install_missing: {
      command: `cmd /c "winget install --id Git.Git ${WINGET} & winget install --id OpenJS.NodeJS.LTS ${WINGET}"`,
      via: 'winget', needs_admin: false, note: 'Windows may ask for permission to install.', ids: ['git', 'node'],
    },
  };

  // Scenes switch these on before the app boots (take-screenshots.cjs, open()).
  const scene = window.__scene || {};

  const handlers = {
    get_available_shells: () => [
      { id: 'pwsh', name: 'PowerShell', path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', is_default: true },
      { id: 'cmd', name: 'Command Prompt', path: 'C:\\Windows\\System32\\cmd.exe', is_default: false },
      { id: 'gitbash', name: 'Git Bash', path: 'C:\\Program Files\\Git\\bin\\bash.exe', is_default: false },
      { id: 'wsl-ubuntu', name: 'Ubuntu (WSL)', path: 'C:\\Windows\\System32\\wsl.exe', is_default: false, is_wsl: true },
    ],
    create_pty: (a) => {
      const id = 'pty-' + ++pty;
      const o = a.options || {};
      window.__ptys.push(id);
      window.__sizes[id] = { cols: o.cols || 120, rows: o.rows || 30 };
      return { id, pid: 4000 + pty, shell_path: o.shell_path || 'pwsh.exe', cwd: o.cwd || 'C:\\dev\\web-app', cols: o.cols || 120, rows: o.rows || 30 };
    },
    write_to_pty: null, close_pty: null, pty_ack: null,
    resize_pty: (a) => { window.__sizes[a.id] = { cols: a.cols, rows: a.rows }; return null; },
    pty_work_report: () => ({ sessions: 0, running: [], unknown: [] }),
    get_pty_cwd: () => 'C:\\dev\\web-app',
    get_app_version: () => '0.2.4',
    get_system_terminal_config: null,
    set_maximize_button_rect: false,
    take_incoming_tabs: () => [],
    music_relay_url: null,
    check_dependencies_cmd: () => scene.newPc ? NEW_PC : ({ platform: 'windows', package_manager: 'winget', flatpak: false, items: [], install_missing: null, notes: [] }),
    get_git_info_cmd: () => ({ branch: 'feature/4182-checkout-retry', dirty: true, ahead_behind: '↑2', repo_root: 'C:\\dev\\web-app', error: null }),
    get_git_changes_cmd: () => gitChanges,
    get_git_diff_cmd: (a) => (a.path && a.path.endsWith('client.ts') ? CLIENT_DIFF : DIFF),
    get_ai_cli_status: () => AI_CLIS.map(({ id, name, available, path }) => ({ id, name, available, path })),
    get_ai_cli_details: () => AI_CLIS,
    detect_installed_editors_cmd: () => [
      { id: 'vscode', name: 'Visual Studio Code', binary: 'code', path: 'C:\\Users\\sam\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe' },
      { id: 'cursor', name: 'Cursor', binary: 'cursor', path: 'C:\\Users\\sam\\AppData\\Local\\Programs\\cursor\\Cursor.exe' },
    ],
    list_system_fonts_cmd: () => ['Cascadia Code', 'Cascadia Mono', 'Consolas', 'JetBrains Mono', 'Fira Code'],
    get_autostart_enabled: () => true,
    is_call_active_cmd: () => false,
    call_watch_set_enabled: null,
    get_diagnostics: () => ({ app_version: '0.2.4', os: 'Windows 11 Pro 24H2', arch: 'x86_64', shell_count: 4, session_count: 3, ai_cli_summary: AI_CLIS.map(({ id, available, version }) => ({ id, available, version })), notes: [] }),
    run_integration_rpc_cmd: (a) => JSON.stringify({ ok: true, ...integrationRpc(JSON.parse(a.requestJson)) }),
    shared_agent_request_cmd: (a) => JSON.stringify({ ok: true, ...sharedRpc(JSON.parse(a.requestJson)) }),
    'plugin:window|get_all_windows': () => ['main', ...(scene.otherWindows || [])],
    'plugin:window|is_maximized': false,
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback(cb, once) {
      const id = nextId++;
      callbacks.set(id, (d) => { if (once) callbacks.delete(id); if (cb) cb(d); });
      return id;
    },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc: (p) => p,
    async invoke(cmd, args) {
      args = args || {};
      if (cmd === 'plugin:event|listen') {
        if (!listeners.has(args.event)) listeners.set(args.event, []);
        listeners.get(args.event).push(args.handler);
        return args.handler;
      }
      if (cmd === 'plugin:event|unlisten') {
        const l = listeners.get(args.event);
        if (l) { const i = l.indexOf(args.eventId); if (i >= 0) l.splice(i, 1); }
        return null;
      }
      if (cmd === 'plugin:event|emit') { emit(args.event, args.payload); return null; }
      const known = Object.prototype.hasOwnProperty.call(handlers, cmd);
      if (cmd !== 'pty_ack' && cmd !== 'write_to_pty') log.push(cmd + (known ? '' : ' (unmocked)') + ' ' + JSON.stringify(args).slice(0, 300));
      const h = handlers[cmd];
      if (!known || h === null) return null;
      return typeof h === 'function' ? h(args) : h;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
})();
