import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { BookOpen, PlayCircle, X, ChevronLeft, ArrowLeft } from 'lucide-react';
import { articleById, articlesForPath, type Article } from './content';
import { tourById, TOURS } from './tours';
import { Blocks } from './Rich';
import { useParties } from '../hooks';

interface HelpApi {
  /** Open the help panel, optionally at one article. */
  openHelp: (articleId?: string) => void;
  startTour: (tourId: string) => void;
}

const Ctx = createContext<HelpApi>({ openHelp: () => {}, startTour: () => {} });
export const useHelp = () => useContext(Ctx);

const TOUR_DONE = (id: string) => `ssb.tour.${id}`;
const PROMPT_KEY = 'ssb.tourPromptDismissed';

export function HelpProvider({ children }: { children: ReactNode }) {
  const [panel, setPanel] = useState<{ open: boolean; article?: string }>({ open: false });
  const [tour, setTour] = useState<{ id: string; i: number } | null>(null);

  const openHelp = useCallback((article?: string) => setPanel({ open: true, article }), []);
  const startTour = useCallback((id: string) => {
    setPanel({ open: false });
    setTour({ id, i: 0 });
  }, []);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'F1') {
        e.preventDefault();
        setPanel((p) => ({ open: !p.open }));
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  return (
    <Ctx.Provider value={{ openHelp, startTour }}>
      {children}
      {panel.open && <HelpPanel article={panel.article} setArticle={(a) => setPanel({ open: true, article: a })} onClose={() => setPanel({ open: false })} onTour={startTour} />}
      {tour && <TourOverlay key={tour.id} tourId={tour.id} index={tour.i} setIndex={(i) => setTour({ ...tour, i })} onEnd={() => { localStorage.setItem(TOUR_DONE(tour.id), '1'); setTour(null); }} />}
      {!tour && <TourPrompt onStart={() => startTour('welcome')} />}
    </Ctx.Provider>
  );
}

/** Offers the welcome tour once, on the dashboard, after data exists. */
function TourPrompt({ onStart }: { onStart: () => void }) {
  const loc = useLocation();
  const parties = useParties();
  const [hidden, setHidden] = useState(() => localStorage.getItem(PROMPT_KEY) === '1' || localStorage.getItem(TOUR_DONE('welcome')) === '1');
  if (hidden || loc.pathname !== '/' || !parties.data?.length) return null;
  const dismiss = () => { localStorage.setItem(PROMPT_KEY, '1'); setHidden(true); };
  return (
    <div role="dialog" aria-label="Take the tour" className="fixed bottom-5 right-5 z-40 w-80 rounded-xl border border-slate-200 bg-white p-4 shadow-xl">
      <div className="flex items-start gap-3">
        <PlayCircle className="mt-0.5 shrink-0 text-brand-600" size={22} />
        <div className="text-sm">
          <div className="font-semibold text-slate-900">New here?</div>
          <p className="mt-0.5 text-slate-600">Take the one-minute tour of the screen. The ? button has how-to steps for every task.</p>
          <div className="mt-3 flex gap-2">
            <button onClick={() => { dismiss(); onStart(); }} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700">Start the tour</button>
            <button onClick={dismiss} className="rounded-lg px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-100">Not now</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function HelpPanel({ article, setArticle, onClose, onTour }: { article?: string; setArticle: (id?: string) => void; onClose: () => void; onTour: (id: string) => void }) {
  const loc = useLocation();
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);
  const here = articlesForPath(loc.pathname);
  const a = article ? articleById(article) : undefined;
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/30" onMouseDown={onClose}>
      <aside role="dialog" aria-label="Help" className="flex h-full w-[440px] max-w-full flex-col bg-white shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <header className="flex items-center gap-2 border-b border-slate-200 px-5 py-3">
          {a && (
            <button aria-label="Back" onClick={() => setArticle(undefined)} className="rounded p-1 text-slate-500 hover:bg-slate-100"><ChevronLeft size={18} /></button>
          )}
          <h2 className="flex-1 font-semibold">{a ? a.title : 'Help'}</h2>
          <button aria-label="Close help" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100"><X size={18} /></button>
        </header>
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {a ? (
            <ArticleView a={a} onTour={onTour} onHelpLink={setArticle} compact />
          ) : (
            <div className="space-y-5">
              {here.length > 0 && (
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">For this screen</h3>
                  <ArticleList items={here} onPick={setArticle} />
                </section>
              )}
              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Show me on screen</h3>
                <div className="space-y-1.5">
                  {TOURS.map((t) => (
                    <button key={t.id} onClick={() => onTour(t.id)} className="flex w-full items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-left text-sm hover:border-brand-200 hover:bg-brand-50">
                      <PlayCircle size={16} className="text-brand-600" /> {t.title}
                      <span className="ml-auto text-xs text-slate-400">{t.steps.length} steps</span>
                    </button>
                  ))}
                </div>
              </section>
            </div>
          )}
        </div>
        <footer className="border-t border-slate-200 px-5 py-3">
          <Link to={a ? `/help/${a.id}` : '/help'} onClick={onClose} className="inline-flex items-center gap-2 text-sm font-medium text-brand-700 hover:underline">
            <BookOpen size={16} /> Open the full manual
          </Link>
        </footer>
      </aside>
    </div>
  );
}

