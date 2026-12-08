// Which screens have unsaved changes, and when something was last saved.
// Plain module state with subscribe(), so it can be read from React and from the window-close path.

type Listener = () => void;

export interface SaveState {
  /** id -> label of each screen with unsaved changes, e.g. "Tax Invoice (new)". */
  dirty: Map<string, string>;
  /** Time of the last successful save anywhere in the app. */
  lastSavedAt: number | null;
  lastSavedLabel: string | null;
}

export function createSaveStore(onDirtyChange?: (labels: string[]) => void) {
  let state: SaveState = { dirty: new Map(), lastSavedAt: null, lastSavedLabel: null };
  const listeners = new Set<Listener>();
  const emit = () => listeners.forEach((l) => l());
  const labels = () => [...state.dirty.values()];

  return {
    get: () => state,
    labels,
    isDirty: () => state.dirty.size > 0,
    subscribe(l: Listener) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    setDirty(id: string, label: string | null) {
      const had = state.dirty.get(id);
      if (label === null ? had === undefined : had === label) return;
      const dirty = new Map(state.dirty);
      if (label === null) dirty.delete(id);
      else dirty.set(id, label);
      state = { ...state, dirty };
      onDirtyChange?.(labels());
      emit();
    },
    markSaved(label: string, at = Date.now()) {
      state = { ...state, lastSavedAt: at, lastSavedLabel: label };
      emit();
    },
  };
}

export type SaveStore = ReturnType<typeof createSaveStore>;
