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
  /** Saves a document's PDF into the archive and returns its path. */
  archiveDoc?(id: number): Promise<{ ok: boolean; path?: string }>;
  /** Reveals a file in Explorer. */
  showFile?(file: string): Promise<{ ok: boolean }>;
  /** Opens a wa.me or mailto: link with the PC's WhatsApp / mail program. Older builds lack it. */
  openExternal?(url: string): Promise<{ ok: boolean; error?: string }>;
  /** Free GSTIN look-up in the GST portal's own search page (user types the captcha). Older builds lack it. */
  gstPortalLookup?(gstin: string): Promise<{ ok: boolean; cancelled?: boolean; error?: string; data?: unknown }>;
  /** Claude Desktop connector (Settings › Claude). Older builds lack it. */
  claudeDesktopStatus?(): Promise<{ connected: boolean; claudeFound: boolean; snippet: string }>;
  connectClaudeDesktop?(): Promise<{ written: string[]; errors: string[]; snippet: string }>;
  openClaudeDesktop?(): Promise<{ opened: boolean; message?: string }>;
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