export function ArticleList({ items, onPick }: { items: Article[]; onPick: (id: string) => void }) {
  return (
    <ul className="space-y-1">
      {items.map((x) => (
        <li key={x.id}>
          <button onClick={() => onPick(x.id)} className="w-full rounded-lg px-3 py-2 text-left hover:bg-slate-50">
            <div className="text-sm font-medium text-slate-900">{x.title}</div>
            <div className="text-xs text-slate-500">{x.summary}</div>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function ArticleView({ a, onTour, onHelpLink, compact }: { a: Article; onTour: (id: string) => void; onHelpLink?: (id: string) => void; compact?: boolean }) {
  const screen = a.routes?.find((r) => r !== '/' && r !== '/docs');
  return (
    <article className="space-y-4">
      {!compact && <p className="text-sm text-slate-500">{a.summary}</p>}
      {(a.tour || screen) && (
        <div className="flex flex-wrap gap-2">
          {a.tour && (
            <button onClick={() => onTour(a.tour!)} className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700">
              <PlayCircle size={15} /> Show me on screen
            </button>
          )}
          {screen && (
            <Link to={screen} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50">
              Open this screen
            </Link>
          )}
        </div>
      )}
      <Blocks blocks={a.body} onHelpLink={onHelpLink} />
    </article>
  );
}

// ───────────────────────── Guided tour overlay ─────────────────────────

const POP_W = 340;

function TourOverlay({ tourId, index, setIndex, onEnd }: { tourId: string; index: number; setIndex: (i: number) => void; onEnd: () => void }) {
  const tour = tourById(tourId)!;
  const step = tour.steps[index];
  const nav = useNavigate();
  const loc = useLocation();
  const [rect, setRect] = useState<DOMRect | null>(null);
  const last = index === tour.steps.length - 1;

  // Go to the step's screen first.
  useEffect(() => {
    if (step.route && loc.pathname + loc.search !== step.route) nav(step.route);
  }, [step.route]); // eslint-disable-line react-hooks/exhaustive-deps

  // Find the target (it may render a moment after navigation) and follow it on scroll and resize.
  useLayoutEffect(() => {
    setRect(null);
    if (!step.target) return;
    let raf = 0;
    let scrolled = false;
    const started = performance.now();
    const tick = () => {
      const el = document.querySelector<HTMLElement>(`[data-tour="${step.target}"]`);
      if (el) {
        if (!scrolled) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
          scrolled = true;
        }
        const r = el.getBoundingClientRect();
        setRect((old) => (old && old.x === r.x && old.y === r.y && old.width === r.width && old.height === r.height ? old : r));
      } else if (performance.now() - started > 3000) {
        setRect(null);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [step.target, index]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onEnd();
      else if (e.key === 'ArrowRight') (last ? onEnd() : setIndex(index + 1));
      else if (e.key === 'ArrowLeft' && index > 0) setIndex(index - 1);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [index, last, onEnd, setIndex]);

  const pad = 6;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let pop: React.CSSProperties = { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' };
  if (rect) {
    const left = Math.min(Math.max(12, rect.left), vw - POP_W - 12);
    const below = rect.bottom + pad + 12;
    pop = below + 190 < vh ? { left, top: below } : { left, bottom: vh - rect.top + pad + 12 };
    if (rect.height > vh * 0.6) pop = { left: Math.min(rect.right + 16, vw - POP_W - 12), top: Math.max(12, Math.min(rect.top, vh - 220)) };
  }

  return (
    <div className="fixed inset-0 z-[60]" role="dialog" aria-label={`${tour.title}, step ${index + 1} of ${tour.steps.length}`}>
      {rect ? (
        <div
          className="pointer-events-none absolute rounded-xl ring-2 ring-brand-500 transition-all duration-200"
          style={{ left: rect.left - pad, top: rect.top - pad, width: rect.width + pad * 2, height: rect.height + pad * 2, boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.55)' }}
        />
      ) : (
        <div className="absolute inset-0 bg-slate-900/55" />
      )}
      <div className="absolute rounded-xl bg-white p-4 shadow-2xl" style={{ width: POP_W, ...pop }}>
        <div className="mb-1 text-xs font-medium text-brand-700">{tour.title} · {index + 1} of {tour.steps.length}</div>
        <h3 className="text-base font-semibold text-slate-900">{step.title}</h3>
        <p className="mt-1 text-sm text-slate-600">{step.body}</p>
        <div className="mt-4 flex items-center gap-2">
          <button onClick={onEnd} className="text-sm text-slate-500 hover:text-slate-800">{last ? 'Close' : 'Skip tour'}</button>
          <div className="ml-auto flex gap-2">
            {index > 0 && (
              <button onClick={() => setIndex(index - 1)} className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50"><ArrowLeft size={14} /> Back</button>
            )}
            <button autoFocus onClick={() => (last ? onEnd() : setIndex(index + 1))} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700">
              {last ? 'Done' : 'Next'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
