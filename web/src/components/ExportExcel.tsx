import { useState } from 'react';
import { Button } from './ui';

/** One column of an Excel sheet. Money is in paise; the server turns it into rupees. */
export interface XlsxColumn {
  key: string;
  label: string;
  type?: 'text' | 'money' | 'qty' | 'date' | 'number';
}
export interface XlsxSheet {
  name: string;
  columns: XlsxColumn[];
  /** Plain objects keyed by column key. */
  rows: readonly object[];
  totals?: Record<string, unknown>;
}
export interface XlsxSpec {
  title: string;
  subtitle?: string;
  sheets: XlsxSheet[];
}

/** Posts the report to the server and saves the real .xlsx it returns. */
export async function downloadXlsx(spec: XlsxSpec) {
  const res = await fetch('/api/export/xlsx', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(spec) });
  if (!res.ok) {
    let msg = `Export failed (${res.status})`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not json */
    }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') ?? '';
  const star = cd.match(/filename\*=UTF-8''([^;]+)/);
  const plain = cd.match(/filename="([^"]+)"/);
  const name = star ? decodeURIComponent(star[1]) : plain ? plain[1] : `${spec.title}.xlsx`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/**
 * "Export to Excel" button for any report. `build` makes the sheets (it may fetch first) from the data on screen
 * at the moment of the click, so the export always matches what the user sees.
 */
export function ExportExcel({ build, disabled, label = 'Export to Excel', size }: { build: () => XlsxSpec | null | undefined | Promise<XlsxSpec | null | undefined>; disabled?: boolean; label?: string; size?: 'sm' | 'md' }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        size={size}
        disabled={disabled || busy}
        title="Download this report as an Excel workbook (.xlsx)"
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const spec = await build();
            if (spec) await downloadXlsx(spec);
          } catch (e) {
            setErr((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Exporting…' : label}
      </Button>
      {err && <span className="text-xs text-red-600">{err}</span>}
    </span>
  );
}
