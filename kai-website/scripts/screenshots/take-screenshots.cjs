#!/usr/bin/env node
/* Takes the website's screenshots (public/screens/) from the real app UI.

   The app's frontend runs in a browser from the Vite dev server, with a fake Tauri
   backend (fake-backend.js) that answers every command with sample data. So the
   screens are the current components and styles, and no real account, path or person
   appears. Terminal text and Teams chats come from scenes.cjs.

   Usage (from kai-website/):
     npm run screenshots                 all scenes
     npm run screenshots -- teams app    only these

   Needs: the repo's npm install (for Vite), playwright-core
   (`npm i --no-save playwright-core` here if it is missing) and Microsoft Edge or
   Google Chrome. Starts the Vite dev server on port 1420 unless one already runs there.
   After a run, update the captions and dates in src/data/screens.ts. */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const S = require('./scenes.cjs');

const WEBSITE = path.join(__dirname, '..', '..');
const REPO = path.join(WEBSITE, '..');
const OUT = path.join(WEBSITE, 'public', 'screens');
const APP_URL = 'http://localhost:1420/';
// 1280 x 800 CSS pixels at 1.5x: sharp on high-density screens, about 180 kB a file.
const W = 1280, H = 800, SCALE = 1.5;

function loadPlaywright() {
  for (const from of [WEBSITE, REPO]) {
    try {
      return require(require.resolve('playwright-core', { paths: [from] }));
    } catch { /* try the next place */ }
  }
  console.error('playwright-core is not installed. Run: npm i --no-save playwright-core');
  process.exit(1);
}

async function launch(chromium) {
  for (const channel of ['msedge', 'chrome', undefined]) {
    try {
      return await chromium.launch(channel ? { channel } : {});
    } catch { /* try the next browser */ }
  }
  console.error('No browser found: install Microsoft Edge or Google Chrome.');
  process.exit(1);
}

const up = () => fetch(APP_URL).then((r) => r.ok, () => false);

/* Starts `vite` from the repo root when the dev server is not already running. */
async function ensureDevServer() {
  if (await up()) return null;
  console.log('Starting the app dev server…');
  const vite = path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(process.execPath, [vite, '--port', '1420', '--strictPort'], { cwd: REPO, stdio: 'ignore' });
  for (let i = 0; i < 120; i++) {
    if (await up()) return child;
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error('The Vite dev server did not start on port 1420.');
}

async function open(browser, { theme = 'kai-dark', layout = null, scene = {} } = {}) {
  const ctx = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: SCALE,
    colorScheme: theme === 'kai-light' ? 'light' : 'dark',
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('  page error:', e.message));
  await page.addInitScript(([theme, layout]) => {
    // A clean start every time: no restore banner, update check or cache clean-up.
    for (const k of ['terminal_tab_layout_v1', 'terminal_extra_windows_v1', 'terminal_active_tab_v1']) localStorage.removeItem(k);
    if (layout) {
      localStorage.setItem('terminal_tab_layout_v1', JSON.stringify(layout));
      localStorage.setItem('terminal_active_tab_v1', '0');
    }
    localStorage.setItem('kai_renderer', 'dom'); // WebGL draws incompletely in a headless browser
    localStorage.setItem('kai_cache_janitor_version', '0.2.4');
    localStorage.setItem('kai_update_last_check', String(Date.now()));
    localStorage.setItem('kai_user_settings', JSON.stringify({
      theme, fontSize: 14, autoCheckUpdates: false, autoRestoreSession: !!layout, version: 1,
      _fontDefaultMigrated: true, _keybindingsMigrated: true, _terminalDefaultsMigrated: true, _musicKeysMigrated: true,
    }));
  }, [theme, layout]);
  await page.addInitScript((scene) => { window.__scene = scene; }, scene);
  await page.addInitScript({ path: path.join(__dirname, 'fake-backend.js') });
  await page.goto(APP_URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__ptys && window.__ptys.length > 0);
  await page.waitForTimeout(1000);
  return { ctx, page };
}

const ptys = (page, n) => page.waitForFunction((n) => window.__ptys.length >= n, n).then(() => page.evaluate((n) => window.__ptys.slice(0, n), n));
const write = (page, id, data) => page.evaluate(([id, data]) => window.__emit('pty-output', { id, data }), [id, data]);
const openAiPanel = (page) => page.getByRole('button', { name: /Open AI CLI providers/ }).click();

async function save(page, name) {
  await page.waitForTimeout(700);
  const missing = await page.evaluate(() => [...new Set(window.__cmds.filter((c) => c.includes('(unmocked)')))]);
  for (const c of missing) console.log('  not faked:', c);
  await page.screenshot({ path: path.join(OUT, name) });
  console.log('  saved', path.relative(WEBSITE, path.join(OUT, name)));
}

/* The main window with split panes: kai output on the left, tests on the right. */
async function mainWindow(browser, theme, name) {
  const { ctx, page } = await open(browser, { theme, layout: S.TABS });
  const [left, right] = await ptys(page, 2);
  await write(page, left, S.main);
  await write(page, right, S.tests);
  // Sharing is on: lights the activity dot on the AI providers button.
  await page.evaluate(() => window.__emit('kai-shared-agent:event', JSON.stringify({ event: 'share' })));
  await save(page, name);
  await ctx.close();
}

