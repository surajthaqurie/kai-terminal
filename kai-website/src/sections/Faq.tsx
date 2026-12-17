'use client';

import { useState } from 'react';
import { HelpCircle } from 'lucide-react';
import { Badge, Section } from '../components/ui';
import { renderInline } from '../lib/markdown';

const FAQ_ITEMS = [
  { q: 'What is Kai?', a: 'Kai is a free desktop terminal for Windows, macOS and Linux. It has tabs, split panes and themes like any modern terminal, and it can run AI coding tools such as Claude Code, Cursor and Codex with a map of your project, so they find the right code faster.' },
  { q: 'Is it free? Does it track me?', a: 'Kai is free and open source (MIT license). There is no account and no tracking. Your code stays on your computer, and secret files such as `.env` are skipped automatically. Kai only goes online to check for and download updates (you can turn the check off in Settings), to play music if you open the player, and for the integrations and Shared Agent when you set them up.' },
  { q: 'Which file do I download?', a: 'The Download button on the home page picks the right file for your computer. **Windows:** the `.exe` setup (`.msi` for company installs, `arm64-setup.exe` for Windows on ARM). **macOS:** the `.dmg`, `aarch64` for Apple silicon (M1 to M4) or `x64` for Intel. **Linux:** `.deb` for Ubuntu and Debian, `.rpm` for Fedora and RHEL, or `.AppImage` for any other distribution (x64 and ARM64).' },
  { q: 'macOS says "Kai is damaged". What do I do?', a: 'Kai is not signed by Apple yet, so macOS blocks it the first time. Make sure you downloaded it from the official release page, drag Kai to Applications, run `xattr -cr /Applications/Kai.app` once in Terminal, then open it.' },
  { q: 'Windows says "Windows protected your PC". What do I do?', a: 'Kai’s Windows installers are not code-signed yet, so SmartScreen does not know the publisher. Make sure you downloaded the file from the official release page, then choose **More info** and **Run anyway**.' },
  { q: 'How do I start?', a: 'Install Kai and open it on your project, from your apps menu or with `kai open` in any terminal. In a Kai tab, type `kai claude .` (use your own tool’s name instead of `claude`). The [getting started guide](/guide) walks you through it.' },
  { q: 'Do I need Git or Node.js first?', a: 'No. Kai runs without them, but the Git features need Git, and the AI coding tools need Node.js and npm. If one is missing, Kai opens **Set Up Dependencies** after the first launch and installs it with winget, Scoop, Chocolatey, Homebrew or your Linux package manager. You can open it again from the command palette (`Ctrl+Shift+P`).' },
  { q: 'Can I move a tab to another window?', a: 'Yes. Drag it out of the tab bar, or right-click it and choose **Move to new window**. Whatever is running in it keeps running, and its output comes along. `Ctrl+Shift+N` opens a new empty window, and **Merge all windows here** in the same menu brings every tab back together.' },
  { q: 'Will Kai close something that is still running?', a: 'Not without asking. Closing a tab, a pane or a window, quitting, and installing an update all ask first when a command is running or when Kai cannot tell. If nothing is running, there is no question.' },
  { q: 'Which AI coding tools work with it?', a: 'Claude Code, Cursor, Codex, Gemini CLI, OpenCode, Aider, Windsurf, Cline, GitHub Copilot and Antigravity. Kai finds the ones installed on your computer, sets them up for you and keeps a backup of their previous settings. Run `kai list` to see what it found.' },
  { q: 'How is Kai different from a normal terminal?', a: 'It is a normal, fast terminal first: tabs, splits, search and themes. On top of that, it maps your code and shares that map with your AI tool, keeps the map up to date after each session, and removes AI “Co-authored-by” lines from your commit messages.' },
  { q: 'Can my AI tool read Azure DevOps?', a: 'Yes. In your project folder, run `kai integration azure`. It signs you in, finds the project from your git remote, connects your AI tools and checks that everything works. Your AI tools can then read work items, pull requests and builds. Access is read-only. To let them comment on and update work items or open pull requests, run `kai integration azure --allow-writes` yourself; they still never create branches, merge or delete. To disconnect the folder, run `kai azure remove`.' },
  { q: 'Can I use Microsoft Teams in Kai?', a: 'Yes. Run `kai integration teams` once to sign in in your browser, then `kai teams` in any tab to read and send messages. You can paste images and files. Reading channel messages needs an administrator’s approval in most organizations; chats work without it. Teams is only for you: AI tools cannot use it.' },
  { q: 'Can I use the Claude on my other PC?', a: 'Yes, with Shared Agent. On the PC that has Claude Code or OpenCode, open **AI Providers → Shared Agent → Share my agent**, turn sharing on and create an invite link. Paste the link on your other PC. Turn on **Use in terminal** there to chat with it through `kai claude` in any tab. Traffic is encrypted end to end, and a shared agent can only chat: it runs in an empty folder and cannot see your files. Sharing is off every time Kai starts. Never port-forward the sharing port.' },
  { q: 'Where do I find a setting or action?', a: 'Kai has one header row. Click `+` for a new tab (or `▾` to choose a shell), press `Ctrl+Shift+P` to search every action, and use the `⋯` menu for workspaces, the music player, your editor, git review and diagnostics. Settings open with `Ctrl+,`.' },
  { q: 'Which fonts does Kai use?', a: 'Inter for the interface and JetBrains Mono for the terminal. Both come with Kai, so it looks the same on every computer. You can choose any installed font in Settings.' },
];

export function Faq({ showHead = true }: { showHead?: boolean }) {
  const [activeFaq, setActiveFaq] = useState<number | null>(0);
  return (
    <Section id="faq" alt>
      <div className="t-measure">
        {showHead && (
        <div style={{ textAlign: 'center', marginBottom: '2.5rem' }}>
          <Badge tone="neutral"><HelpCircle size={14} /> FAQ</Badge>
          <h2 className="t-section-title">Questions</h2>
          <p className="t-section-sub">Short answers to common questions. Click a question to open it.</p>
        </div>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '.9rem' }}>
          {FAQ_ITEMS.map((item, idx) => {
            const open = activeFaq === idx;
            const panelId = `faq-panel-${idx}`;
            const btnId = `faq-btn-${idx}`;
            return (
              <div
                key={idx}
                className="t-faq-item"
                data-open={open}
              >
                <div className="t-faq-q">
                  <h3 style={{ margin: 0 }}>
                    <button
                      type="button"
                      id={btnId}
                      aria-expanded={open}
                      aria-controls={panelId}
                      onClick={() => setActiveFaq(open ? null : idx)}
                      style={{ all: 'unset', cursor: 'pointer', display: 'block', width: '100%', font: 'inherit', fontWeight: 700 }}
                    >
                      {item.q}
                    </button>
                  </h3>
                  <span className="t-faq-plus" style={{ transform: open ? 'rotate(45deg)' : 'rotate(0deg)' }} aria-hidden="true">+</span>
                </div>
                <div className="t-faq-a" id={panelId} role="region" aria-labelledby={btnId} hidden={!open}>
                  <div className="t-faq-a-inner"><p dangerouslySetInnerHTML={{ __html: renderInline(item.a) }} /></div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </Section>
  );
}
