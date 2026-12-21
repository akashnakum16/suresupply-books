// Connecting Claude Desktop to the app (Settings › Claude). Claude uses the person's own Claude plan, so no
// API key is needed. This file:
//  - keeps the connector token (userData/claude-connector-token, random, never in the books or backups),
//  - writes userData/claude-connector.json with the running app's address, for the bridge to read,
//  - on request, adds the "suresupply-books" entry to Claude Desktop's config (a copy of the old file is kept).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const NAME = 'suresupply-books';

function connectorToken(userData) {
  const f = path.join(userData, 'claude-connector-token');
  try {
    const t = fs.readFileSync(f, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(t)) return t;
  } catch {
    /* first run */
  }
  const t = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(f, t, { mode: 0o600 });
  return t;
}

const connectionFile = (userData) => path.join(userData, 'claude-connector.json');

function writeConnection(userData, baseUrl, token) {
  fs.writeFileSync(connectionFile(userData), JSON.stringify({ url: `${baseUrl}/mcp`, token, at: new Date().toISOString() }, null, 2), { mode: 0o600 });
}

/** Claude Desktop's config files: the normal install, and the Microsoft Store install's own copy. */
function claudeConfigFiles() {
  const out = [];
  if (process.platform === 'win32') {
    const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    out.push(path.join(roaming, 'Claude', 'claude_desktop_config.json'));
    const pk = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Packages');
    try {
      for (const d of fs.readdirSync(pk)) if (/^Claude_/i.test(d)) out.push(path.join(pk, d, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
    } catch {
      /* no Store apps */
    }
  } else if (process.platform === 'darwin') out.push(path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  else out.push(path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json'));
  return out;
}

/** The entry Claude Desktop needs: run this app's exe as Node with the bridge script. */
function serverEntry(execPath, userData, appRoot) {
  return {
    command: execPath,
    // Packaged builds keep the bridge outside app.asar (asarUnpack), so any Node can run it.
    args: [path.join(appRoot.replace(/app\.asar$/, 'app.asar.unpacked'), 'electron', 'claude-connector.cjs')],
    env: { ELECTRON_RUN_AS_NODE: '1', BOOKS_CONNECTOR_FILE: connectionFile(userData) },
  };
}

/** Adds (or refreshes) the entry in every Claude Desktop config found. Other entries are left as they are. */
function connectClaudeDesktop({ execPath, userData, appRoot }) {
  const entry = serverEntry(execPath, userData, appRoot);
  const files = claudeConfigFiles();
  const written = [];
  const errors = [];
  for (const f of files) {
    const dirExists = fs.existsSync(path.dirname(f));
    if (!dirExists && f !== files[0]) continue;
    try {
      let cfg = {};
      if (fs.existsSync(f)) {
        const raw = fs.readFileSync(f, 'utf8');
        try {
          cfg = raw.trim() ? JSON.parse(raw) : {};
        } catch {
          errors.push(`${f} is not valid JSON, so it was left alone. Fix or delete it, then press Connect again.`);
          continue;
        }
        fs.copyFileSync(f, `${f}.before-suresupply.bak`);
      } else fs.mkdirSync(path.dirname(f), { recursive: true });
      cfg.mcpServers = { ...(cfg.mcpServers || {}), [NAME]: entry };
      fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
      written.push(f);
    } catch (e) {
      errors.push(`${f}: ${e.message}`);
    }
  }
  return { written, errors, entry, snippet: JSON.stringify({ mcpServers: { [NAME]: entry } }, null, 2) };
}

function connectorStatus({ execPath, userData, appRoot }) {
  const files = claudeConfigFiles().filter((f) => fs.existsSync(f));
  let connected = false;
  for (const f of files) {
    try {
      const e = JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers?.[NAME];
      if (e && e.command === execPath) connected = true;
    } catch {
      /* unreadable */
    }
  }
  return { connected, claudeFound: files.length > 0 || fs.existsSync(path.dirname(claudeConfigFiles()[0])), snippet: JSON.stringify({ mcpServers: { [NAME]: serverEntry(execPath, userData, appRoot) } }, null, 2) };
}

/** Where Claude Desktop is usually installed. */
function claudeDesktopApps() {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return [path.join(local, 'AnthropicClaude', 'claude.exe'), path.join(local, 'Programs', 'Claude', 'Claude.exe'), path.join(local, 'Programs', 'claude-desktop', 'Claude.exe')];
  }
  if (process.platform === 'darwin') return ['/Applications/Claude.app', path.join(os.homedir(), 'Applications', 'Claude.app')];
  return [];
}

/** Brings up Claude Desktop: its program if found, else its claude:// link, else the download page. */
async function openClaudeDesktop(shell) {
  for (const p of claudeDesktopApps()) {
    if (fs.existsSync(p)) {
      const err = await shell.openPath(p);
      if (!err) return { opened: true };
    }
  }
  try {
    await shell.openExternal('claude://');
    return { opened: true };
  } catch {
    await shell.openExternal('https://claude.ai/download');
    return { opened: false, message: 'Claude Desktop was not found on this computer. The download page is open: install it, sign in, then press Connect Claude Desktop in Settings › Claude.' };
  }
}

module.exports = { openClaudeDesktop, connectorToken, writeConnection, connectClaudeDesktop, connectorStatus, claudeConfigFiles, serverEntry };
