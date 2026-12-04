import { SITE_URL } from '../data/site';

export const ROUTE_META: Record<string, { title: string; description: string }> = {
  '/': {
    title: 'Kai — A fast, free terminal for AI coding tools',
    description: 'A fast, free terminal for Windows, macOS and Linux. Kai runs the AI coding tools you already use and gives them a map of your project, all on your own computer.',
  },
  '/download': {
    title: 'Download Kai — macOS, Linux, Windows',
    description: 'Installers for Windows (.exe, .msi), macOS (.dmg) and Linux (.deb, .rpm, .AppImage). Free and open source.',
  },
  '/changelog': {
    title: "What's new in Kai — Changelog",
    description: 'What changed in each version of Kai.',
  },
  '/guide': {
    title: 'Get started with Kai — Guide',
    description: 'Install Kai, open your first project and run your AI coding tool, in three steps.',
  },
  '/commands': {
    title: 'Commands — Kai',
    description: 'Every Kai command, what it does and how to use it.',
  },
  '/mcp': {
    title: 'MCP reference — Kai',
    description: 'How Kai shares your code map with AI tools, and the tools it offers them.',
  },
  '/gallery': {
    title: 'Gallery — Kai',
    description: 'Screenshots of the Kai desktop app, newest first: tabs and split panes, AI coding tools, Microsoft Teams, Azure DevOps, Shared Agent, change review and themes.',
  },
  '/docs': {
    title: 'Docs — Kai',
    description: 'Guides and references for Kai.',
  },
  '/faq': {
    title: 'Frequently asked questions — Kai',
    description: 'What Kai is, what it costs, how to start and which file to download.',
  },
  '/404': {
    title: 'Page not found — Kai',
    description: 'That Kai page does not exist. Try Home, Download, Get started or Commands.',
  },
};

export function canonicalFor(path: string): string {
  // Legacy /manual now lives at /commands.
  const canonicalPath = path === '/manual' ? '/commands' : path;
  return `${SITE_URL}${canonicalPath === '/' ? '/' : canonicalPath}`;
}
