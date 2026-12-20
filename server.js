'use strict';

const express      = require('express');
const fs           = require('fs');
const path         = require('path');
const os           = require('os');
const http         = require('http');
const https        = require('https');
const { execSync } = require('child_process');
const { encode, encodeDeliverPair, listPropsBackups, restorePropsBackup, decodePresentationBuffer, readConfigPropCues, propBank } = require('./encode');
const { observeStyleChanges } = require('./styleSample');
const { extractScheme, listPresentations } = require('./extractScheme');
const { diffPresentations } = require('./diffPresentation');
const library              = require('./library');
const cloud                = require('./cloudSync');
const pro7v22              = require('./pro7v22');

const app  = express();
const PORT = process.env.PORT || 3000;

const DEFAULT_DIR = process.env.PRO7_DIR || path.join(os.homedir(), 'Documents', 'ProPresenter');
const DATA_DIR = process.env.DECKPRO_DATA_DIR ||
  path.join(os.homedir(), 'Library', 'Application Support', 'DeckPro');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

library.open();
cloud.init();

app.use(express.json({ limit: '20mb' }));

// ── Same-origin guard ─────────────────────────────────────────────────────
// The server binds to a fixed localhost port, which means any web page the
// user has open can reach it. Reject anything that didn't come from our own
// renderer: a bad Host header (DNS rebinding) or a foreign Origin (CSRF).
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

