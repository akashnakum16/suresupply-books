import { CheckCircle2, PlayCircle } from 'lucide-react';
import { Link } from 'react-router-dom';
import { PageHeader } from '../components/ui';
import { useCanOpen } from '../hooks';
import { useHelp } from './HelpProvider';
import { TOURS, type Tour } from './tours';

const GROUPS: Tour['group'][] = ['Getting started', 'Selling', 'Buying', 'Goods and stock', 'Money', 'Setup'];

/** Every guided tour in one place. Any user can open this page and start one; nothing to install or switch on. */
export default function ToursPage() {
  const { startTour } = useHelp();
  const canOpen = useCanOpen();
  // A tour is offered only when this build has the screen it walks through.
  const base = (p: string) => p.replace(/\/new$/, '');
  const tours = TOURS.filter((t) => canOpen(base(t.page)));
  const done = (id: string) => localStorage.getItem(`ssb.tour.${id}`) === '1';
  const doneCount = tours.filter((t) => done(t.id)).length;
  return (
    <div>
      <PageHeader
        title="Guided tours"
        subtitle="Each tour opens the real screen and points at each part in turn. Press Esc to stop at any time; nothing is saved by a tour."
        badge={<span className="rounded-full bg-brand-50 px-2.5 py-1 text-xs font-semibold text-brand-700">{doneCount} of {tours.length} done</span>}
      />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3">
        {GROUPS.flatMap((g) => tours.filter((t) => t.group === g)).map((t) => (
          <button
            key={t.id}
            onClick={() => startTour(t.id)}
            className="group flex flex-col items-start rounded-xl border border-line bg-white p-4 text-left shadow-[0_1px_2px_rgba(15,23,42,.04)] transition hover:-translate-y-px hover:border-brand-300 hover:shadow-md"
          >
            <div className="flex w-full items-center justify-between">
              <span className="flex items-center gap-2">
                <PlayCircle size={24} className="text-brand-600" />
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{t.group}</span>
              </span>
              {done(t.id) && <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700"><CheckCircle2 size={14} />Done</span>}
            </div>
            <div className="mt-2.5 text-[15px] font-semibold text-ink">{t.title}</div>
            <div className="mt-0.5 flex-1 text-[13px] leading-snug text-slate-500">{t.summary}</div>
            <div className="mt-3 flex w-full items-center justify-between text-xs text-slate-500">
              <span>{t.steps.length} steps · about {Math.max(1, Math.round(t.steps.length / 3))} min</span>
              <span className="font-semibold text-brand-700 group-hover:underline">{done(t.id) ? 'Take again' : 'Start tour'}</span>
            </div>
          </button>
        ))}
      </div>
      <p className="mt-6 text-[13px] text-slate-500">
        On a screen that has a tour, the <b>Tour</b> button at the top right starts it. Step-by-step articles for every task are in <Link to="/help" className="text-brand-700 hover:underline">Help & Tutorials</Link>, or press F1 on any screen.
      </p>
    </div>
  );
}
