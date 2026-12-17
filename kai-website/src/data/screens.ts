/* Captions for the screenshots in public/screens/ (sample data, no real accounts).

   The screenshots are made from the real app UI by `npm run screenshots`
   (scripts/screenshots/). After a run, update `taken` (and `version`) here.

   To add a screenshot: put the PNG in public/screens/ and add an entry here with the
   date it was taken. The gallery shows the newest first; entries with the same date keep
   the order below. A file in that folder with no entry here still appears (at the top,
   titled from its file name), so a new screenshot is never left out, but give it a
   caption before you publish. */
export type ScreenCaption = {
  /** File name inside public/screens/. */
  file: string;
  title: string;
  body: string;
  alt: string;
  /** Kai version shown in the screenshot. */
  version: string;
  /** Date the screenshot was taken (YYYY-MM-DD). Newest is shown first. */
  taken: string;
};

const VERSION = '0.2.4';
const TAKEN = '2026-12-17';

export const SCREEN_CAPTIONS: ScreenCaption[] = [
  {
    file: 'app.png',
    title: 'Tabs, split panes and your AI tools',
    body: 'Colour your tabs, split a tab into panes and run kai claude (or any AI coding tool) beside your tests. The status bar shows the shell, the mode and your git branch.',
    alt: 'Kai Terminal with three coloured tabs; the first is split, with kai health, kai graph status and kai claude on the left and npm test on the right',
    version: VERSION,
    taken: TAKEN,
  },
  {
    file: 'windows.png',
    title: 'Move tabs between windows',
    body: 'Drag a tab out of the tab bar, or right-click it, to give it its own window. Its command keeps running. Merge all windows here brings every tab back.',
    alt: 'A tab’s right-click menu in Kai Terminal with Move to new window, Move to Window 2 and Merge all windows here',
    version: VERSION,
    taken: TAKEN,
  },
  {
    file: 'setup.png',
    title: 'Set up a new computer',
    body: 'If Git or Node.js is missing, Kai lists what you need after the first launch and installs it with your package manager, in a terminal tab you can watch.',
    alt: 'Set Up Dependencies window: Git and Node.js not installed, with the winget commands and an Install missing tools button',
    version: VERSION,
    taken: TAKEN,
  },
  {
    file: 'teams.png',
    title: 'Microsoft Teams in the terminal',
    body: 'kai teams opens your channels and chats in the tab you run it in, with unread counts, search (Ctrl+K) and a badge on the tab.',
    alt: 'kai teams in a Kai tab: teams, channels and chats with unread counts on the left, the Releases channel conversation on the right, a message box below',
    version: VERSION,
    taken: TAKEN,
  },
  {
    file: 'shared-agent.png',
    title: 'Share your agent between PCs',
    body: 'Turn sharing on and see who is connected and what they are running. Choose which agents and models each PC may use, let it use them from its terminal, and message the person on it. Shared agents only chat: read-only, in an empty folder.',
    alt: 'AI CLI Providers, Shared Agent tab: sharing is on, one connected PC running Claude Code, with its terminal and agent settings',
    version: VERSION,
    taken: TAKEN,
  },
  {
    file: 'ai-providers.png',
    title: 'Every AI coding tool, found for you',
    body: 'Kai finds the AI coding tools on your PC, shows their versions and connects its code map to them with one click.',
    alt: 'AI CLI Providers, AI Providers tab: Claude Code, Codex CLI, OpenCode and Gemini CLI found with their versions; GitHub Copilot CLI and Aider not found',
    version: VERSION,
    taken: TAKEN,
  },
  {
    file: 'integrations.png',
    title: 'Azure DevOps and Teams, per project',
    body: 'Connect Azure DevOps once and choose it for each project. Set a merge branch and a branch naming pattern, and agents follow them for every work item.',
    alt: 'AI CLI Providers, Integrations tab: Azure DevOps connected to Payments / web-app with branch rules open, Microsoft Teams signed in',
    version: VERSION,
    taken: TAKEN,
  },
  {
    file: 'git-changes.png',
    title: 'Review changes before you commit',
    body: 'Click the branch in the status bar to see staged, changed and untracked files. Read each diff unified or side by side, then stage, unstage or discard it.',
    alt: 'Review changes window: staged, changed and untracked files on the left, a unified diff of src/checkout/retry.ts on the right',
    version: VERSION,
    taken: TAKEN,
  },
  {
    file: 'light.png',
    title: 'Light or dark, ten themes',
    body: 'Kai Light, Kai Dark, Catppuccin, Tokyo Night, Nord, Dracula and more. The whole window follows the theme you pick in Settings.',
    alt: 'Kai Terminal in the Kai Light theme with the same split tab: kai commands on the left, npm test on the right',
    version: VERSION,
    taken: TAKEN,
  },
];
