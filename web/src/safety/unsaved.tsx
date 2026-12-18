// Unsaved-changes guard for forms.
//
//   const guard = useUnsavedChanges({ id: 'doc:new', label: 'New Tax Invoice', dirty, onSave });
//
// While `dirty` is true: leaving the screen inside the app asks Save / Discard / Stay; closing the
// desktop window warns (electron/main.cjs); closing a browser tab shows the browser's prompt.
// Call guard.allowNextNavigation() right before navigating away after a successful save.
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useBlocker } from 'react-router-dom';
import { createSaveStore } from './store';
import { desktop } from '../desktop';
import { ask } from '../components/Feedback';

export const saveStore = createSaveStore((labels) => desktop()?.setDirty(labels));

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    flushRecoveryCopies();
    // In the desktop app the window close is handled by the shell, which shows its own dialog.
    if (saveStore.isDirty() && !desktop()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

export const useSaveState = () => useSyncExternalStore(saveStore.subscribe, saveStore.get);

// Pending recovery writes, flushed when the app closes so the last keystrokes are kept.
const flushers = new Set<() => void>();
export function flushRecoveryCopies() {
  flushers.forEach((f) => f());
}

/** Runs `write` about a second after the last change while `active`, and on app close. */
export function useDebouncedWrite(active: boolean, write: () => void, deps: unknown[], ms = 800) {
  const fn = useRef(write);
  fn.current = write;
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => fn.current(), ms);
    const flush = () => fn.current();
    flushers.add(flush);
    return () => {
      clearTimeout(t);
      flushers.delete(flush);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ms, ...deps]);
}

let guardSeq = 0;

export function useUnsavedChanges(o: { id?: string; label: string; dirty: boolean; onSave?: () => Promise<boolean>; onDiscard?: () => void; onKeep?: () => Promise<boolean> }) {
  const idRef = useRef(o.id ?? `form${++guardSeq}`);
  const bypass = useRef(false);
  const latest = useRef(o);
  latest.current = o;

  useEffect(() => {
    const id = idRef.current;
    saveStore.setDirty(id, o.dirty ? o.label : null);
  }, [o.dirty, o.label]);
  useEffect(() => () => saveStore.setDirty(idRef.current, null), []);

  const blocker = useBlocker(
    useCallback(
      ({ currentLocation, nextLocation }: { currentLocation: { pathname: string; search: string }; nextLocation: { pathname: string; search: string } }) => {
        if (bypass.current) {
          bypass.current = false;
          return false;
        }
        return latest.current.dirty && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search);
      },
      [],
    ),
  );

  const blockerRef = useRef(blocker);
  blockerRef.current = blocker;
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    void (async () => {
      const cur = latest.current;
      const choice = await ask({
        title: 'Save your changes?',
        body: <>You have unsaved changes in <b>{cur.label}</b>. If you leave without saving, they are lost.</>,
        buttons: [
          { key: 'stay', label: 'Stay here', variant: 'ghost' },
          { key: 'discard', label: 'Leave without saving', variant: 'danger' },
          ...(cur.onKeep ? [{ key: 'draft', label: 'Save as in progress', variant: 'ghost' as const }] : []),
          ...(cur.onSave ? [{ key: 'save', label: 'Save and leave', variant: 'primary' as const }] : []),
        ],
        cancelKey: 'stay',
      });
      const b = blockerRef.current;
      if (b.state !== 'blocked') return;
      if (choice === 'discard') {
        cur.onDiscard?.();
        saveStore.setDirty(idRef.current, null);
        b.proceed();
      } else if ((choice === 'save' && cur.onSave) || (choice === 'draft' && cur.onKeep)) {
        const ok = await (choice === 'draft' ? cur.onKeep! : cur.onSave!)();
        const b2 = blockerRef.current;
        if (b2.state !== 'blocked') return;
        if (ok) {
          saveStore.setDirty(idRef.current, null);
          b2.proceed();
        } else b2.reset();
      } else b.reset();
    })();
  }, [blocker.state]);

  return {
    /** The next in-app navigation is not blocked (use after a save that navigates). */
    allowNextNavigation: () => {
      bypass.current = true;
    },
  };
}

/**
 * Dirty flag for an object being edited in a dialog: compares against the value it had when
 * the dialog opened (null means closed).
 */
export function useEditDirty<T>(value: T | null): boolean {
  const base = useRef<string | null>(null);
  if (value == null) base.current = null;
  else if (base.current == null) base.current = JSON.stringify(value);
  return value != null && base.current !== JSON.stringify(value);
}
