import { Download, FolderOpen, Bot } from 'lucide-react';
import { Section, SectionHead } from '../components/ui';
import { Link } from '../router';

const STEPS = [
  {
    icon: Download,
    step: 'Step 1',
    title: 'Install Kai',
    body: 'Download the installer for your computer and run it. It is free, and you do not need an account.',
    code: 'Windows .exe · macOS .dmg · Linux .deb',
  },
  {
    icon: FolderOpen,
    step: 'Step 2',
    title: 'Open your project',
    body: 'Start Kai from your apps menu, or type kai open in any terminal to open Kai on the folder you are in.',
    code: 'kai open',
  },
  {
    icon: Bot,
    step: 'Step 3',
    title: 'Start your AI tool',
    body: 'In a Kai tab, type kai and your tool\u2019s name, for example kai claude for Claude Code. Kai connects the tool to your code, runs it, and updates the code map when you finish.',
    code: 'kai claude .',
  },
];

/* Grounded workflow: Install → Open → Run. No promises, just the commands. */
export function Workflow() {
  return (
    <Section id="how-it-works">
      <SectionHead
        title="How it works"
        sub="Three steps. Everything runs on your computer."
      />
      <div className="t-grid-3">
        {STEPS.map((s) => (
          <div key={s.title} className="t-card" style={{ textAlign: 'left' }}>
            <span className="t-tag">{s.step}</span>
            <div className="t-icon">
              <s.icon size={24} />
            </div>
            <h3>{s.title}</h3>
            <p>{s.body}</p>
            <code
              style={{
                display: 'inline-block',
                marginTop: '0.9rem',
                padding: '0.35rem 0.7rem',
                borderRadius: '8px',
                background: 'var(--btn-secondary-bg)',
                border: '1px solid var(--border-subtle)',
                fontSize: '0.8rem',
              }}
            >
              {s.code}
            </code>
          </div>
        ))}
      </div>
      <p className="t-micro" style={{ textAlign: 'center', marginTop: '1.5rem' }}>
        New to Kai? The <Link to="/guide" style={{ color: 'var(--accent-cyan-fg)' }}>getting started guide</Link> walks you through it. Every command is in the <Link to="/commands" style={{ color: 'var(--accent-cyan-fg)' }}>command reference</Link>.
      </p>
    </Section>
  );
}