app.use((req, res, next) => {
  const hostname = (req.headers.host || '').replace(/:\d+$/, '');
  if (!LOCAL_HOSTS.has(hostname)) {
    return res.status(403).json({ ok: false, error: 'Forbidden host' });
  }
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try {
      const u = new URL(origin);
      ok = LOCAL_HOSTS.has(u.hostname) && u.port === String(req.socket.localPort);
    } catch (_) { ok = false; }
    if (!ok) return res.status(403).json({ ok: false, error: 'Forbidden origin' });
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readStateFile() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && parsed.state ? parsed.state : parsed;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function writeStateFile(state) {
  ensureDataDir();
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({
    savedAt: new Date().toISOString(),
    state,
  }, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

function activeLibraryPath(librariesDir, libraryOptions) {
  try {
    const libDataPath = path.join(librariesDir, 'LibraryData');
    if (fs.existsSync(libDataPath)) {
      const str = fs.readFileSync(libDataPath).toString('latin1');
      const match = str.match(/file:\/\/\/([^\x00-\x1f\x7f]+?Libraries\/[^\x00-\x1f\x7f]+?)\//);
      if (match) {
        const decoded = decodeURIComponent('/' + match[1]);
        if (fs.existsSync(decoded)) return decoded;
      }
    }
  } catch (_) {}

  try {
    const sorted = [...libraryOptions].sort((a, b) => {
      const ast = fs.statSync(a.path);
      const bst = fs.statSync(b.path);
      return bst.mtimeMs - ast.mtimeMs;
    });
    return sorted[0]?.path || '';
  } catch (_) {
    return libraryOptions[0]?.path || '';
  }
}

function pro7WorkspaceCandidates() {
  const base = path.join(os.homedir(), 'Library/Application Support/RenewedVision/ProPresenter');
  const out = [];
  const addCandidate = (root, dir) => {
    const librariesDir = path.join(dir, 'Libraries');
    const libraryOptions = fs.existsSync(librariesDir)
      ? fs.readdirSync(librariesDir, { withFileTypes: true })
          .filter(d => d.isDirectory())
          .map(d => ({ name: d.name, path: path.join(librariesDir, d.name), active: false }))
      : [];
    const active = activeLibraryPath(librariesDir, libraryOptions);
    for (const opt of libraryOptions) opt.active = opt.path === active;
    out.push({
      root,
      path: dir,
      exists: fs.existsSync(dir),
      propsConfigExists: fs.existsSync(path.join(dir, 'Configuration/Props')),
      librariesDir,
      libraries: libraryOptions.map(lib => lib.name),
      libraryOptions,
      activeLibrary: active,
    });
  };

  const documentsRoot = path.join(os.homedir(), 'Documents', 'ProPresenter');
  if (fs.existsSync(documentsRoot)) addCandidate('Documents', documentsRoot);

  for (const root of ['UserWorkspaces', 'Workspaces']) {
    const rootDir = path.join(base, root);
    if (!fs.existsSync(rootDir)) {
      out.push({ root, path: rootDir, exists: false, libraries: [] });
      continue;
    }
    const dirs = fs.readdirSync(rootDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && d.name.startsWith('ProPresenter'))
      .map(d => path.join(rootDir, d.name));
    for (const dir of dirs.length ? dirs : [path.join(rootDir, 'ProPresenter')]) {
      addCandidate(root, dir);
    }
  }
  return out;
}

// ── Durable app state ─────────────────────────────────────────────────────

app.get('/api/state', (req, res) => {
  try { res.json({ ok: true, state: readStateFile(), path: STATE_FILE }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/state', (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || typeof body.state !== 'object' || body.state === null) {
      return res.status(400).json({ ok: false, error: 'Missing state' });
    }
    writeStateFile(body.state);
    res.json({ ok: true, path: STATE_FILE });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.get('/api/setup/doctor', (req, res) => {
  try {
    ensureDataDir();
    const libStatus = library.getStatus();

    // Validate the saved pro7RootFolder from state (if any)
    let savedFolderStatus = null;
    try {
      const state = readStateFile();
      const savedRoot = state?.config?.pro7RootFolder || '';
      if (savedRoot) {
        const folderExists    = fs.existsSync(savedRoot);
        const propsConfigPath = path.join(savedRoot, 'Configuration/Props');
        const propsExists     = folderExists && fs.existsSync(propsConfigPath);
        savedFolderStatus = {
          path:        savedRoot,
          exists:      folderExists,
          propsExists,
          ready:       folderExists && propsExists,
          reason:      !folderExists ? 'Folder not found' :
                       !propsExists ? 'Missing Configuration/Props' : null,
        };
      }
    } catch (_) {}

    res.json({
      ok: true,
      deckpro: {
        dataDir: DATA_DIR,
        stateFile: STATE_FILE,
        stateFileExists: fs.existsSync(STATE_FILE),
        libraryDir: libStatus.libraryDir,
      },
      pro7: {
        candidates: pro7WorkspaceCandidates(),
        savedFolderStatus,
        // 22+: the folders above are the pre-22 copy Pro7 no longer reads.
        version: pro7v22.pro7AppVersion(),
        v22: pro7v22.isPro722(),
        workspaces: pro7v22.isPro722() ? pro7v22.listWorkspaces().map(({ rootPath, ...w }) => w) : [],
      },
    });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ── Deck Library ──────────────────────────────────────────────────────────

app.get('/api/library/status', (req, res) => {
  try { res.json(library.getStatus()); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/library/migrate', (req, res) => {
  try { res.json(library.importLegacy(req.body || {})); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/library/location', (req, res) => {
  try {
    const { folder, reset } = req.body || {};
    if (reset) return res.json(library.resetLocation());
    if (!folder) return res.status(400).json({ ok: false, error: 'Missing folder' });
    res.json(library.setLocation(folder));
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.get('/api/decks', (req, res) => {
  try { res.json({ ok: true, decks: library.listDecks() }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.get('/api/decks/:id', (req, res) => {
  try {
    const deck = library.getDeck(req.params.id);
    if (!deck) return res.status(404).json({ ok: false, error: 'Deck not found' });
    res.json({ ok: true, deck });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.put('/api/decks/:id', (req, res) => {
  try {
    const result = library.saveDeck({ id: req.params.id, ...(req.body || {}) });
    if (result.conflict) return res.status(409).json({ ok: false, ...result });
    if (!result.unchanged) cloud.nudge();
    res.json(result);
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/decks/:id/info', (req, res) => {
  try { res.json(library.updateDeckInfo(req.params.id, req.body || {})); cloud.nudge(); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/decks/:id/opened', (req, res) => {
  try { library.touchOpened(req.params.id); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/decks/:id/status', (req, res) => {
  try { res.json(library.setStatus(req.params.id, (req.body || {}).status)); cloud.nudge(); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/decks/:id/template', (req, res) => {
  try { res.json(library.setTemplate(req.params.id, (req.body || {}).isTemplate)); cloud.nudge(); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/decks/:id/duplicate', (req, res) => {
  try { res.json(library.duplicateDeck(req.params.id, (req.body || {}).newId)); cloud.nudge(); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.delete('/api/decks/:id', (req, res) => {
  try {
    const r = req.query.hard === '1' ? library.hardDelete(req.params.id) : library.setStatus(req.params.id, 'deleted');
    cloud.nudge();
    res.json(r);
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// Keeps the library's copy of a deck as "(conflicted copy)" before the open
// editor overwrites it — used when a synced edit from another Mac lands while
// this one also has unsaved changes.
app.post('/api/decks/:id/conflict-copy', (req, res) => {
  try {
    const newId = (req.body || {}).newId;
    const src = library.getDeck(req.params.id);
    if (!src || !newId) return res.status(400).json({ ok: false, error: 'Deck not found' });
    const title = `${src.title || 'Untitled'} (conflicted copy)`;
    const state = { ...(src.state || {}), currentDeckId: newId, config: { ...((src.state || {}).config || {}), messageTitle: title } };
    const r = library.saveDeck({ id: newId, series: src.series, title, date: src.date, speaker: src.speaker,
      schemeId: src.scheme_id, notesLink: src.notes_link, state });
    cloud.nudge();
    res.json({ ...r, id: newId, title });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ── DeckPro Cloud (account + sync) ────────────────────────────────────────
app.get('/api/cloud/status', (req, res) => res.json(cloud.getStatus(parseInt(req.query.since || '0', 10) || 0)));
app.post('/api/cloud/signin', async (req, res) => res.json(await cloud.startSignIn()));
app.post('/api/cloud/signin/cancel', (req, res) => { cloud.cancelSignIn(); res.json({ ok: true }); });
app.post('/api/cloud/signout', async (req, res) => res.json(await cloud.signOut()));
app.post('/api/cloud/sync', async (req, res) => { await cloud.syncNow(); res.json(cloud.getStatus()); });
app.get('/api/cloud/account', async (req, res) => res.json(await cloud.getAccount()));
app.post('/api/cloud/main', async (req, res) => res.json(await cloud.setMain((req.body || {}).main)));
app.post('/api/cloud/approve-push', async (req, res) => res.json(await cloud.approvePush()));
app.post('/api/cloud/mode', async (req, res) => res.json(await cloud.setMode((req.body || {}).mode)));
app.post('/api/cloud/take', async (req, res) => res.json(await cloud.takeOver()));
app.get('/api/cloud/settings', async (req, res) => res.json(await cloud.settingsPull()));
app.post('/api/cloud/settings', async (req, res) => {
  const { doc } = req.body || {};
  if (!doc || typeof doc !== 'object') return res.status(400).json({ ok: false, error: 'Missing doc' });
  res.json(await cloud.settingsPush(doc));
});

app.get('/api/history', (req, res) => {
  try {
    res.json({ ok: true, history: library.listGenerations({
      deckId: req.query.deckId || undefined,
      limit:  parseInt(req.query.limit) || 30,
    }) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/history', (req, res) => {
  try { res.json(library.recordGeneration(req.body || {})); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ── Browse folder (macOS only) ────────────────────────────────────────────

app.get('/api/browse-folder', (req, res) => {
  try {
    const chosen = execSync(
      `osascript -e 'POSIX path of (choose folder with prompt "Select output folder")'`
    ).toString().trim();
    res.json({ ok: true, folder: chosen });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── Speaker notes from files (not just Google Doc links) ───────────────────
// Browse… picks any notes file; "Google Drive…" opens the same picker in the
// Drive for desktop folder, where Google Docs sit as .gdoc shortcuts holding
// the doc's id. PDFs go to the PDF viewer; everything else becomes HTML for
// the notes view (Word/RTF/ODT/HTML through macOS textutil).
const NOTES_EXT = ['pdf', 'gdoc', 'docx', 'doc', 'rtf', 'rtfd', 'odt', 'html', 'htm', 'webarchive', 'txt', 'text', 'md', 'markdown'];
const notesExt = p => (String(p).match(/\.([a-z0-9]+)\/?$/i) || [])[1]?.toLowerCase() || '';

// Drive for desktop accounts on this Mac, e.g. "GoogleDrive-me@church.com".
// Copies Google leaves behind after a reinstall ("… (3-22-23 2:17 PM)") are skipped.
const CLOUD_ROOT = path.join(os.homedir(), 'Library', 'CloudStorage');
function googleDriveAccounts() {
  try { return fs.readdirSync(CLOUD_ROOT).filter(d => /^GoogleDrive-/.test(d) && !/\(/.test(d)).sort(); }
  catch { return []; }
}
// Where Google Drive… opens: the account's My Drive (the one picked in
// Preferences, else the first).
function googleDriveFolder(account) {
  const accts = googleDriveAccounts();
  const acct = accts.includes(account) ? account : accts[0];
  if (!acct) return null;
  const mine = path.join(CLOUD_ROOT, acct, 'My Drive');
  return fs.existsSync(mine) ? mine : path.join(CLOUD_ROOT, acct);
}
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

app.get('/api/notes/drive-accounts', (req, res) => {
  res.json({ ok: true, accounts: googleDriveAccounts().map(id => ({ id, email: id.replace(/^GoogleDrive-/, '') })) });
});

// ?drive=1 → Google Drive… ; ?start=<folder> opens there instead when it still
// exists (the folder set in Preferences, or the last one picked from).
// ?folder=1 picks a folder rather than a file (Preferences → Start in).
app.get('/api/notes/browse', (req, res) => {
  const drive = req.query.drive === '1';
  const pickFolder = req.query.folder === '1';
  const driveHome = drive ? googleDriveFolder(String(req.query.account || '')) : null;
  if (drive && !driveHome) return res.json({ ok: false, error: 'Google Drive for desktop isn\'t set up on this Mac. Install it from google.com/drive/download, or paste the doc\'s link instead.' });
  const wanted = String(req.query.start || '');
  const start = wanted && path.isAbsolute(wanted) && isDir(wanted) ? wanted : driveHome;
  const prompt = pickFolder ? 'Pick the folder to start in' : drive ? 'Pick speaker notes from Google Drive' : 'Pick speaker notes';
  const loc = start ? ` default location (POSIX file ${JSON.stringify(start)})` : '';
  require('child_process').execFile('osascript', ['-e', `POSIX path of (choose ${pickFolder ? 'folder' : 'file'} with prompt ${JSON.stringify(prompt)}${loc})`],
    { timeout: 300000 }, (err, out) => {
      if (err) return res.json({ ok: false, error: 'cancelled' });
      const p = String(out).trim().replace(/\/$/, '');
      if (pickFolder) return res.json({ ok: true, path: p });
      if (!NOTES_EXT.includes(notesExt(p))) return res.json({ ok: false, error: `DeckPro can't read .${notesExt(p) || '?'} files. Use a Google Doc, PDF, Word, RTF, text or Markdown file.` });
      res.json({ ok: true, path: p });
    });
});

function escHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function textToHtml(t) {
  return String(t).replace(/\r\n?/g, '\n').split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
    .map(p => `<p>${escHtml(p).replace(/\n/g, '<br>')}</p>`).join('\n');
}
// Markdown basics: headings, bullet/numbered lists, **bold**, *italic*.
function markdownToHtml(md) {
  const inline = s => escHtml(s).replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => `<b>${a || b}</b>`).replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, '$1<i>$2</i>');
  const out = [];
  let list = null;
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
  for (const line of String(md).replace(/\r\n?/g, '\n').split('\n')) {
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flush(); close(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); }
    else if ((m = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/))) {
      flush();
      const kind = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (list !== kind) { close(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(m[2])}</li>`);
    } else if (!line.trim()) { flush(); close(); }
    else { close(); para.push(line.trim()); }
  }
  flush(); close();
  return out.join('\n');
}
function notesFileToHtml(file, ext) {
  if (['txt', 'text'].includes(ext)) return Promise.resolve(textToHtml(fs.readFileSync(file, 'utf8')));
  if (['md', 'markdown'].includes(ext)) return Promise.resolve(markdownToHtml(fs.readFileSync(file, 'utf8')));
  return new Promise((resolve, reject) => {
    require('child_process').execFile('textutil', ['-convert', 'html', '-stdout', file], { maxBuffer: 60 * 1024 * 1024, timeout: 60000 },
      (err, out) => err ? reject(new Error(`Couldn't read that file (${err.message.split('\n')[0]})`)) : resolve(String(out)));
  });
}

app.get('/api/notes/local', async (req, res) => {
  const file = String(req.query.path || '');
  const ext = notesExt(file);
  if (!path.isAbsolute(file) || !NOTES_EXT.includes(ext)) return res.json({ ok: false, error: 'Not a notes file DeckPro can read' });
  if (!fs.existsSync(file)) return res.json({ ok: false, error: `Couldn't find ${path.basename(file)} — it may have been moved or renamed.` });
  try {
    if (ext === 'gdoc') {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      const id = j.doc_id || (String(j.url || '').match(/[?&]id=([\w-]+)|\/d\/([\w-]+)/) || []).slice(1).find(Boolean);
      if (!id) return res.json({ ok: false, error: 'That Google Doc shortcut has no doc id in it.' });
      return res.json({ ok: true, gdocUrl: `https://docs.google.com/document/d/${id}/edit` });
    }
    if (ext === 'pdf') { res.setHeader('Content-Type', 'application/pdf'); return fs.createReadStream(file).pipe(res); }
    res.json({ ok: true, html: await notesFileToHtml(file, ext), name: path.basename(file) });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// A file dropped on the panel (no path in the browser) — uploaded and converted.
app.post('/api/notes/convert', express.raw({ type: '*/*', limit: '60mb' }), async (req, res) => {
  const name = path.basename(String(req.query.name || 'notes.txt'));
  const ext = notesExt(name);
  if (!NOTES_EXT.includes(ext) || ['pdf', 'gdoc', 'rtfd'].includes(ext)) return res.json({ ok: false, error: `DeckPro can't read .${ext || '?'} files here.` });
  const tmp = path.join(os.tmpdir(), `deckpro-notes-${Date.now()}.${ext}`);
  try {
    fs.writeFileSync(tmp, req.body || Buffer.alloc(0));
    res.json({ ok: true, html: await notesFileToHtml(tmp, ext), name });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  } finally { fs.rm(tmp, { force: true }, () => {}); }
});

// ── Auto-scheme: derive a style scheme from a Pro7 presentation ─────────────
// Workflow: DeckPro exports a presentation, the user restyles it in Pro7, then
// imports it here so the edits become a scheme. See extractScheme.js.

app.get('/api/scheme/presentations', async (req, res) => {
  try {
    res.json({ ok: true, presentations: await listPresentations() });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.get('/api/scheme/browse', (req, res) => {
  try {
    const chosen = execSync(
      `osascript -e 'POSIX path of (choose file with prompt "Select a ProPresenter (.pro) presentation" of type {"pro"})'`,
      { timeout: 120000 }
    ).toString().trim();
    res.json({ ok: true, path: chosen });
  } catch (err) {
    // osascript exits non-zero when the user cancels — report cleanly
    res.json({ ok: false, error: 'cancelled' });
  }
});

app.post('/api/scheme/extract', async (req, res) => {
  try {
    const { path: filePath } = req.body;
    if (!filePath) return res.status(400).json({ ok: false, error: 'Missing path' });
    res.json(await extractScheme(filePath));
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.post('/api/reveal', (req, res) => {
  try {
    const { filePath } = req.body;
    if (!filePath) return res.status(400).json({ ok: false, error: 'Missing filePath' });
    execSync(`open -R "${filePath.replace(/"/g, '\\"')}"`, { timeout: 5000 });
    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// End-to-end test mode (scripts/e2e): the app must never see, quit or
// relaunch the real ProPresenter on the machine running the tests.
const E2E = process.env.DECKPRO_E2E === '1';

function pro7IsRunning() {
  if (E2E) return false;
  try {
    return execSync('pgrep -x ProPresenter', { timeout: 2000 }).toString().trim().length > 0;
  } catch (_) {
    return false; // pgrep exits 1 when no match
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Gracefully quit Pro7 and wait until the process is fully gone (so it flushes its config). */
/** Click "OK" on ProPresenter's "Are you sure you want to quit?" confirmation
 * dialog, if it's currently showing — lets the automated quit (for
 * auto-manage) proceed without someone at the keyboard to confirm it.
 * Requires Accessibility permission (System Settings → Privacy & Security →
 * Accessibility) for whatever process runs this — Terminal in dev, or
 * DeckPro.app itself once packaged/installed. Silently no-ops if the dialog
 * isn't showing, System Events can't see ProPresenter, or permission hasn't
 * been granted — those are all fine, just means quit proceeds without help. */
function dismissPro7QuitDialog() {
  try {
    execSync(`osascript -e '
      tell application "System Events"
        if exists (process "ProPresenter") then
          tell process "ProPresenter"
            if exists (button "OK" of window 1) then
              click button "OK" of window 1
            end if
          end tell
        end if
      end tell
    '`, { timeout: 3000 });
  } catch (_) { /* dialog not showing / no Accessibility permission — fine either way */ }
}

// Wait up to timeoutMs for ProPresenter to fully quit. Returns true if it
// closed, false if it timed out, or 'cancelled' if shouldCancel() went true
// mid-wait (the user hit Cancel). The timeout is generous on purpose — closing
// Pro7 by hand (dismissing its own prompts, letting it flush) can take a while,
// and giving up too early forced a needless retry; Cancel is the escape hatch
// for when they'd rather stop than wait.
// Bring ProPresenter to the front while DeckPro quits it, so its own "are you
// sure?" prompt is right there to click (on unless turned off in Preferences;
// the renderer reports the setting via POST /api/pro7/prefs).
app.get('/api/pro7/version', (req, res) => {
  res.json({ ok: true, version: pro7v22.pro7AppVersion(), v22: pro7v22.isPro722() });
});

let focusPro7OnQuit = true;
app.post('/api/pro7/prefs', (req, res) => {
  if (typeof req.body?.focusPro7OnQuit === 'boolean') focusPro7OnQuit = req.body.focusPro7OnQuit;
  res.json({ ok: true, focusPro7OnQuit });
});
function activatePro7() {
  if (!pro7IsRunning()) return;  // "activate" would launch it again
  try { execSync(`osascript -e 'tell application "ProPresenter" to activate'`, { timeout: 3000 }); }
  catch (_) { /* not running / no Automation permission — the quit still goes ahead */ }
}

async function quitPro7AndWait(timeoutMs = 60000, shouldCancel = null) {
  if (E2E || !pro7IsRunning()) return true;
  if (focusPro7OnQuit) activatePro7();
  try { execSync(`osascript -e 'tell application "ProPresenter" to quit'`, { timeout: 5000 }); }
  catch (_) { /* may already be quitting */ }
  if (focusPro7OnQuit) activatePro7();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shouldCancel && shouldCancel()) return 'cancelled';
    dismissPro7QuitDialog();
    await sleep(400);
    if (shouldCancel && shouldCancel()) return 'cancelled';
    if (!pro7IsRunning()) return true;
  }
  return !pro7IsRunning();
}

/** Relaunch Pro7 (fire and forget). */
function launchPro7() {
  if (E2E) return false;
  try { execSync(`open -a ProPresenter`, { timeout: 5000 }); return true; }
  catch (_) { return false; }
}

// Set true by POST /api/generate/cancel while an export is waiting for
// ProPresenter to close — the ONLY safe point to bail, since nothing has been
// written to the Pro7 config yet. Reset at the start of every export and
// ignored once the quit-wait has passed (a half-written config patch is worse
// than finishing).
let _exportCancelRequested = false;
app.post('/api/generate/cancel', (req, res) => {
  _exportCancelRequested = true;
  res.json({ ok: true });
});

app.get('/api/pro7/process', (req, res) => {
  res.json({ running: pro7IsRunning() });
});

// Proactively prompts for Accessibility permission (needed for
// dismissPro7QuitDialog's UI scripting) via Electron's own API, which shows
// macOS's real system dialog — rather than waiting for a real auto-manage
// quit to incidentally trigger it via a failed osascript call, by which
// point it's too late to help that attempt. No-ops outside Electron (dev
// mode via `node server.js`), where there's no systemPreferences to ask.
app.post('/api/request-accessibility', (req, res) => {
  try {
    const { systemPreferences } = require('electron');
    const trusted = systemPreferences.isTrustedAccessibilityClient(true);
    res.json({ ok: true, trusted });
  } catch (_) {
    res.json({ ok: true, trusted: null }); // standalone server — nothing to ask
  }
});

// ── Pro7 config backups (safety net for the Props patch) ──────────────────
app.get('/api/pro7/backups', (req, res) => {
  try { res.json({ ok: true, backups: listPropsBackups() }); }
  catch (err) { res.json({ ok: false, error: err.message }); }
});

app.post('/api/pro7/restore', async (req, res) => {
  try {
    const { file, autoManage } = req.body || {};
    if (!file) return res.status(400).json({ ok: false, error: 'Missing backup file' });
    const wasRunning = pro7IsRunning();
    let relaunched = false;
    if (wasRunning) {
      if (!autoManage) return res.json({ ok: false, pro7Running: true });
      const quit = await quitPro7AndWait();
      if (!quit) return res.json({ ok: false, error: 'Could not close ProPresenter — close it manually and retry.' });
    }
    restorePropsBackup(file);
    if (wasRunning && autoManage) relaunched = launchPro7();
    res.json({ ok: true, relaunched });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Pro7 Network API proxy ────────────────────────────────────────────────

function pro7Fetch(pro7Port, password, urlPath) {
  return new Promise((resolve, reject) => {
    const auth = password ? Buffer.from(`:${password}`).toString('base64') : null;
    const options = {
      hostname: '127.0.0.1',
      port: pro7Port,
      path: urlPath,
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'DeckPro/2.0',
        'Connection': 'close',
        ...(auth ? { 'Authorization': `Basic ${auth}` } : {}),
      },
      timeout: 3000,
    };
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}

app.get('/api/pro7/status', async (req, res) => {
  const port     = parseInt(req.query.port) || 1025;
  const password = req.query.password || '';
  try {
    const r = await pro7Fetch(port, password, '/version');
    res.json({ ok: true, connected: r.status === 200, data: r.body });
  } catch (err) {
    res.json({ ok: false, connected: false, error: err.message });
  }
});

app.get('/api/pro7/macros', async (req, res) => {
  const port     = parseInt(req.query.port) || 1025;
  const password = req.query.password || '';
  try {
    const r = await pro7Fetch(port, password, '/v1/macros');
    if (r.status !== 200) return res.json({ ok: false, error: `Pro7 returned ${r.status}` });
    res.json({ ok: true, macros: r.body });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.get('/api/pro7/stage-layouts', async (req, res) => {
  const port     = parseInt(req.query.port) || 1025;
  const password = req.query.password || '';
  try {
    const r = await pro7Fetch(port, password, '/v1/stage/layouts');
    if (r.status !== 200) return res.json({ ok: false, error: `Pro7 returned ${r.status}` });
    res.json({ ok: true, layouts: r.body });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.get('/api/pro7/stage-screens', async (req, res) => {
  const port     = parseInt(req.query.port) || 1025;
  const password = req.query.password || '';
  try {
    const r = await pro7Fetch(port, password, '/v1/stage/screens');
    if (r.status !== 200) return res.json({ ok: false, error: `Pro7 returned ${r.status}` });
    res.json({ ok: true, screens: r.body });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.get('/api/pro7/props', async (req, res) => {
  const port     = parseInt(req.query.port) || 1025;
  const password = req.query.password || '';
  try {
    const r = await pro7Fetch(port, password, '/v1/props');
    if (r.status !== 200) return res.json({ ok: false, error: `Pro7 returned ${r.status}` });
    res.json({ ok: true, props: r.body });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── System font scanner ───────────────────────────────────────────────────

let _fontCache    = null;
let _fontMapCache = null;

app.get('/api/fonts', (req, res) => {
  if (_fontCache && !req.query.refresh) return res.json({ ok: true, fonts: _fontCache, fontMap: _fontMapCache, cached: true });
  try {
    const raw  = execSync('system_profiler SPFontsDataType -json', { timeout: 20000, maxBuffer: 20 * 1024 * 1024 }).toString();
    const data = JSON.parse(raw);
    const fontMap = {};  // family → [{ style, postscript }]
    const fontSet = new Set();
    for (const entry of (data?.SPFontsDataType || [])) {
      for (const tf of (entry.typefaces || [])) {
        const ps     = tf._name;          // PostScript name
        const family = tf.family || ps;
        const style  = tf.style  || 'Regular';
        if (!ps) continue;
        fontSet.add(ps);
        if (!fontMap[family]) fontMap[family] = [];
        fontMap[family].push({ style, postscript: ps });
      }
    }
    // Deduplicate and sort styles within each family
    for (const fam of Object.keys(fontMap)) {
      const seen = new Set();
      fontMap[fam] = fontMap[fam]
        .filter(({ postscript }) => seen.has(postscript) ? false : seen.add(postscript))
        .sort((a, b) => a.style.localeCompare(b.style));
    }
    _fontCache    = [...fontSet].sort((a, b) => a.localeCompare(b));
    _fontMapCache = fontMap;
    res.json({ ok: true, fonts: _fontCache, fontMap: _fontMapCache });
  } catch (err) {
    res.json({ ok: false, error: err.message, fonts: [], fontMap: {} });
  }
});

// ── API.Bible proxy ───────────────────────────────────────────────────────

function bibleFetch(apiKey, urlPath) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'rest.api.bible',
      port: 443,
      path: urlPath,
      method: 'GET',
      headers: { 'api-key': apiKey, 'Accept': 'application/json' },
      timeout: 8000,
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}

app.get('/api/bible/bibles', async (req, res) => {
  const apiKey = req.query.apiKey || '';
  if (!apiKey) return res.json({ ok: false, error: 'No API key' });
  try {
    const r = await bibleFetch(apiKey, '/v1/bibles?language=eng&include-full-details=false');
    if (r.status !== 200) return res.json({ ok: false, error: `API.Bible returned ${r.status}` });
    const bibles = (r.body.data || []).map(b => ({
      id:                b.id,
      name:              b.name,
      nameLocal:         b.nameLocal,
      abbreviation:      b.abbreviation,
      abbreviationLocal: b.abbreviationLocal,
    }));
    res.json({ ok: true, bibles });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// Map common book names → OSIS IDs
const BOOK_MAP = {
  'genesis':'GEN','exodus':'EXO','leviticus':'LEV','numbers':'NUM','deuteronomy':'DEU',
  'joshua':'JOS','judges':'JDG','ruth':'RUT','1 samuel':'1SA','2 samuel':'2SA',
  '1 kings':'1KI','2 kings':'2KI','1 chronicles':'1CH','2 chronicles':'2CH',
  'ezra':'EZR','nehemiah':'NEH','esther':'EST','job':'JOB','psalms':'PSA','psalm':'PSA',
  'proverbs':'PRO','ecclesiastes':'ECC','song of solomon':'SNG','song of songs':'SNG',
  'isaiah':'ISA','jeremiah':'JER','lamentations':'LAM','ezekiel':'EZK','daniel':'DAN',
  'hosea':'HOS','joel':'JOL','amos':'AMO','obadiah':'OBA','jonah':'JON','micah':'MIC',
  'nahum':'NAM','habakkuk':'HAB','zephaniah':'ZEP','haggai':'HAG','zechariah':'ZEC',
  'malachi':'MAL','matthew':'MAT','mark':'MRK','luke':'LUK','john':'JHN','acts':'ACT',
  'romans':'ROM','1 corinthians':'1CO','2 corinthians':'2CO','galatians':'GAL',
  'ephesians':'EPH','philippians':'PHP','colossians':'COL','1 thessalonians':'1TH',
  '2 thessalonians':'2TH','1 timothy':'1TI','2 timothy':'2TI','titus':'TIT',
  'philemon':'PHM','hebrews':'HEB','james':'JAS','1 peter':'1PE','2 peter':'2PE',
  '1 john':'1JN','2 john':'2JN','3 john':'3JN','jude':'JUD','revelation':'REV',
};

function refToOsis(ref) {
  // e.g. "John 3:16", "1 Corinthians 13:4-7", "Psalm 23"
  const m = ref.trim().match(/^(.+?)\s+(\d+)(?::(\d+)(?:-(\d+))?)?$/i);
  if (!m) return null;
  const [, book, chap, startV, endV] = m;
  const osis = BOOK_MAP[book.toLowerCase().trim()];
  if (!osis) return null;
  if (!startV) return `${osis}.${chap}`;
  const start = `${osis}.${chap}.${startV}`;
  const end   = endV ? `${osis}.${chap}.${endV}` : start;
  return start === end ? start : `${start}-${end}`;
}

app.get('/api/bible/search', async (req, res) => {
  const { apiKey, bibleId, ref } = req.query;
  const verseNumbers = req.query.verseNumbers === '1' || req.query.verseNumbers === 'true';
  if (!apiKey || !bibleId || !ref) return res.json({ ok: false, error: 'Missing params' });

  const passageId = refToOsis(ref);
  if (!passageId) return res.json({ ok: false, error: `Couldn't parse reference: "${ref}". Try "John 3:16" format.` });

  try {
    // Request HTML, not text — HTML carries poetry structure (<p class="q1">/<p class="q2"> per line),
    // which lets us preserve hard line breaks. Plain-text mode flattens poetry into one paragraph.
    // When verse numbers are wanted, ask the API to include them so we can mark verse boundaries.
    const vn = verseNumbers ? 'true' : 'false';
    const qs = `content-type=html&include-notes=false&include-titles=false&include-chapter-numbers=false&include-verse-numbers=${vn}&include-verse-spans=false`;
    const urlPath = `/v1/bibles/${encodeURIComponent(bibleId)}/passages/${encodeURIComponent(passageId)}?${qs}`;
    const r = await bibleFetch(apiKey, urlPath);
    if (r.status !== 200) return res.json({ ok: false, error: `API.Bible returned ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}` });

    const raw  = r.body.data?.content || '';
    const text = htmlPassageToText(raw, verseNumbers);
    const reference = r.body.data?.reference || ref;

    if (!text) return res.json({ ok: false, error: 'No text returned for that passage' });
    res.json({ ok: true, text, reference });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// The same verses in NKJV, which capitalizes He/Him/His for God, as a guide for
// divine-pronoun caps (public/divineCaps.js lines the user's pronouns up with
// these). Only compared against, never shown or exported. bolls.life is free
// and needs no key; chapters are cached for the session.
const BOOK_ORDER = [...new Set(Object.values(BOOK_MAP))];
const _refChapters = new Map();
function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 6000, headers: { 'User-Agent': 'DeckPro' } }, r => {
      let data = '';
      r.on('data', c => { data += c; if (data.length > 2e6) req.destroy(new Error('too large')); });
      r.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
app.get('/api/bible/divine-ref', async (req, res) => {
  const m = String(req.query.ref || '').trim().match(/^(.+?)\s+(\d+)(?::(\d+)(?:[-–](\d+))?)?$/);
  const osis = m && BOOK_MAP[m[1].toLowerCase().trim()];
  if (!osis) return res.json({ ok: false, error: 'Unknown reference' });
  const book = BOOK_ORDER.indexOf(osis) + 1, chap = +m[2];
  const from = m[3] ? +m[3] : 1, to = m[4] ? +m[4] : m[3] ? +m[3] : Infinity;
  const key = `NKJV/${book}/${chap}`;
  try {
    if (!_refChapters.has(key)) {
      const verses = await fetchJson(`https://bolls.life/get-text/${key}/`);
      if (!Array.isArray(verses) || !verses.length) return res.json({ ok: false, error: 'No reference text' });
      _refChapters.set(key, verses);
    }
    const text = _refChapters.get(key)
      .filter(v => v.verse >= from && v.verse <= to)
      .map(v => String(v.text || '').replace(/<S>\d+<\/S>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
      .join('\n');
    res.json(text ? { ok: true, text } : { ok: false, error: 'No reference text' });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

/**
 * Convert an API.Bible passage HTML fragment to plain text, preserving hard line
 * breaks. Each block (<p>, including poetry lines <p class="q1/q2">) and each <br>
 * becomes a newline; runs of horizontal whitespace collapse but newlines are kept.
 */
function htmlPassageToText(html, markVerses = false) {
  let s = String(html || '');
  if (markVerses) {
    // API.Bible wraps verse numbers in <span ... class="v">N</span>. Convert each
    // to a sentinel N so the client can split text into verse-number spans.
    s = s.replace(/<span[^>]*class="[^"]*\bv\b[^"]*"[^>]*>\s*([\d–-]+)\s*<\/span>/gi,
      (_, num) => `${num}`);
  }
  return s
    .replace(/<\/(p|div|h[1-6]|li|blockquote)>/gi, '\n')  // block ends → newline
    .replace(/<br\s*\/?>/gi, '\n')                          // explicit breaks → newline
    .replace(/<[^>]+>/g, '')                                // strip remaining tags
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/[ \t\f\v]+/g, ' ')      // collapse horizontal whitespace only
    .replace(/ *\n */g, '\n')          // trim spaces around newlines
    .replace(/\n{3,}/g, '\n\n')        // cap consecutive blank lines
    .trim();
}

// ── Google Drive PDF proxy ────────────────────────────────────────────────

function parseGdriveId(url) {
  // Google Docs: /document/d/{ID}/
  let m = url.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return { id: m[1], type: 'doc' };
  // Drive file: /file/d/{ID}/ or /d/{ID}/
  m = url.match(/\/(?:file\/)?d\/([a-zA-Z0-9_-]+)/);
  if (m) return { id: m[1], type: 'file' };
  // open?id= or export?id=
  m = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (m) return { id: m[1], type: 'file' };
  return null;
}

function resolveRedirect(currentUrl, location) {
  try { return new URL(location, currentUrl).toString(); }
  catch (_) { return location; }
}

function isHttpsUrl(url) {
  try { return new URL(url).protocol === 'https:'; }
  catch (_) { return false; }
}

function googleHtmlExportError(html, finalUrl = '') {
  const sample = String(html || '').slice(0, 200000);
  const lower = sample.toLowerCase();
  if (/accounts\.google\.com|servicelogin/i.test(finalUrl) || /<title>\s*sign in/i.test(sample)) {
    return 'Google is asking DeckPro to sign in. Share the doc as "Anyone with the link can view", then try again.';
  }
  if (lower.includes('you need access') || lower.includes('request access') ||
      lower.includes('access denied') || lower.includes('not authorized') ||
      lower.includes('permission denied')) {
    return 'Google did not allow DeckPro to export that doc. Share it as "Anyone with the link can view", then try again.';
  }
  return null;
}

app.get('/api/gdrive-pdf', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ ok: false, error: 'Missing url' });

  const parsed = parseGdriveId(url);
  if (!parsed) return res.status(400).json({ ok: false, error: 'Could not parse a Google Drive file ID from that URL' });

  const fetchUrl = parsed.type === 'doc'
    ? `https://docs.google.com/document/d/${parsed.id}/export?format=pdf`
    : `https://drive.google.com/uc?export=download&id=${parsed.id}`;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const doRequest = (targetUrl, redirectCount = 0) => {
        try {
          if (redirectCount > 5) return fail(new Error('Too many redirects'));
          const absoluteUrl = new URL(targetUrl).toString();
          const mod = isHttpsUrl(absoluteUrl) ? https : http;
          const req2 = mod.get(absoluteUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            timeout: 15000,
          }, (r) => {
            try {
              if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
                r.resume();
                doRequest(resolveRedirect(absoluteUrl, r.headers.location), redirectCount + 1);
                return;
              }
              if (r.statusCode !== 200) {
                r.resume();
                return fail(new Error(`Google returned ${r.statusCode} — make sure the file is shared "Anyone with the link"`));
              }
              const ct = r.headers['content-type'] || '';
              if (!ct.includes('pdf')) {
                r.resume();
                return fail(new Error('The link did not return a PDF. Make sure the file is shared "Anyone with the link" and is a Google Doc or PDF.'));
              }
              res.setHeader('Content-Type', 'application/pdf');
              res.setHeader('Content-Disposition', 'inline; filename="notes.pdf"');
              r.pipe(res);
              r.on('end', done);
              r.on('error', fail);
            } catch (err) {
              r.resume();
              fail(err);
            }
          });
          req2.on('timeout', () => { req2.destroy(); fail(new Error('Request timed out')); });
          req2.on('error', fail);
        } catch (err) {
          fail(err);
        }
      };
      doRequest(fetchUrl);
    });
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ ok: false, error: err.message });
  }
});

// ── Google sign-in (Speaker Notes Drive picker) ───────────────────────────
const googleAuth = require('./googleAuth')(app, DATA_DIR);

// ── Google Doc → HTML intake (rich Smart Notes) ───────────────────────────
// Returns the doc as structured HTML so the client can render it in DeckPro's
// own DOM and scan/suggest/drag/link. PDFs stay on the iframe viewer.
// Cap on a fetched Google Doc's HTML export. Docs inline their images as base64,
// which bloats the HTML far past the doc's visible length, so a big sermon doc
// with a few images can run tens of MB. Kept generous but bounded so a runaway
// response can't exhaust memory.
const GDRIVE_HTML_MAX_MB = 50;

// One HTML fetch from Google (follows redirects, size-capped, sign-in pages
// reported as errors). Shared by the whole-doc and per-tab exports.
function fetchGoogleHtml(url, token) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const doRequest = (targetUrl, redirectCount = 0) => {
      try {
        if (redirectCount > 5) return fail(new Error('Too many redirects'));
        const absoluteUrl = new URL(targetUrl).toString();
        const mod = isHttpsUrl(absoluteUrl) ? https : http;
        // The sign-in token only ever goes to Google's own hosts.
        const authHdr = token && /(^|\.)(google|googleapis)\.com$/.test(new URL(absoluteUrl).hostname) ? { Authorization: `Bearer ${token}` } : {};
        const r2 = mod.get(absoluteUrl, { headers: { 'User-Agent': 'Mozilla/5.0', ...authHdr }, timeout: 15000 }, (r) => {
          try {
            if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
              r.resume();
              doRequest(resolveRedirect(absoluteUrl, r.headers.location), redirectCount + 1);
              return;
            }
            if (r.statusCode !== 200) {
              r.resume();
              return fail(new Error(token
                ? `Google returned ${r.statusCode} — pick the doc with Google Drive… so DeckPro can open it`
                : `Google returned ${r.statusCode} — make sure the doc is shared "Anyone with the link"`));
            }
            const ct = r.headers['content-type'] || '';
            if (!ct.includes('html')) {
              r.resume();
              return fail(new Error('That link did not return a Google Doc. Share it "Anyone with the link" and use the /document/d/… URL.'));
            }
            let buf = '';
            r.setEncoding('utf8');
            r.on('data', d => {
              buf += d;
              if (buf.length > GDRIVE_HTML_MAX_MB * 1024 * 1024) {
                fail(new Error(`Doc too large (over ${GDRIVE_HTML_MAX_MB} MB)`));
                r.destroy();
              }
            });
            r.on('end', () => {
              try {
                const exportError = googleHtmlExportError(buf, absoluteUrl);
                if (exportError) return fail(new Error(exportError));
                done(buf);
              } catch (err) {
                fail(err);
              }
            });
            r.on('error', fail);
          } catch (err) {
            r.resume();
            fail(err);
          }
        });
        r2.on('timeout', () => { r2.destroy(); fail(new Error('Request timed out')); });
        r2.on('error', fail);
      } catch (err) {
        fail(err);
      }
    };
    doRequest(url);
    });
}

// A Doc's tabs, in order, from its public /edit page: the first tab's title is
// in the "mkch" chunk (its id is t.0) and each added tab is an "ac" chunk
// [id, [1, title], …]. Empty when the page can't be read (single-tab fallback).
async function listGoogleDocTabs(base) {
  const page = await fetchGoogleHtml(`${base}/edit`);
  const tabs = [];
  const first = page.match(/"ty":"mkch","d":\[\[1,("(?:[^"\\]|\\.)*")\]\]/);
  tabs.push({ id: 't.0', title: first ? JSON.parse(first[1]) : 'Tab 1' });
  for (const m of page.matchAll(/"ty":"ac","d":\["(t\.[A-Za-z0-9_-]+)",\[1,("(?:[^"\\]|\\.)*")\]/g)) {
    if (!tabs.some(t => t.id === m[1])) tabs.push({ id: m[1], title: JSON.parse(m[2]) });
  }
  return tabs;
}

// Signed in: the Doc's tabs from the Docs API (nested tabs flattened in order).
function fetchGoogleJson(url, token) {
  return new Promise((resolve, reject) => {
    const r = https.get(url, { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }, res => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', d => { buf += d; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(buf); } catch (_) {}
        if (res.statusCode !== 200) return reject(new Error((j && j.error && j.error.message) || `Google returned ${res.statusCode}`));
        resolve(j);
      });
    });
    r.on('timeout', () => { r.destroy(); reject(new Error('Request timed out')); });
    r.on('error', reject);
  });
}
async function listGoogleDocTabsApi(id, token) {
  const nest = 'tabProperties(tabId,title),childTabs(tabProperties(tabId,title),childTabs(tabProperties(tabId,title)))';
  const j = await fetchGoogleJson(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(id)}?includeTabsContent=true&fields=${encodeURIComponent(`tabs(${nest})`)}`, token);
  const out = [];
  const walk = list => (list || []).forEach(t => {
    if (t.tabProperties) out.push({ id: t.tabProperties.tabId, title: t.tabProperties.title || '' });
    walk(t.childTabs);
  });
  walk(j.tabs);
  return out;
}

// Visible text of an exported Doc, for comparing two exports.
function googleHtmlText(html) {
  return String(html || '').replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

app.get('/api/gdrive-html', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ ok: false, error: 'Missing url' });

  const parsed = parseGdriveId(url);
  if (!parsed) return res.status(400).json({ ok: false, error: 'Could not parse a Google Drive file ID from that URL' });
  if (parsed.type !== 'doc') {
    return res.json({ ok: false, error: 'Rich notes need a Google Doc (a /document/d/… link). Other files still load as a PDF.' });
  }

  const base = `https://docs.google.com/document/d/${parsed.id}`;
  // Signed in with Google (Speaker Notes → Google Drive…): open the doc as
  // the user, so it needn't be shared publicly. Falls back to the public
  // link when the sign-in can't open it (a doc pasted, never picked).
  let token = null;
  try { token = await googleAuth.accessToken(); } catch (_) { token = null; }
  try {
    let html;
    if (token) {
      try { html = await fetchGoogleHtml(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(parsed.id)}/export?mimeType=text/html`, token); }
      catch (_) { token = null; }
    }
    if (!html) html = await fetchGoogleHtml(`${base}/export?format=html`);
    // Docs with tabs: the plain export runs every tab together with no break,
    // so fetch each tab on its own (export?tab=) and send them separately.
    let tabs = null;
    try {
      let list = null;
      if (token) list = await listGoogleDocTabsApi(parsed.id, token).catch(() => null);
      if (!list) list = await listGoogleDocTabs(base);
      if (list.length > 1) {
        const got = await Promise.all(list.map(t => fetchGoogleHtml(`${base}/export?format=html&tab=${encodeURIComponent(t.id)}`, token)
          .then(h => ({ ...t, html: h })).catch(() => null)));
        // An unknown tab id exports the first tab, so drop repeats of it.
        const first = got[0] && googleHtmlText(got[0].html);
        tabs = got.filter((t, i) => t && (i === 0 || googleHtmlText(t.html) !== first));
        if (tabs.length < 2) tabs = null;
      }
    } catch (_) { tabs = null; }
    res.json({ ok: true, html, id: parsed.id, ...(tabs ? { tabs } : {}) });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// ── Self-update via GitHub Releases ───────────────────────────────────────

const pkg = require('./package.json');
const fsu = require('fs');

function repoSlug() {
  const r = pkg.repository || '';
  const m = String(r.url || r).match(/github(?:\.com)?[:/]+([^/]+\/[^/.]+)/);
  return m ? m[1] : null;
}

// Semver-ish compare that understands pre-releases: 4.41.0-beta.2 sorts
// after 4.41.0-beta.1 and before 4.41.0 (a release beats its own betas).
function cmpVer(a, b) {
  const parse = v => {
    const [core, pre = ''] = String(v).replace(/^v/, '').split('-');
    return { core: core.split('.').map(n => Number(n) || 0), pre: pre ? pre.split('.') : [] };
  };
  const A = parse(a), B = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((A.core[i] || 0) !== (B.core[i] || 0)) return (A.core[i] || 0) - (B.core[i] || 0);
  }
  if (!A.pre.length || !B.pre.length) return B.pre.length - A.pre.length; // release > pre-release
  for (let i = 0; i < Math.max(A.pre.length, B.pre.length); i++) {
    const x = A.pre[i], y = B.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (!nx && x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function httpsGetJson(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects'));
    const req = https.get(url, {
      headers: { 'User-Agent': 'DeckPro', 'Accept': 'application/vnd.github+json' },
      timeout: 10000,
    }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        return resolve(httpsGetJson(r.headers.location, redirects + 1));
      }
      let data = '';
      r.on('data', c => data += c);
      r.on('end', () => {
        if (r.statusCode !== 200) return reject(new Error(`GitHub returned ${r.statusCode}`));
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function downloadFile(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects'));
    const req = https.get(url, { headers: { 'User-Agent': 'DeckPro' }, timeout: 120000 }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        return resolve(downloadFile(r.headers.location, dest, redirects + 1));
      }
      if (r.statusCode !== 200) { r.resume(); return reject(new Error(`Download failed: ${r.statusCode}`)); }
      const out = fsu.createWriteStream(dest);
      r.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Download timed out')); });
    req.on('error', reject);
  });
}

// channel 'stable' → GitHub's latest full release (never a pre-release).
// channel 'beta'   → the newest release of any kind, betas included, so a
// beta tester also gets a stable that's newer than their beta.
async function fetchLatestRelease(channel = 'stable') {
  const slug = repoSlug();
  if (!slug) throw new Error('No repository configured');
  const arch    = process.arch === 'arm64' ? 'arm64' : 'x64';
  const assetOf = r => (r.assets || []).find(a => a.name.includes(`-${arch}`) && a.name.endsWith('.zip'));
  let rel;
  if (channel === 'beta') {
    const list = await httpsGetJson(`https://api.github.com/repos/${slug}/releases?per_page=30`);
    rel = (Array.isArray(list) ? list : [])
      .filter(r => !r.draft && assetOf(r))
      .sort((x, y) => cmpVer(y.tag_name, x.tag_name))[0];
    if (!rel) throw new Error('No releases found');
  } else {
    rel = await httpsGetJson(`https://api.github.com/repos/${slug}/releases/latest`);
  }
  const latest = (rel.tag_name || '').replace(/^v/, '');
  return { rel, latest, asset: assetOf(rel) };
}
const updateChannel = req => ((req.query?.channel || req.body?.channel) === 'beta' ? 'beta' : 'stable');

app.get('/api/update/check', async (req, res) => {
  try {
    const channel = updateChannel(req);
    const { rel, latest, asset } = await fetchLatestRelease(channel);
    res.json({
      ok: true,
      channel,
      prerelease: !!rel.prerelease,
      current: pkg.version,
      latest,
      updateAvailable: cmpVer(latest, pkg.version) > 0 && !!asset,
      notes: rel.body || '',
      assetBytes: asset?.size || 0,
    });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// Given the actual running executable path, walk up to the enclosing .app
// bundle (e.g. ".../DeckPro.app/Contents/MacOS/DeckPro" -> ".../DeckPro.app").
// Returns null when not running from inside a .app bundle (dev mode / plain
// `node server.js`), so the update route can refuse to guess a location
// instead of hardcoding /Applications.
// The bundle must be named after THIS app. Without that check, `npm run
// electron` resolves to node_modules/electron/dist/Electron.app and the
// "not an installed app" branch never fires in dev; a renamed bundle would
// likewise be misidentified. Either way we'd rather refuse than guess.
function findAppBundlePath(execPath) {
  const expected = `${pkg.productName || 'DeckPro'}.app`;
  let dir = execPath;
  while (dir && dir !== path.dirname(dir)) {
    if (dir.endsWith('.app')) return path.basename(dir) === expected ? dir : null;
    dir = path.dirname(dir);
  }
  return null;
}

app.post('/api/update/install', async (req, res) => {
  try {
    const appBundlePath = findAppBundlePath(process.execPath);
    if (!appBundlePath) {
      return res.json({ ok: false, error: 'Not running as an installed app — update manually' });
    }
    const appBundleName = path.basename(appBundlePath);          // "DeckPro.app"
    const appName        = path.basename(appBundlePath, '.app'); // "DeckPro"
    const installDir     = path.dirname(appBundlePath);          // wherever it actually lives

    const { latest, asset } = await fetchLatestRelease(updateChannel(req));
    if (cmpVer(latest, pkg.version) <= 0 || !asset) {
      return res.json({ ok: false, error: 'Already up to date' });
    }

    const zipPath   = `/tmp/deckpro-update-${latest}.zip`;
    const unzipDir  = `/tmp/deckpro-update-${latest}`;
    await downloadFile(asset.browser_download_url, zipPath);

    // No separate checksum is published alongside the release, so a
    // truncated or tampered download is the one real risk here — catch it
    // before anything installed is ever touched.
    const downloadedBytes = fsu.statSync(zipPath).size;
    if (downloadedBytes !== asset.size) {
      throw new Error(`Downloaded update is the wrong size (expected ${asset.size} bytes, got ${downloadedBytes})`);
    }

    execSync(`rm -rf "${unzipDir}" && mkdir -p "${unzipDir}" && ditto -xk "${zipPath}" "${unzipDir}"`, { timeout: 60000 });
    const extractedApp = path.join(unzipDir, appBundleName);
    if (!fsu.existsSync(extractedApp)) {
      throw new Error('Update package did not contain DeckPro.app');
    }

    // electron-builder ad-hoc signs the app (no notarization) — a valid
    // signature still confirms the bundle wasn't truncated or altered in transit.
    try {
      execSync(`codesign --verify --deep --strict "${extractedApp}"`, { timeout: 30000, stdio: 'pipe' });
    } catch (_) {
      throw new Error('Downloaded update failed signature verification');
    }

    // Swap the app bundle after this process exits, then relaunch. Stages into
    // a sibling ".new" bundle and verifies it BEFORE anything installed is
    // touched, so a failed copy (disk full, permissions, interrupted) never
    // leaves the user without a working app. Every branch below is logged to
    // /tmp/deckpro-update.log — there was previously no trace at all of a
    // silently failed update.
    const installedApp = path.join(installDir, appBundleName);
    const stagedApp     = path.join(installDir, `${appName}.app.new`);
    const backupApp     = path.join(installDir, `${appName}.app.old`);
    const lsregister    = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

    const swapScript = `/tmp/deckpro-update-swap.sh`;
    fsu.writeFileSync(swapScript, `#!/bin/bash
exec >> /tmp/deckpro-update.log 2>&1
echo "=== DeckPro update swap: $(date) ==="
set -u

sleep 1.5

SRC="${extractedApp}"
INSTALLED="${installedApp}"
STAGED="${stagedApp}"
BACKUP="${backupApp}"

echo "Staging $SRC -> $STAGED"
rm -rf "$STAGED"
if ! cp -R "$SRC" "$STAGED"; then
  echo "Stage copy failed — leaving installed app untouched"
  rm -rf "$STAGED"
  open -n "$INSTALLED" --args --update-failed
  exit 1
fi

if [ ! -x "$STAGED/Contents/MacOS/${appName}" ]; then
  echo "Staged bundle failed verification — executable missing at $STAGED/Contents/MacOS/${appName}"
  rm -rf "$STAGED"
  open -n "$INSTALLED" --args --update-failed
  exit 1
fi
echo "Staged bundle verified"

# A leftover .app.old from an interrupted earlier swap MUST be cleared first:
# mv into an existing directory moves the source INSIDE it, producing
# DeckPro.app.old/DeckPro.app — which the rollback below would then restore as
# a nested, unlaunchable bundle. The one path where that matters most is the
# recovery path, so never let a stale backup survive into it.
rm -rf "$BACKUP"

if ! mv "$INSTALLED" "$BACKUP"; then
  echo "Could not move installed app aside — aborting, nothing changed"
  rm -rf "$STAGED"
  open -n "$INSTALLED" --args --update-failed
  exit 1
fi

if ! mv "$STAGED" "$INSTALLED"; then
  echo "Swap failed — restoring previous app"
  mv "$BACKUP" "$INSTALLED"
  "${lsregister}" -f "$INSTALLED"
  open -n "$INSTALLED" --args --update-failed
  exit 1
fi

echo "Swap succeeded"
"${lsregister}" -f "$INSTALLED"
rm -rf "$BACKUP" "${unzipDir}" "${zipPath}"
open -n "$INSTALLED" --args --updated
echo "Done: $(date)"
`, { mode: 0o755 });

    const { spawn } = require('child_process');
    spawn('/bin/bash', [swapScript], { detached: true, stdio: 'ignore' }).unref();

    res.json({ ok: true, installing: latest });

    // Quit so the swap can proceed (only when running inside Electron)
    setTimeout(() => {
      try { require('electron').app.quit(); } catch (_) { /* standalone server — user restarts manually */ }
    }, 800);
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── iCloud portable-settings sync ─────────────────────────────────────────
const ICLOUD_ROOT = path.join(os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
const SYNC_DIR    = path.join(ICLOUD_ROOT, 'DeckPro');
const SYNC_FILE   = path.join(SYNC_DIR, 'sync.json');
const SYNC_BAK    = path.join(SYNC_DIR, 'sync.backup.json');

app.get('/api/sync/status', (req, res) => {
  res.json({
    ok: true,
    available: fsu.existsSync(ICLOUD_ROOT),
    fileExists: fsu.existsSync(SYNC_FILE),
    path: SYNC_FILE,
    hostname: os.hostname().replace(/\.local$/, ''),
  });
});

app.get('/api/sync/pull', (req, res) => {
  if (!fsu.existsSync(ICLOUD_ROOT)) return res.json({ ok: true, available: false, doc: null });
  if (!fsu.existsSync(SYNC_FILE))   return res.json({ ok: true, available: true, doc: null });
  try {
    const raw = fsu.readFileSync(SYNC_FILE, 'utf8');
    const doc = JSON.parse(raw);
    res.json({ ok: true, available: true, doc });
  } catch (err) {
    // Corrupt / half-written — set it aside and report empty so the app can recover
    try {
      const corrupt = path.join(SYNC_DIR, `sync.corrupt-${Date.now()}.json`);
      fsu.copyFileSync(SYNC_FILE, corrupt);
    } catch (_) {}
    res.json({ ok: true, available: true, doc: null, warning: 'sync.json was corrupt and has been set aside' });
  }
});

app.post('/api/sync/push', (req, res) => {
  const { doc } = req.body || {};
  if (!doc || typeof doc !== 'object') return res.status(400).json({ ok: false, error: 'Missing doc' });
  if (!fsu.existsSync(ICLOUD_ROOT))    return res.json({ ok: false, available: false, error: 'iCloud Drive not available' });
  try {
    fsu.mkdirSync(SYNC_DIR, { recursive: true });
    // Back up the existing good copy before overwriting
    if (fsu.existsSync(SYNC_FILE)) {
      try { fsu.copyFileSync(SYNC_FILE, SYNC_BAK); } catch (_) {}
    }
    // Atomic write: temp file then rename
    const tmp = path.join(SYNC_DIR, `.sync-${process.pid}-${Date.now()}.tmp`);
    fsu.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
    fsu.renameSync(tmp, SYNC_FILE);
    res.json({ ok: true, available: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── Generate presentation ─────────────────────────────────────────────────

// Detects hand-edits made in ProPresenter to the deck's last exported file,
// by diffing the currently-installed file against the snapshot DeckPro saved
// when IT wrote that file. Returns [] (nothing to report) when there's no
// deck, no saved baseline (first export ever, or an export from before this
// feature existed), or the installed file is gone/unreadable — all
// "nothing to merge" cases, not errors.
async function checkForHandEdits(deckId, role = 'single', installedPathOverride) {
  if (!deckId) return [];
  const installedPath = installedPathOverride || library.getDeck(deckId)?.last_export_path;
  if (!installedPath || !fs.existsSync(installedPath)) return [];
  const baseline = library.getDeckSnapshot(deckId, role);
  if (!baseline) return [];
  // Only a baseline for this exact file counts (see getDeckSnapshotPath).
  const basePath = library.getDeckSnapshotPath(deckId, role);
  if (basePath && path.resolve(basePath) !== path.resolve(installedPath)) return [];
  let installed;
  try { installed = await decodePresentationBuffer(fs.readFileSync(installedPath)); }
  catch (_) { return []; } // unreadable — nothing DeckPro can compare against
  // Same presentation? DeckPro mints a new presentation UUID on every export
  // and Pro7 keeps it when it saves, so a different one means the file was
  // replaced by another export, not hand-edited — nothing to merge.
  if (baseline.uuid?.string && installed.uuid?.string && baseline.uuid.string !== installed.uuid.string) return [];
  return diffPresentations(baseline, installed);
}

app.post('/api/generate', async (req, res) => {
  try {
    const { spec, fileName, pairSpec, pairFileName, mergeChoice, mergeChanges } = req.body;
    if (!spec || !fileName) return res.status(400).json({ ok: false, error: 'Missing spec or fileName' });

    const safe = fileName.replace(/[^a-zA-Z0-9_\-. ]/g, '_');
    spec.name  = safe;

    // Fresh export — clear any stale cancel request from a previous run.
    _exportCancelRequested = false;

    if (spec.downloadMode) {
      const result = await encode(spec);
      return res.json({ ok: true, ...result });
    }

    // Paired delivery — two presentations (e.g. no-QR/QR) sharing one prop
    // collection. Only supported alongside deliverMode (the live-library path);
    // auto-manage Pro7 quits/relaunches once, wrapping both writes.
    if (pairSpec && pairFileName) {
      if (!spec.deliverMode) return res.status(400).json({ ok: false, error: 'Paired export requires deliverMode' });
      const safePair = pairFileName.replace(/[^a-zA-Z0-9_\-. ]/g, '_');
      pairSpec.name = safePair;

      // Hand-edit detection for BOTH files — they're independent, so either
      // (or both) could have been hand-edited in Pro7 since last export.
      // Each change is tagged with which file it came from (role) so the
      // client can show that and the merge step can route it back correctly.
      if (spec.deckId && !mergeChoice) {
        const deck = library.getDeck(spec.deckId);
        const [noQrChanges, qrChanges] = await Promise.all([
          checkForHandEdits(spec.deckId, 'noQr', deck?.last_export_path),
          checkForHandEdits(spec.deckId, 'qr',   deck?.last_export_path_qr),
        ]);
        const changes = [
          ...noQrChanges.map(c => ({ ...c, role: 'noQr' })),
          ...qrChanges.map(c => ({ ...c, role: 'qr' })),
        ];
        if (changes.length) {
          return res.json({ ok: true, needsDecision: true, changes });
        }
      }

      let pro7WasRunning = false;
      let pro7Relaunched = false;
      if (spec.autoManagePro7 === true && pro7IsRunning()) {
        pro7WasRunning = true;
        const quit = await quitPro7AndWait(60000, () => _exportCancelRequested);
        if (quit === 'cancelled') {
          if (pro7IsRunning()) launchPro7(); // leave Pro7 as we found it — nothing was written
          return res.json({ ok: false, cancelled: true });
        }
        if (!quit) {
          return res.status(409).json({ ok: false, error: 'Could not close ProPresenter — close it manually and retry.' });
        }
      }

      let result;
      try {
        // A hand-edit found on EITHER file gets applied to BOTH on merge —
        // the no-QR and QR files are the same underlying deck, just with/
        // without the QR macro, so an edit made to one (a resize, a retype)
        // is almost always meant for both, not just whichever happened to
        // get hand-edited. `role` still tags each change for the decision
        // modal's display, but doesn't filter which file it's applied to.
        const applyMerge = mergeChoice === 'merge';
        const allChanges = applyMerge ? (mergeChanges || []) : null;
        result = await encodeDeliverPair(spec, pairSpec, {
          mergeChangesA: allChanges,
          mergeChangesB: allChanges,
        });
      } finally {
        // Relaunch even if the encode/patch step above threw — leaving
        // ProPresenter closed with no recovery is worse than the export
        // itself failing, since the user has no visible way to know why
        // their app just vanished.
        if (pro7WasRunning) pro7Relaunched = launchPro7();
      }

      if (spec.deckId && result.presentations?.length === 2) {
        library.setDeckPairedExportPaths(spec.deckId, result.presentations[0].path, result.presentations[1].path);
        library.setDeckSnapshots(spec.deckId, {
          noQr: { snapshot: result.presentations[0].snapshot, path: result.presentations[0].path },
          qr:   { snapshot: result.presentations[1].snapshot, path: result.presentations[1].path },
        });
      }

      return res.json({
        ok: true,
        delivered: !!result.delivered,
        presentations: result.presentations,
        propsBackup: result.propsBackup || null,
        propsInstalled: result.propsInstalled !== false,
        propsError: result.propsError || null,
        propCollectionName: result.propCollectionName || null,
        pro7v22: !!result.pro7v22, imported: result.imported, workspace: result.workspace || null,
        pro7Relaunched,
      });
    }

    // Hand-edit detection: before touching ProPresenter at all, check
    // whether the deck's last exported file has been edited in Pro7 since
    // DeckPro wrote it. Skipped once the client has already made a choice
    // (mergeChoice present) so this only ever blocks the FIRST attempt.
    if (spec.deliverMode && spec.deckId && !mergeChoice) {
      const changes = await checkForHandEdits(spec.deckId);
      if (changes.length) {
        return res.json({ ok: true, needsDecision: true, changes });
      }
    }

    // Auto-manage ProPresenter: if it's running and the deck patches the live
    // Props config, quit it (so it flushes), patch, then relaunch.
    // On Pro7 22+ the props go into its database, which also needs it closed.
    const patchesConfig = !!spec.deliverMode;
    let pro7WasRunning = false;
    let pro7Relaunched = false;
    if (patchesConfig && spec.autoManagePro7 === true && pro7IsRunning()) {
      pro7WasRunning = true;
      const quit = await quitPro7AndWait(60000, () => _exportCancelRequested);
      if (quit === 'cancelled') {
        if (pro7IsRunning()) launchPro7(); // leave Pro7 as we found it — nothing was written
        return res.json({ ok: false, cancelled: true });
      }
      if (!quit) {
        return res.status(409).json({ ok: false, error: 'Could not close ProPresenter — close it manually and retry.' });
      }
    }

    const outputFolder = spec.outputFolder || DEFAULT_DIR;
    const outputPath   = path.join(outputFolder, `${safe}.pro`);
    let result;
    try {
      // mergeChanges is only ever non-empty when the client already showed
      // the user the change list and they chose "Merge" — echoed straight
      // back rather than recomputed, so what gets applied is exactly what
      // they saw and agreed to.
      const changesToApply = (spec.deliverMode && mergeChoice === 'merge') ? (mergeChanges || []) : null;
      result = await encode(spec, outputPath, { mergeChanges: changesToApply });
    } finally {
      // Relaunch even if encode() threw — see the paired-export branch above
      // for why leaving ProPresenter closed on failure is worse than the
      // export itself failing.
      if (pro7WasRunning) pro7Relaunched = launchPro7();
    }

    // Save what was ACTUALLY written as the baseline for the next export's
    // hand-edit check — every successful deliverMode export, merged or not.
    if (spec.deliverMode && spec.deckId && result.presentationSnapshot) {
      // Role 'single' — matches checkForHandEdits(deckId) default. Was missing
      // the role argument, so the snapshot landed under a junk key and the
      // single-export hand-edit check never had a baseline to compare against.
      library.setDeckSnapshots(spec.deckId, {
        single: { snapshot: result.presentationSnapshot, path: result.presentationPath || outputPath },
      });
    }

    res.json({
      ok: true,
      delivered: !!result.delivered,
      presentationPath: result.presentationPath || outputPath,
      presentationBytes: result.presentationBytes,
      props: result.props,
      propsBackup: result.propsBackup || null,
      propsInstalled: result.propsInstalled !== false,
      propsError: result.propsError || null,
      propCollectionName: result.propCollectionName || null,
      pro7v22: !!result.pro7v22, imported: result.imported, workspace: result.workspace || null,
      pro7Relaunched,
    });
  } catch (err) {
    console.error('Generate error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── Style sample round trip (see styleSample.js) ─────────────────────────
// What the last "Export style sample" wrote — the baseline the import diffs
// the user's Pro7 edits against.
const STYLE_SAMPLE_FILE = path.join(DATA_DIR, 'style-sample.json');

app.post('/api/style-sample/export', async (req, res) => {
  try {
    const { spec, styleId, styleName, rcNames } = req.body || {};
    if (!spec || !Array.isArray(spec.slides)) return res.status(400).json({ ok: false, error: 'Missing spec' });
    // The sample is mostly LED wall props, and reading edits back needs Pro7's
    // database — neither works on 22 yet (see pro7v22.js).
    if (pro7v22.isPro722()) {
      return res.json({ ok: false, error: 'Style samples don\'t work with ProPresenter 22 yet: it keeps props and your edits in its own database, which DeckPro can\'t write to or read yet.' });
    }
    const bank = propBank(3);
    // A look-only deck: own prop collection, no deck history/merge, no macros.
    Object.assign(spec, {
      name: spec.name || 'DeckPro Style Sample', deckId: null, deliverMode: true, propCollection: 3, styleSample: true,
      qrCode: false, qrMacro: null, gradientMacro: null, gradientMacroQr: null, externalContent: false,
      customMacros: [], stageDisplays: [],
    });
    _exportCancelRequested = false;
    let pro7WasRunning = false, pro7Relaunched = false;
    if (spec.autoManagePro7 === true && !pro7v22.isPro722() && pro7IsRunning()) {
      pro7WasRunning = true;
      const quit = await quitPro7AndWait(60000, () => _exportCancelRequested);
      if (quit === 'cancelled') { if (pro7IsRunning()) launchPro7(); return res.json({ ok: false, cancelled: true }); }
      if (!quit) return res.status(409).json({ ok: false, error: 'Could not close ProPresenter — close it manually and retry.' });
    }
    let result;
    try { result = await encode(spec); }
    finally { if (pro7WasRunning) pro7Relaunched = launchPro7(); }

    // Scripture takes the bank's first slot, the single point the second and
    // the Response Card the third (collectPropSpecs hands slots out in slide
    // order, Response Card last).
    const cueFor = u => (result.propCuesSnapshot || []).find(c => c.uuid?.string === u) || null;
    const record = {
      styleId: styleId || null, styleName: styleName || '',
      exportedAt: new Date().toISOString(),
      path: result.presentationPath,
      pro7RootFolder: spec.pro7RootFolder || '',
      presentation: result.presentationSnapshot,
      propUuids: { scripture: bank.slots[0].uuid, point: bank.slots[1].uuid, rc: bank.slots[2].uuid },
      props: { scripture: cueFor(bank.slots[0].uuid), point: cueFor(bank.slots[1].uuid), rc: cueFor(bank.slots[2].uuid) },
      // Element names of the Response Card title and Response 1 (users can rename them).
      rcNames: rcNames || null,
    };
    fs.writeFileSync(STYLE_SAMPLE_FILE, JSON.stringify(record));
    res.json({ ok: true, path: result.presentationPath, propsInstalled: result.propsInstalled !== false, propsError: result.propsError || null, pro7Relaunched });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/style-sample', (req, res) => {
  try {
    if (!fs.existsSync(STYLE_SAMPLE_FILE)) return res.json({ ok: true, sample: null });
    const r = JSON.parse(fs.readFileSync(STYLE_SAMPLE_FILE, 'utf8'));
    res.json({ ok: true, sample: { styleId: r.styleId, styleName: r.styleName, exportedAt: r.exportedAt, path: r.path, exists: fs.existsSync(r.path) } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/style-sample/read', async (req, res) => {
  try {
    if (!fs.existsSync(STYLE_SAMPLE_FILE)) return res.json({ ok: false, error: 'No style sample has been exported yet.' });
    // Pro7 22+ keeps your edits in its database, not in the file DeckPro
    // handed it, so reading the file back would find no changes at all.
    if (pro7v22.isPro722()) {
      return res.json({ ok: false, error: 'Import Style Sample does not work with ProPresenter 22 yet: your edits are saved in ProPresenter\'s database, which DeckPro can\'t read yet.' });
    }
    const record = JSON.parse(fs.readFileSync(STYLE_SAMPLE_FILE, 'utf8'));
    if (!record.path || !fs.existsSync(record.path)) {
      return res.json({ ok: false, error: 'The style sample is no longer in your ProPresenter library — export a new one.' });
    }
    // Pro7 only writes the LED-wall props (Configuration/Props) when it quits,
    // so close it first when DeckPro is allowed to; otherwise read what's on
    // disk and say the LED wall may be behind.
    const autoManage = req.body?.autoManagePro7 === true;
    let pro7WasRunning = false, pro7Relaunched = false, propsMayBeStale = false;
    if (pro7IsRunning()) {
      if (autoManage) {
        pro7WasRunning = true;
        const quit = await quitPro7AndWait(60000);
        if (!quit) return res.status(409).json({ ok: false, error: 'Could not close ProPresenter — close it manually and retry.' });
      } else {
        propsMayBeStale = true;
      }
    }
    let cur;
    try {
      const pres = await decodePresentationBuffer(fs.readFileSync(record.path));
      const uuids = Object.values(record.propUuids || {});
      const propCues = await readConfigPropCues(uuids, req.body?.pro7RootFolder ?? record.pro7RootFolder ?? '') || {};
      cur = { pres, props: {
        scripture: propCues[record.propUuids?.scripture] || null,
        point: propCues[record.propUuids?.point] || null,
        rc: record.propUuids?.rc ? propCues[record.propUuids.rc] || null : null,
      } };
    } finally {
      if (pro7WasRunning) pro7Relaunched = launchPro7();
    }
    const { observations, missing } = observeStyleChanges({ pres: record.presentation, props: record.props || {}, rcNames: record.rcNames }, cur);
    res.json({ ok: true, styleId: record.styleId, styleName: record.styleName, exportedAt: record.exportedAt, observations, missing, propsMayBeStale, pro7Relaunched });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.use('/api', (err, req, res, next) => {
  console.error('API error:', err);
  if (res.headersSent) return next(err);
  res.status(500).json({
    ok: false,
    error: err?.message || 'DeckPro hit an internal error while handling that request.',
  });
});

app.use('/api', (req, res) => {
  res.status(404).json({
    ok: false,
    error: `DeckPro's local server does not recognize ${req.originalUrl}. Use File > Redeploy once, then try again.`,
  });
});

// When run directly (node server.js), start listening immediately.
// When required by Electron's main.js, the caller handles listen.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`DeckPro → http://localhost:${PORT}`);
    console.log(`Default output dir: ${DEFAULT_DIR}`);
  });
} else {
  // Expose pure helpers for tests without changing the app export shape.
  app.htmlPassageToText = htmlPassageToText;
  module.exports = app;
}
