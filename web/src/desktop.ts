// The Electron preload bridge (electron/preload.cjs). Undefined when the app runs in a browser.
export interface DesktopBridge {
  savePdf(meta: unknown): Promise<{ ok: boolean; path?: string }>;
  setDirty(labels: string[]): void;
  onClosing(fn: (info: { relaunch: boolean }) => void): () => void;
  appInfo(): Promise<{ desktop: true; version: string; dataDir: string; logDir: string }>;
  openFolder(which: 'data' | 'backups' | 'logs'): Promise<{ ok: boolean; error?: string }>;
  chooseFolder(current?: string): Promise<string | null>;
  chooseBackupFile(): Promise<string | null>;
  relaunch(): Promise<void>;
}

declare global {
  interface Window {
    books?: DesktopBridge;
  }
}

export const desktop = (): DesktopBridge | undefined => (typeof window !== 'undefined' ? window.books : undefined);
