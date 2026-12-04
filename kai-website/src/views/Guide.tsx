import { BookOpen, ArrowRight } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { PageHero } from '../components/PageHero';
import { Container, Reveal, Badge } from '../components/ui';
import { SHORTCUTS } from '../data/site';
import { CopyBtn } from '../components/CopyBtn';
import { CtaBanner } from '../components/CtaBanner';
import { Link } from '../router';

function Command({ code, note }: { code: string; note?: string }) {
  return (
    <div className="t-panel" style={{ padding: '0.85rem 1.25rem', marginBottom: '0.75rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem' }}>
        <code style={{ fontSize: '0.86rem', color: 'var(--accent-cyan-fg)' }}>{code}</code>
        <span style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          {note ? <span style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)' }}>{note}</span> : null}
          <CopyBtn text={code} />
        </span>
      </div>
    </div>
  );
}

function StepCard({ step, tone, title, children }: { step: string; tone: 'cyan' | 'purple' | 'green' | 'neutral'; title: string; children: ReactNode }) {
  return (
    <Reveal>
      <div className="t-manual-card">
        <div className="t-manual-card-header">
          <div>
            <Badge tone={tone}>{step}</Badge>
            <h2 style={{ fontSize: '1.35rem', fontWeight: 800 }}>{title}</h2>
          </div>
        </div>
        {children}
      </div>
    </Reveal>
  );
}

const text = { color: 'var(--text-secondary)', lineHeight: 1.65, marginBottom: '1rem' } as const;
const small = { fontSize: '0.84rem', color: 'var(--text-tertiary)', margin: '0.5rem 0 0' } as const;

const OPTIONAL = [
  {
    title: 'Azure DevOps',
    body: 'Let your AI tools read work items, pull requests and builds. Run it inside your project folder.',
    code: 'kai integration azure',
  },
  {
    title: 'Microsoft Teams',
    body: 'Sign in once, then read and answer your chats in any tab.',
    code: 'kai integration teams',
  },
  {
    title: 'Shared Agent',
    body: 'Use the Claude Code or OpenCode on another PC. Open AI Providers (robot icon) → Shared Agent.',
    code: null,
  },
];

