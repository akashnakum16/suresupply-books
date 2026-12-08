import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Block } from './content';
import { Lightbulb, TriangleAlert } from 'lucide-react';

/** Renders **bold**, [label](/route) and [label](help:id) inside a line of help text. */
export function Inline({ text, onHelpLink }: { text: string; onHelpLink?: (id: string) => void }) {
  const parts: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|\[(.+?)\]\((.+?)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    if (m[1]) parts.push(<strong key={k++} className="font-semibold text-slate-900">{m[1]}</strong>);
    else if (m[3].startsWith('help:')) {
      const id = m[3].slice(5);
      parts.push(
        onHelpLink ? (
          <button key={k++} type="button" onClick={() => onHelpLink(id)} className="font-medium text-brand-700 underline-offset-2 hover:underline">{m[2]}</button>
        ) : (
          <Link key={k++} to={`/help/${id}`} className="font-medium text-brand-700 underline-offset-2 hover:underline">{m[2]}</Link>
        ),
      );
    } else parts.push(<Link key={k++} to={m[3]} className="font-medium text-brand-700 underline-offset-2 hover:underline">{m[2]}</Link>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts.map((p, i) => <Fragment key={i}>{p}</Fragment>)}</>;
}

export function Blocks({ blocks, onHelpLink }: { blocks: Block[]; onHelpLink?: (id: string) => void }) {
  return (
    <div className="space-y-3 text-sm leading-relaxed text-slate-700">
      {blocks.map((b, i) => {
        if ('p' in b) return <p key={i}><Inline text={b.p} onHelpLink={onHelpLink} /></p>;
        if ('h' in b) return <h3 key={i} className="pt-1 text-sm font-semibold text-slate-900">{b.h}</h3>;
        if ('list' in b)
          return (
            <ul key={i} className="list-disc space-y-1 pl-5">
              {b.list.map((t, j) => <li key={j}><Inline text={t} onHelpLink={onHelpLink} /></li>)}
            </ul>
          );
        if ('steps' in b) {
          let n = 0;
          return (
            <ol key={i} className="space-y-2">
              {b.steps.map((t, j) => {
                const sub = t.startsWith('  ');
                if (!sub) n++;
                return sub ? (
                  <li key={j} className="ml-9 list-disc text-slate-600"><Inline text={t.trim()} onHelpLink={onHelpLink} /></li>
                ) : (
                  <li key={j} className="flex gap-3">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand-50 text-[11px] font-semibold text-brand-700">{n}</span>
                    <span><Inline text={t} onHelpLink={onHelpLink} /></span>
                  </li>
                );
              })}
            </ol>
          );
        }
        if ('tip' in b)
          return (
            <div key={i} className="flex gap-2 rounded-lg border border-brand-100 bg-brand-50 px-3 py-2 text-brand-800">
              <Lightbulb size={16} className="mt-0.5 shrink-0" />
              <span><Inline text={b.tip} onHelpLink={onHelpLink} /></span>
            </div>
          );
        return (
          <div key={i} className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" />
            <span><Inline text={b.warn} onHelpLink={onHelpLink} /></span>
          </div>
        );
      })}
    </div>
  );
}
