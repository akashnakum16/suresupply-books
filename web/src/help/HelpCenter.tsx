import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Search, PlayCircle } from 'lucide-react';
import { ARTICLES, CATEGORIES, articleById, searchArticles } from './content';
import { TOURS } from './tours';
import { ArticleView, useHelp } from './HelpProvider';
import { cx } from '../components/ui';

/** The full manual: every task, grouped by area, searchable. */
export default function HelpCenter() {
  const { id } = useParams();
  const nav = useNavigate();
  const { startTour } = useHelp();
  const [q, setQ] = useState('');
  const results = useMemo(() => searchArticles(q), [q]);
  const current = id ? articleById(id) : undefined;

  return (
    <div className="mx-auto flex max-w-6xl flex-wrap gap-6">
      <aside className="w-full shrink-0 md:w-72">
        <h1 className="text-xl font-semibold">Help and tutorials</h1>
        <p className="mb-3 text-sm text-slate-500">How to do each job in SureSupply Books.</p>
        <label className="relative block">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            aria-label="Search help"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search: challan, GST, round-off…"
            className="h-9 w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-sm outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100"
          />
        </label>
        <nav className="mt-4 space-y-4" aria-label="Help topics">
          {CATEGORIES.map((c) => {
            const items = results.filter((a) => a.category === c);
            if (!items.length) return null;
            return (
              <div key={c}>
                <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{c}</div>
                {items.map((a) => (
                  <Link
                    key={a.id}
                    to={`/help/${a.id}`}
                    className={cx('block rounded-md px-2 py-1.5 text-sm', a.id === id ? 'bg-brand-50 font-medium text-brand-700' : 'text-slate-700 hover:bg-slate-100')}
                  >
                    {a.title}
                  </Link>
                ))}
              </div>
            );
          })}
          {!results.length && <p className="px-2 text-sm text-slate-500">Nothing matches “{q}”.</p>}
        </nav>
      </aside>

      <section className="min-w-0 flex-1 basis-[480px] rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        {current ? (
          <>
            <div className="mb-1 text-xs font-medium text-brand-700">{current.category}</div>
            <h2 className="mb-1 text-2xl font-bold">{current.title}</h2>
            <ArticleView a={current} onTour={startTour} onHelpLink={(x) => nav(`/help/${x}`)} />
          </>
        ) : (
          <div className="space-y-6">
            <div>
              <h2 className="text-lg font-semibold">Show me on screen</h2>
              <p className="text-sm text-slate-500">Guided walkthroughs point at each part of the real screen. <Link to="/tours" className="font-medium text-brand-700 hover:underline">See all {TOURS.length} tours</Link></p>
              <div className="mt-3 grid gap-3 sm:grid-cols-3">
                {TOURS.slice(0, 3).map((t) => (
                  <button key={t.id} onClick={() => startTour(t.id)} className="rounded-xl border border-slate-200 p-4 text-left hover:border-brand-200 hover:bg-brand-50">
                    <PlayCircle className="text-brand-600" size={22} />
                    <div className="mt-2 text-sm font-semibold">{t.title}</div>
                    <div className="text-xs text-slate-500">{t.steps.length} steps</div>
                  </button>
                ))}
              </div>
            </div>
            <div>
              <h2 className="text-lg font-semibold">Start here</h2>
              <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                {['import-excel', 'welcome', 'sales-flow', 'purchase-flow', 'purchase-bill', 'delivery-challan', 'returnables', 'routine'].map((x) => {
                  const a = ARTICLES.find((y) => y.id === x)!;
                  return (
                    <li key={x}>
                      <Link to={`/help/${x}`} className="block rounded-lg border border-slate-200 px-3 py-2.5 hover:border-brand-200 hover:bg-brand-50">
                        <div className="text-sm font-medium">{a.title}</div>
                        <div className="text-xs text-slate-500">{a.summary}</div>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