/* The AI CLI providers window, on one of its tabs. */
async function aiPanel(browser, tab, name, after) {
  const { ctx, page } = await open(browser);
  const [id] = await ptys(page, 1);
  await write(page, id, S.main);
  if (tab === 'Shared Agent') await page.evaluate(() => window.__emit('kai-shared-agent:event', JSON.stringify({ event: 'share' })));
  await openAiPanel(page);
  if (tab) await page.getByRole('tab', { name: new RegExp(tab) }).click();
  await page.waitForTimeout(1000);
  if (after) await after(page);
  await save(page, name);
  await ctx.close();
}

const SCENES = {
  app: (b) => mainWindow(b, 'kai-dark', 'app.png'),
  light: (b) => mainWindow(b, 'kai-light', 'light.png'),
  'ai-providers': (b) => aiPanel(b, null, 'ai-providers.png'),
  integrations: (b) =>
    aiPanel(b, 'Integrations', 'integrations.png', async (page) => {
      const rules = page.getByRole('button', { name: /Branch rules/ });
      if (await rules.count()) await rules.first().click();
    }),
  'shared-agent': (b) => aiPanel(b, 'Shared Agent', 'shared-agent.png'),

  // A tab's right-click menu while a second Kai window is open.
  async windows(browser) {
    const { ctx, page } = await open(browser, { layout: S.TABS, scene: { otherWindows: ['term-2'] } });
    const [left, right] = await ptys(page, 2);
    await write(page, left, S.main);
    await write(page, right, S.tests);
    await page.locator('[role=tab]').filter({ hasText: 'web-app' }).first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Merge all windows here' }).waitFor({ timeout: 5000 });
    await save(page, 'windows.png');
    await ctx.close();
  },

  // First launch on a computer without Git and Node.js. The setup opens by itself.
  async setup(browser) {
    const { ctx, page } = await open(browser, { scene: { newPc: true } });
    const [id] = await ptys(page, 1);
    await write(page, id, S.PROMPT);
    await page.getByRole('dialog', { name: 'Set up dependencies' }).waitFor({ timeout: 20000 });
    await page.getByText('Install everything missing').waitFor();
    await save(page, 'setup.png');
    await ctx.close();
  },

  async 'git-changes'(browser) {
    const { ctx, page } = await open(browser);
    const [id] = await ptys(page, 1);
    await write(page, id, S.main);
    await page.locator('.status-bar button, footer button').filter({ hasText: 'feature/4182-checkout-retry' }).first().click();
    await page.waitForTimeout(1000);
    await page.getByText('retry.ts', { exact: true }).first().click();
    await save(page, 'git-changes.png');
    await ctx.close();
  },

  // `kai teams`: the real Teams screen code (src/cli/teams/render.ts and screen.ts),
  // loaded through the Vite dev server and drawn from sample chats into the terminal.
  async teams(browser) {
    const { ctx, page } = await open(browser, { layout: S.TEAMS_TABS });
    const [id] = await ptys(page, 1);
    await write(page, id, `${S.PROMPT}\x1b[1mkai teams\x1b[0m\r\n`);
    await page.waitForTimeout(300);
    const out = await page.evaluate(async ([id, vm]) => {
      const { layout } = await import('/src/cli/teams/render.ts');
      const { Screen } = await import('/src/cli/teams/screen.ts');
      const { buildTeamsSignal } = await import('/src/core/teamsSignal.ts');
      const { cols, rows } = window.__sizes[id];
      let buf = '';
      const io = {
        out: { columns: cols, rows, write: (s) => { buf += s; } },
        inp: { setRawMode() {}, setEncoding() {}, resume() {}, pause() {}, on() {}, off() {} },
      };
      const screen = new Screen(io);
      screen.enter(() => {});
      screen.signal(buildTeamsSignal(vm.unreadTotal));
      screen.draw(layout(vm, cols, rows));
      return buf;
    }, [id, S.TEAMS_VM]);
    await write(page, id, out);
    await save(page, 'teams.png');
    await ctx.close();
  },
};

(async () => {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENES);
  const unknown = names.filter((n) => !SCENES[n]);
  if (unknown.length) {
    console.error(`Unknown scene: ${unknown.join(', ')}. Scenes: ${Object.keys(SCENES).join(', ')}`);
    process.exit(1);
  }
  const { chromium } = loadPlaywright();
  fs.mkdirSync(OUT, { recursive: true });
  const server = await ensureDevServer();
  const browser = await launch(chromium);
  let failed = 0;
  try {
    for (const n of names) {
      console.log('scene', n);
      try {
        await SCENES[n](browser);
      } catch (e) {
        failed++;
        console.log('  FAILED:', String(e.message || e).split('\n')[0]);
      }
    }
  } finally {
    await browser.close();
    if (server) server.kill();
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
