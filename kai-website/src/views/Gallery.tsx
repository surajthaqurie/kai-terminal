import { Images } from 'lucide-react';
import { PageHero } from '../components/PageHero';
import { Section } from '../components/ui';
import { CtaBanner } from '../components/CtaBanner';
import type { Screen } from '../lib/screens';

function formatDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/* Screenshots of the desktop app, newest first. Each opens full size in a new tab.
   The first spans the row; with an even count the last does too, so no row has a gap. */
export function GalleryPage({ screens }: { screens: Screen[] }) {
  return (
    <>
      <PageHero
        badge={<><Images size={14} /> Gallery</>}
        title="See Kai in action"
        sub="Real screens from the desktop app, newest first. Sample projects and people. Click a screen to open it full size."
      />
      <Section id="screens">
        {screens.length === 0 ? (
          <p className="t-section-sub">No screenshots yet.</p>
        ) : (
          <div className="t-shots">
            {screens.map((s, i) => (
              <figure key={s.src} className={i === 0 || (i === screens.length - 1 && screens.length % 2 === 0) ? 't-shot t-shot--wide' : 't-shot'}>
                <a href={s.src} target="_blank" rel="noreferrer" className="t-shot-link" aria-label={`${s.title}: open full size`}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={s.src}
                    alt={s.alt}
                    width={s.width}
                    height={s.height}
                    loading={i === 0 ? 'eager' : 'lazy'}
                    decoding="async"
                  />
                </a>
                <figcaption>
                  <strong>{s.title}</strong>
                  {s.body ? <span>{s.body}</span> : null}
                  {s.version || s.taken ? (
                    <small className="t-shot-meta">
                      {s.version ? `Kai ${s.version}` : null}
                      {s.version && s.taken ? ' · ' : null}
                      {s.taken ? <time dateTime={s.taken}>{formatDate(s.taken)}</time> : null}
                    </small>
                  ) : null}
                </figcaption>
              </figure>
            ))}
          </div>
        )}
      </Section>
      <CtaBanner />
    </>
  );
}
