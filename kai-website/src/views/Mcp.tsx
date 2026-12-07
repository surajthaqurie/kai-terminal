'use client';

import { useMemo, useState } from 'react';
import { ShieldCheck, Terminal } from 'lucide-react';
import { PageHero } from '../components/PageHero';
import { Container } from '../components/ui';
import { CtaBanner } from '../components/CtaBanner';
import { getDoc } from '../data/docs';
import { renderInline } from '../lib/markdown';

type McpTool = { name: string; desc: string };

function parseTools(md: string): McpTool[] {
  const tools: McpTool[] = [];
  const lines = md.split('\n');
  let inTools = false;
  for (const line of lines) {
    if (/^##\s+Tools/i.test(line)) { inTools = true; continue; }
    if (inTools && /^##\s+/.test(line)) break;
    if (!inTools) continue;
    const m = line.match(/^\|\s*`([^`]+)`\s*\|\s*(.+?)\s*\|?\s*$/);
    if (m && !/^tool$/i.test(m[1].trim()) && !/^[:-]+$/.test(m[1].trim())) {
      tools.push({ name: m[1].trim(), desc: m[2].trim() });
    }
  }
  return tools;
}

const COMMANDS = [
  {
    id: 'connect',
    title: 'Connect an agent',
    body: 'Add Kai to an AI tool’s settings. Kai keeps a backup of the previous settings and never changes your code.',
    code: '# Claude Code (~/.claude.json)\nkai mcp claude\n\n# Cursor (.cursor/mcp.json)\nkai mcp cursor\n\n# Every AI tool Kai finds\nkai mcp all',
  },
  {
    id: 'status',
    title: 'Check status',
    body: 'See which AI tools are installed, which are connected to Kai, and which tools Kai offers them.',
    code: 'kai mcp list\n\n# Same thing, shorter\nkai list -m',
  },
  {
    id: 'disconnect',
    title: 'Disconnect an agent',
    body: 'Remove Kai from an AI tool’s settings. Your code and code maps stay as they are.',
    code: 'kai remove -m claude\n\n# Same thing, longer\nkai mcp remove claude',
  },
];

function CodeBlock({ code }: { code: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="t-doc-code">
      <div className="t-doc-code-bar">
        <span className="t-doc-code-lang">bash</span>
        <button
          type="button"
          className="t-doc-copy"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(code);
              setDone(true);
              setTimeout(() => setDone(false), 1200);
            } catch { /* clipboard unavailable */ }
          }}
        >
          {done ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre><code>{code.split('\n').map((line, i) => (
        <span key={i} className={line.startsWith('#') ? 't-doc-code-line t-doc-code-comment' : 't-doc-code-line'}>{line || ' '}</span>
      ))}</code></pre>
    </div>
  );
}

/* /mcp renders MCP.md (single source of truth) as a simple reference:
   three commands, one options note, one tools table. */
export function McpPage() {
  const doc = getDoc('mcp');
  const tools = useMemo(() => (doc ? parseTools(doc.content) : []), [doc]);

  if (!doc) {
    return (
      <>
        <PageHero badge={<><Terminal size={14} /> MCP</>} title="MCP reference" sub="The reference is not available right now." />
        <Container narrow>
          <div className="t-manual-card"><p>Run the site predev step, then reload.</p></div>
        </Container>
      </>
    );
  }

  return (
    <>
      <PageHero
        badge={<><Terminal size={14} /> MCP</>}
        title="MCP reference"
        sub="How Kai shares a map of your code with your AI tools, and the tools it gives them. Everything runs on your computer."
      />
      <section className="t-section">
        <Container narrow>
          <div className="t-manual-card">
            <h2 className="t-doc-h2">What is MCP?</h2>
            <p className="t-doc-p">
              MCP (Model Context Protocol) is the standard way AI coding tools ask other programs for information.
              Kai includes a small MCP server that answers questions about your project, such as where a function is
              defined or which files import it. Your AI tool starts it by itself when it needs it.
            </p>
            <p className="t-doc-p">
              You usually do not need any of the commands below: <code>kai claude .</code> (or your tool&rsquo;s name) sets
              everything up the first time. Use them to connect, check or disconnect a tool yourself.
            </p>
          </div>
          {COMMANDS.map((c) => (
            <div key={c.id} id={`mcp-${c.id}`} className="t-manual-card">
              <h2 className="t-doc-h2">{c.title}</h2>
              <p className="t-doc-p">{c.body}</p>
              <CodeBlock code={c.code} />
            </div>
          ))}

          <div className="t-callout-tip t-doc-callout">
            <ShieldCheck size={18} />
            <span>Options: <code>--print</code> previews the snippet, <code>--dry-run</code> simulates without writing, <code>--force</code> overwrites an existing entry, <code>--project</code> writes project-scoped config. Disconnects accept <code>--dry-run</code> to preview first.</span>
          </div>

          <div className="t-manual-card">
            <h2 className="t-doc-h2">Tools</h2>
            <p className="t-doc-p">The {tools.length} tools your AI tool can call. They only read your code map, and nothing leaves your computer.</p>
            <div className="t-manual-table-wrap">
              <table className="t-manual-table t-mcp-table">
                <thead><tr><th>Tool</th><th>Does</th></tr></thead>
                <tbody>
                  {tools.map((t) => (
                    <tr key={t.name}>
                      <td><code>{t.name}</code></td>
                      <td dangerouslySetInnerHTML={{ __html: renderInline(t.desc) }} />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </Container>
      </section>
      <CtaBanner narrow />
    </>
  );
}