export function GuidePage() {
  const isMac = useMemo(() => {
    if (typeof navigator === 'undefined') return false;
    const platform =
      // @ts-expect-error - userAgentData is not yet in all TS lib versions
      navigator.userAgentData?.platform ?? navigator.platform ?? '';
    if (/mac/i.test(platform)) return true;
    return /mac/i.test(navigator.userAgent ?? '');
  }, []);

  const displayKeys = (keys: string[]) =>
    isMac ? keys.map((k) => (k === 'Ctrl' ? 'Cmd ⌘' : k === 'Alt' ? 'Option ⌥' : k)) : keys;

  return (
    <>
      <PageHero
        badge={<><BookOpen size={14} /> Get started</>}
        title="Get started with Kai"
        sub="Install Kai, open your project and run your AI coding tool. It takes about five minutes."
      />

      <section className="t-section" style={{ paddingTop: '1rem', paddingBottom: '3.5rem' }}>
        <Container narrow>
          <StepCard step="Step 1" tone="cyan" title="Install Kai">
            <p style={{ ...text, marginBottom: '1.25rem' }}>
              Kai is a desktop app for Windows, macOS and Linux. It is free, and you do not need an account.
            </p>

            <div className="t-grid-3" style={{ gap: '1rem', marginBottom: '1.5rem' }}>
              <div className="t-card" style={{ padding: '1.25rem' }}>
                <h3 style={{ fontSize: '1rem', marginBottom: '0.4rem' }}>Windows</h3>
                <p style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', margin: 0 }}>
                  Run the <code>.exe</code> setup. Use the <code>.msi</code> for company or silent installs.
                </p>
              </div>
              <div className="t-card" style={{ padding: '1.25rem' }}>
                <h3 style={{ fontSize: '1rem', marginBottom: '0.4rem' }}>macOS</h3>
                <p style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', margin: 0 }}>
                  Open the <code>.dmg</code> and drag Kai to Applications. Apple silicon and Intel builds.
                </p>
              </div>
              <div className="t-card" style={{ padding: '1.25rem' }}>
                <h3 style={{ fontSize: '1rem', marginBottom: '0.4rem' }}>Linux</h3>
                <p style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', margin: 0 }}>
                  <code>.deb</code> for Ubuntu and Debian, <code>.rpm</code> for Fedora, or the portable <code>.AppImage</code>.
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '1rem' }}>
              <span style={{ fontSize: '0.88rem', color: 'var(--text-secondary)' }}>
                Not sure which file to pick? Each file on the download page says who it is for.
              </span>
              <Link to="/download" className="t-btn t-btn--primary t-btn--sm">
                Go to downloads <ArrowRight size={14} />
              </Link>
            </div>
            <p style={small}>
              On a Mac, if macOS says Kai &ldquo;is damaged&rdquo;, see the <Link to="/faq">FAQ</Link>: the app is not signed yet, and the fix takes one command.
            </p>
          </StepCard>

          <StepCard step="Step 2" tone="purple" title="Open your project">
            <p style={text}>
              Start Kai from your apps menu. Or, in any terminal, go to your project folder and type:
            </p>
            <Command code="kai open" note="opens Kai on this folder" />
            <p style={small}>
              To open another folder, add its path: <code>kai open /path/to/project</code>. To check that everything is
              installed correctly, run <code>kai health</code> (or <code>kai doctor</code> for more detail).
            </p>
          </StepCard>

          <StepCard step="Step 3" tone="green" title="Run your AI coding tool">
            <p style={text}>
              In a Kai tab, type <code>kai</code> followed by your tool&rsquo;s name. The dot means &ldquo;this folder&rdquo;.
            </p>
            <Command code="kai claude ." note="Claude Code" />
            <p style={{ ...text, marginTop: '1rem' }}>
              The first time, Kai connects the tool to your code. Then it maps your project, starts the tool and, when
              you close it, updates the map with what changed. Type <code>kai stop</code> to go back to a plain terminal.
            </p>

            <div style={{ marginTop: '1.25rem', paddingTop: '1rem', borderTop: '1px solid var(--border-subtle)' }}>
              <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', marginBottom: '0.75rem' }}>
                <strong>Tool names:</strong> <code>claude</code>, <code>cursor</code>, <code>codex</code>, <code>gemini</code>,{' '}
                <code>opencode</code>, <code>aider</code>, <code>windsurf</code>, <code>cline</code>, <code>copilot</code> and <code>agy</code> (Antigravity).
              </p>
              <p style={{ fontSize: '0.84rem', color: 'var(--text-tertiary)', margin: 0 }}>
                Want to connect every installed tool at once? Run <code>kai setup all</code>. See which tools Kai found with <code>kai list</code>.
              </p>
            </div>
          </StepCard>

          <StepCard step="Optional" tone="neutral" title="Connect your work">
            <p style={text}>
              These are off until you turn them on. Each one uses only the sign-in you give it, and the sign-in is kept
              in your computer&rsquo;s secure storage.
            </p>
            <div className="t-grid-3" style={{ gap: '1rem' }}>
              {OPTIONAL.map((o) => (
                <div key={o.title} className="t-card" style={{ padding: '1.25rem' }}>
                  <h3 style={{ fontSize: '1rem', marginBottom: '0.4rem' }}>{o.title}</h3>
                  <p style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', margin: 0 }}>{o.body}</p>
                  {o.code ? (
                    <code style={{ display: 'inline-block', marginTop: '0.75rem', fontSize: '0.8rem', color: 'var(--accent-cyan-fg)' }}>{o.code}</code>
                  ) : null}
                </div>
              ))}
            </div>
            <p style={small}>
              Details for each are in the <Link to="/commands">command reference</Link>.
            </p>
          </StepCard>
        </Container>
      </section>

      <section className="t-section t-section-alt" id="shortcuts">
        <Container narrow>
          <Reveal>
            <div className="t-section-head">
              <Badge tone="neutral">Shortcuts</Badge>
              <h2 className="t-section-title">Keyboard shortcuts</h2>
              <p className="t-section-sub">
                {isMac ? 'Shown for macOS. ' : 'On macOS, use Cmd for Ctrl and Option for Alt. '}
                Plain Ctrl+C and Ctrl+V always go to your shell. You can change any shortcut in Settings → Shortcuts.
              </p>
            </div>
            <div className="t-panel">
              <div className="t-probe-head"><span>Terminal shortcuts</span><span className="t-pill">Ctrl / Cmd (⌘) · Alt / Option (⌥)</span></div>
              <ul className="t-keys">
                {SHORTCUTS.map((s) => (
                  <li key={s.label}>
                    <span className="t-keys-label">{s.label}</span>
                    <span className="t-kbd-group">
                      {displayKeys(s.keys).map((k) => <kbd key={k} className="t-kbd">{k}</kbd>)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </Reveal>
        </Container>
      </section>

      <CtaBanner />
    </>
  );
}
