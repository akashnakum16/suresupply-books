// View / Edit / Delete buttons for list rows, with a confirm before deleting.
import type { ReactNode } from 'react';
import { Eye, Pencil, Printer, Trash2 } from 'lucide-react';
import { api } from '../api';
import { ask, toast } from './Feedback';
import { cx } from './ui';

function IconBtn({ title, onClick, children, danger, disabled }: { title: string; onClick: () => void; children: ReactNode; danger?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cx(
        'inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 transition disabled:cursor-not-allowed disabled:opacity-30',
        danger ? 'hover:bg-red-50 hover:text-red-600' : 'hover:bg-slate-100 hover:text-brand-700',
      )}
    >
      {children}
    </button>
  );
}

export function RowActions({
  onView,
  onEdit,
  onDelete,
  onPrint,
  editTitle = 'Edit',
  deleteTitle = 'Delete',
  canEdit = true,
  canDelete = true,
  extra,
}: {
  onView?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onPrint?: () => void;
  editTitle?: string;
  deleteTitle?: string;
  canEdit?: boolean;
  canDelete?: boolean;
  extra?: ReactNode;
}) {
  return (
    <span className="flex items-center justify-end gap-0.5 whitespace-nowrap">
      {extra}
      {onView && <IconBtn title="View" onClick={onView}><Eye size={16} /></IconBtn>}
      {onPrint && <IconBtn title="Print / PDF" onClick={onPrint}><Printer size={16} /></IconBtn>}
      {onEdit && <IconBtn title={canEdit ? editTitle : 'Posted: open it and use Amend to change'} onClick={onEdit} disabled={!canEdit}><Pencil size={16} /></IconBtn>}
      {onDelete && <IconBtn title={canDelete ? deleteTitle : 'Posted documents are cancelled, not deleted'} onClick={onDelete} danger disabled={!canDelete}><Trash2 size={16} /></IconBtn>}
    </span>
  );
}

/**
 * Deletes a master record after asking. If it is used anywhere the server refuses, and the
 * user is offered to deactivate it instead (hidden from lists, history kept).
 */
export async function deleteMaster(kind: 'parties' | 'items' | 'accounts', row: { id: number; name: string }, onDone: () => void) {
  const { used } = await api.get<{ used: string[] }>(`/api/${kind}/${row.id}/usage`);
  if (used.length) {
    const k = await ask({
      title: `${row.name} is in use`,
      body: (
        <>
          It appears in {used.join(', ')}, so deleting it would break those records. You can deactivate it instead: it disappears from pick lists, and its history and
          reports stay as they are. You can reactivate it any time.
        </>
      ),
      buttons: [
        { key: 'cancel', label: 'Keep it' },
        { key: 'off', label: 'Deactivate', variant: 'primary' },
      ],
    });
    if (k !== 'off') return;
    await api.put(`/api/${kind}/${row.id}`, { active: 0 });
    toast(`${row.name} deactivated.`);
    onDone();
    return;
  }
  const k = await ask({
    title: `Delete ${row.name}?`,
    body: 'It is not used anywhere yet. This cannot be undone.',
    buttons: [
      { key: 'cancel', label: 'Cancel' },
      { key: 'del', label: 'Delete', variant: 'danger' },
    ],
  });
  if (k !== 'del') return;
  try {
    await api.del(`/api/${kind}/${row.id}`);
    toast(`${row.name} deleted.`);
    onDone();
  } catch (e) {
    toast((e as Error).message, 'error');
  }
}

/** Asks before deleting a draft document. Resolves true when deleted. */
export async function deleteDraftDoc(id: number, label: string) {
  const k = await ask({
    title: `Delete ${label}?`,
    body: 'It is still in progress, so it has no ledger, GST or stock entries and nothing else changes. This cannot be undone.',
    buttons: [
      { key: 'cancel', label: 'Keep it' },
      { key: 'del', label: 'Delete', variant: 'danger' },
    ],
  });
  if (k !== 'del') return false;
  await api.del(`/api/documents/${id}`);
  toast(`${label} deleted.`, 'info');
  return true;
}

/** Asks for a reason and cancels (voids) a posted document. Resolves true when cancelled. */
export async function cancelPostedDoc(id: number, label: string) {
  let reason = '';
  const k = await ask({
    title: `Cancel ${label}?`,
    body: (
      <div className="space-y-2">
        <p>A posted document is never deleted. Cancelling keeps its number in the register marked Cancelled, and reverses its ledger and stock entries. You cannot undo a cancel; to correct a document instead, use Amend.</p>
        <input
          autoFocus
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand-500"
          placeholder="Reason (e.g. wrong party, duplicate)"
          onChange={(e) => (reason = e.target.value)}
        />
      </div>
    ),
    buttons: [
      { key: 'keep', label: 'Keep it' },
      { key: 'go', label: 'Cancel document', variant: 'danger' },
    ],
    cancelKey: 'keep',
  });
  if (k !== 'go') return false;
  await api.post(`/api/documents/${id}/cancel`, { reason: reason.trim() || undefined });
  toast(`${label} cancelled.`, 'info');
  return true;
}

/** Asks before reopening a posted document as a draft. */
export async function confirmAmend(label: string) {
  const k = await ask({
    title: `Amend ${label}?`,
    body: 'It reopens as in progress with the same number. Its ledger and stock entries are taken out until you post it again.',
    buttons: [
      { key: 'no', label: 'Not now' },
      { key: 'yes', label: 'Reopen to edit', variant: 'primary' },
    ],
    cancelKey: 'no',
  });
  return k === 'yes';
}

/**
 * Asks for one line of text. Electron does not support window.prompt, so every
 * "type a reason / date" question goes through this instead. Resolves null on cancel.
 */
export async function askText(o: { title: string; body?: string; label: string; initial?: string; type?: 'text' | 'date'; ok?: string }) {
  let value = o.initial ?? '';
  const k = await ask({
    title: o.title,
    body: (
      <div className="space-y-2">
        {o.body && <p>{o.body}</p>}
        <label className="block text-xs font-medium text-slate-500">{o.label}</label>
        <input
          type={o.type ?? 'text'}
          defaultValue={value}
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand-500"
          onChange={(e) => (value = e.target.value)}
        />
      </div>
    ),
    buttons: [
      { key: 'cancel', label: 'Cancel' },
      { key: 'ok', label: o.ok ?? 'OK', variant: 'primary' },
    ],
  });
  return k === 'ok' ? value : null;
}
