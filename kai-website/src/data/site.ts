import { AppWindow, Bot, Code2, GitPullRequest, Layers, MessageSquare, PackageCheck, Palette, Share2, ShieldAlert, ShieldCheck, Zap, type LucideIcon } from 'lucide-react';

import releaseInfo from './release.json';

export const REPO_URL = 'https://github.com/surajthaqurie/kai-terminal';
export const LATEST_RELEASE_URL = `${REPO_URL}/releases/latest`;
export const FALLBACK_TAG = releaseInfo.tag;
// Single source of truth for the production URL.
// Static files (index.html, robots.txt, sitemap.xml) must match this by hand.
export const SITE_URL = 'https://kai-terminal.vercel.app';

export type Feature = {
  icon: LucideIcon;
  tone: string;
  tag: string;
  title: string;
  body: string;
};

export const FEATURES: Feature[] = [
  { icon: Zap, tone: 't-icon--neutral', tag: 'fast & light', title: 'Fast and lightweight', body: 'A native app built with Rust, using about 30 MB of memory with one tab. Large outputs like npm install scroll smoothly instead of freezing.' },
  { icon: Layers, tone: 't-icon--neutral', tag: 'tabs & splits', title: 'Tabs and split panes', body: 'Open as many tabs as you need and split them side by side or stacked. Resizing a pane never restarts what is running in it.' },
  { icon: AppWindow, tone: 't-icon--neutral', tag: 'windows', title: 'Several windows', body: 'Drag a tab out of the tab bar and it becomes its own window, with its command still running. Move tabs between windows, or merge them all back into one.' },
  { icon: ShieldAlert, tone: 't-icon--neutral', tag: 'running work', title: 'Asks before it ends your work', body: 'Closing a tab, quitting or installing an update asks first when a command is still running. Switching shells leaves a busy terminal alone and opens the new shell beside it.' },
  { icon: Bot, tone: 't-icon--neutral', tag: 'AI tools', title: 'Works with your AI tools', body: 'Run Claude Code, Cursor, Codex, Gemini and six more with one command. Kai gives them a map of your code so they find the right files faster.' },
  { icon: ShieldCheck, tone: 't-icon--neutral', tag: 'private', title: 'Private by default', body: 'No account and no tracking. Your code stays on your computer, and secret files such as .env are skipped automatically.' },
  { icon: GitPullRequest, tone: 't-icon--neutral', tag: 'Azure DevOps', title: 'Azure DevOps for your AI', body: 'One command lets your AI tools read work items, pull requests and builds, and follow your branch rules. Read-only unless you choose otherwise.' },
  { icon: MessageSquare, tone: 't-icon--neutral', tag: 'Microsoft Teams', title: 'Teams chat in a tab', body: 'Read and answer your Teams chats and channels without leaving the terminal. It uses your own account, and AI tools cannot use it.' },
  { icon: Share2, tone: 't-icon--neutral', tag: 'shared agent', title: 'Share your agent between PCs', body: 'Use the Claude Code on another PC with a one-time invite link, from the app or with kai claude in any tab. Encrypted end to end, and a shared agent can only chat: it never sees your files.' },
  { icon: PackageCheck, tone: 't-icon--neutral', tag: 'setup', title: 'Sets up a new computer', body: 'If Git or Node.js is missing, Kai shows what you need and installs it with your system’s package manager, in a terminal tab you can watch.' },
  { icon: Code2, tone: 't-icon--neutral', tag: 'editors', title: 'Fits your workflow', body: 'Open your project in VS Code, Cursor and other editors in one click. Ctrl+click opens links, and pasting copied files types their paths.' },
  { icon: Palette, tone: 't-icon--neutral', tag: 'make it yours', title: 'Make it yours', body: 'Ten themes, adjustable opacity, shortcuts you can remap, and a built-in music player that stays on top while you work.' },
];

export type Shortcut = { label: string; keys: string[] };

export const SHORTCUTS: Shortcut[] = [
  { label: 'Command palette', keys: ['Ctrl', 'Shift', 'P'] },
  { label: 'Copy selection', keys: ['Ctrl', 'Shift', 'C'] },
  { label: 'Paste', keys: ['Ctrl', 'Shift', 'V'] },
  { label: 'Select all output', keys: ['Ctrl', 'Shift', 'A'] },
  { label: 'Clear terminal', keys: ['Ctrl', 'Shift', 'K'] },
  { label: 'Scroll to top / bottom', keys: ['Ctrl', 'Shift', 'Home / End'] },
  { label: 'Zoom in / out / reset', keys: ['Ctrl', '= / - / 0'] },
  { label: 'Jump to tab 1–8 / last', keys: ['Ctrl', '1–8 / 9'] },
  { label: 'New tab', keys: ['Ctrl', 'Shift', 'T'] },
  { label: 'New window', keys: ['Ctrl', 'Shift', 'N'] },
  { label: 'Close tab', keys: ['Ctrl', 'Shift', 'W'] },
  { label: 'Next tab', keys: ['Ctrl', 'Tab'] },
  { label: 'Previous tab', keys: ['Ctrl', 'Shift', 'Tab'] },
  { label: 'Split side by side', keys: ['Alt', 'Shift', '='] },
  { label: 'Split stacked', keys: ['Alt', 'Shift', '-'] },
  { label: 'Close split pane', keys: ['Alt', 'Shift', 'W'] },
  { label: 'Next / previous pane', keys: ['Alt', 'Shift', ']', '['] },
  { label: 'Find in output', keys: ['Ctrl', 'Shift', 'F'] },
  { label: 'Review git changes', keys: ['Ctrl', 'Shift', 'G'] },
  { label: 'Settings', keys: ['Ctrl', ','] },
  { label: 'Show / hide music player', keys: ['Ctrl', 'Shift', 'M'] },
  { label: 'Music play / pause', keys: ['Ctrl', 'Shift', 'Space'] },
  { label: 'Music previous / next song', keys: ['Ctrl', 'Shift', ', / .'] },
  { label: 'Music mute', keys: ['Ctrl', 'Shift', '0'] },
];

export type CompareRow = { label: string; kai: string; electron: string; alacritty: string };

export const COMPARE_ROWS: CompareRow[] = [
  { label: 'Memory with one tab', kai: '~30 MB', electron: '300 MB+', alacritty: 'Low' },
  { label: 'Tabs & split panes', kai: 'Built in', electron: 'Built in', alacritty: 'Needs tmux' },
  { label: 'Smooth scrolling', kai: 'Yes (GPU)', electron: 'Yes', alacritty: 'Yes' },
  { label: 'AI coding tools', kai: '10 supported', electron: 'Plugins', alacritty: 'None' },
  { label: 'Code map for AI tools', kai: 'Automatic', electron: 'None', alacritty: 'None' },
  { label: 'Private, no tracking', kai: 'Yes', electron: 'Varies', alacritty: 'Yes' },
];
