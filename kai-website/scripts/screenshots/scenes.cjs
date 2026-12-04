// Sample content for the website screenshots: terminal text, tab layouts and Teams
// conversations. Everything here is fictional (people, teams, project, accounts).
// The kai lines are the CLI's real output wording (src/cli), run against a sample project.
const E = '\x1b[';
const c = (code, s) => `${E}${code}m${s}${E}0m`;
const cyan = (s) => c('36', s);
const green = (s) => c('32', s);
const dim = (s) => c('90', s);
const bold = (s) => c('1', s);

const PROMPT = `PS ${cyan('C:\\dev\\web-app')}> `;
const run = (cmd, out) => `${PROMPT}${bold(cmd)}\r\n${out.map((l) => l + '\r\n').join('')}\r\n`;
const kai = (s) => `${cyan('[kai]')} ${s}`;

/** Left pane of the main window: health, code map status and an AI agent run. */
const main =
  run('kai health', [green('✔ Kai v0.2.3 is ready'), '', green('✔ Fast and private · Free')]) +
  run('kai graph status', [
    kai('Graph Status for "web-app":'),
    '  Files Indexed:   214',
    '  Symbols Indexed: 1,862',
    '  Last Indexed:    2026-12-04T09:41:07.512Z',
    dim("Tip: Run 'kai graph update [path]' to force re-indexing."),
  ]) +
  run('kai claude .', [
    kai('MCP configuration auto-wired for claude.'),
    kai('Running Code Mode task in "web-app": claude'),
    dim('… agent session runs here …'),
    kai('Agent finished (command exited with code 0, 184213ms).'),
    kai('Graph auto-sync: incremental (changed-files; freshness: fresh). Re-indexed 3 modified files in 24ms.'),
  ]) +
  PROMPT;

/** Right pane of the main window: a test run. */
const tests =
  `${PROMPT}${bold('npm test')}\r\n\r\n` +
  `> web-app@1.4.0 test\r\n> vitest run\r\n\r\n` +
  ` ${c('7;36', ' RUN ')} ${cyan('v3.2.4')} ${dim('C:/dev/web-app')}\r\n\r\n` +
  ` ${green('✓')} src/checkout/cart.test.ts ${dim('(9 tests)')} 18ms\r\n` +
  ` ${green('✓')} src/checkout/retry.test.ts ${dim('(7 tests)')} 31ms\r\n` +
  ` ${green('✓')} src/api/client.test.ts ${dim('(12 tests)')} 44ms\r\n` +
  ` ${green('✓')} src/components/CheckoutButton.test.tsx ${dim('(5 tests)')} 96ms\r\n\r\n` +
  ` ${dim('Test Files')}  ${bold(green('4 passed'))} ${dim('(4)')}\r\n` +
  `      ${dim('Tests')}  ${bold(green('33 passed'))} ${dim('(33)')}\r\n` +
  `   ${dim('Duration')}  1.42s\r\n\r\n` +
  PROMPT;

/* Saved tab layouts (terminal_tab_layout_v1), restored at start. Colours are the
   tab colour presets from src/theme/registry.ts. */
const CWD = 'C:\\dev\\web-app';
const TABS = [
  { title: 'web-app', color: '#89b4fa', cwd: CWD, splitDirection: 'vertical', panes: [{ cwd: CWD }, { cwd: CWD }] },
  { title: 'payments-api', color: '#a6e3a1', cwd: 'C:\\dev\\payments-api' },
  { title: 'docs', color: '#f9e2af', cwd: 'C:\\dev\\docs' },
];
const TEAMS_TABS = [
  { title: 'Teams', color: '#cba6f7', cwd: CWD },
  { title: 'web-app', color: '#89b4fa', cwd: CWD },
  { title: 'payments-api', color: '#a6e3a1', cwd: 'C:\\dev\\payments-api' },
];

/* `kai teams` view model, shaped like viewModel() in src/cli/teams/app.ts. */
const msg = (id, time, from, text, mine = false) => ({ id, time, day: '2026-12-04', from, mine, system: false, text, images: [], files: [] });
const TEAMS_VM = {
  headerLeft: 'Platform Engineering › # Releases',
  headerRight: 'synced 09:44  ● Sam Rivera',
  sidebar: [
    { kind: 'heading', label: 'Teams' },
    { kind: 'team', label: 'Platform Engineering' },
    { kind: 'item', label: '# General', key: 'ch:pe:general' },
    { kind: 'item', label: '# Releases', key: 'ch:pe:releases', selected: true },
    { kind: 'item', label: '# Incidents', key: 'ch:pe:incidents', unread: 2 },
    { kind: 'team', label: 'Design Systems' },
    { kind: 'item', label: '# General', key: 'ch:ds:general' },
    { kind: 'item', label: '# Tokens', key: 'ch:ds:tokens', unread: true },
    { kind: 'heading', label: 'Chats' },
    { kind: 'item', label: 'Priya Nair', key: 'chat:priya', unread: 1 },
    { kind: 'item', label: 'Release war room', key: 'chat:war' },
    { kind: 'item', label: 'Marcus Webb, Lena Ortiz', key: 'chat:ml' },
  ],
  convTitle: 'Message # Releases',
  messages: [
    msg('m1', '09:02', 'Priya Nair', 'Morning! The 1.4.0 build is green on all three platforms.'),
    msg('m2', '09:04', 'Sam Rivera', 'Nice. Checkout retry is in review, PR #4182. Tests pass locally.', true),
    msg('m3', '09:21', 'Marcus Webb', 'Reviewed it. One note on the backoff cap, otherwise good to merge.'),
    msg('m4', '09:26', 'Priya Nair', 'Release notes draft is in the wiki. Can someone check the migration section?'),
    msg('m5', '09:31', 'Sam Rivera', 'On it after standup.', true),
    msg('m6', '09:40', 'Lena Ortiz', 'Staging deploy done. Smoke tests: 42 passed, 0 failed.'),
  ],
  convNote: null,
  older: 'available',
  scroll: 0,
  input: 'Looks good, shipping at 11:00',
  cursor: 29,
  pending: [],
  notice: null,
  typing: '',
  search: null,
  newBelow: 0,
  unreadTotal: 4,
};

module.exports = { PROMPT, main, tests, TABS, TEAMS_TABS, TEAMS_VM };
