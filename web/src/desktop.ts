// The Electron preload bridge (electron/preload.cjs). Undefined when the app runs in a browser.
export interface DesktopBridge {
  savePdf(meta: unknown): Promise<{ ok: boolean; path?: string }>;
  setDirty(labels: string[]): void;
  onClosing(fn: (info: { relaunch: boolean; update?: boolean }) => void): () => void;
  appInfo(): Promise<{ desktop: true; version: string; dataDir: string; logDir: string }>;
  openFolder(which: 'data' | 'backups' | 'logs'): Promise<{ ok: boolean; error?: string }>;
  chooseFolder(current?: string): Promise<string | null>;
  chooseBackupFile(): Promise<string | null>;
  relaunch(): Promise<void>;
  /** Asks for a folder and moves the books there (closes and reopens the app). Older builds lack it. */
  moveData?(): Promise<{ ok: boolean; cancelled?: boolean; message?: string }>;
  updateState?(): Promise<UpdateState>;
  checkForUpdate?(): Promise<UpdateState>;
  installUpdate?(): Promise<boolean>;
  onUpdate?(fn: (s: UpdateState) => void): () => void;
  /** Free GSTIN look-up in the GST portal's own search page (user types the captcha). Older builds lack it. */
  gstPortalLookup?(gstin: string): Promise<{ ok: boolean; cancelled?: boolean; error?: string; data?: unknown }>;
}

export interface UpdateState {
  status: 'idle' | 'dev' | 'checking' | 'latest' | 'downloading' | 'ready' | 'error';
  version: string | null;
  current: string;
  progress: number;
  error: string | null;
}

declare global {
  interface Window {
    books?: DesktopBridge;
  }
}

export const desktop = (): DesktopBridge | undefined => (typeof window !== 'undefined' ? window.books : undefined);
