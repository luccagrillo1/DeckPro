// ProPresenter 22+ support.
//
// Pro7 22 no longer reads .pro files from Libraries/ or props from
// Configuration/Props. On first launch it copies the old UserWorkspaces/
// ProPresenter folder into a per-workspace database
// (Workspaces/<uuid>/DocumentStore/workspace-v1.sqlite3, one Loro CRDT
// document per presentation / props / config) and never looks at the old
// folder again. Writing there "succeeds" but nothing shows up in Pro7.
//
// Workspaces are listed in Workspaces/registry-v1.sqlite3 (local or cloud;
// meta.active_local_uuid is the one Pro7 has open).
//
// Until DeckPro can write those documents itself, presentations go in through
// Pro7's own import: open the .pro with ProPresenter, which adds it to the
// active library of the active workspace (re-importing the same name adds
// "Name-1" on 22.1). Props can't be delivered that way — there's no prop
// import file type — so the caller reports them as not installed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

function pro7Base() {
  return process.env.DECKPRO_PRO7_BASE
    || path.join(os.homedir(), 'Library/Application Support/RenewedVision/ProPresenter');
}

function registryPath() { return path.join(pro7Base(), 'Workspaces', 'registry-v1.sqlite3'); }

let _appVersion; // cached per process — the installed app doesn't change under us often
function pro7AppVersion() {
  if (process.env.DECKPRO_PRO7_VERSION) return process.env.DECKPRO_PRO7_VERSION;
  if (_appVersion !== undefined) return _appVersion;
  _appVersion = null;
  try {
    _appVersion = execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
      '/Applications/ProPresenter.app/Contents/Info.plist'], { timeout: 3000 }).toString().trim() || null;
  } catch (_) {}
  return _appVersion;
}

function majorOf(v) { const m = /^(\d+)/.exec(String(v || '')); return m ? Number(m[1]) : null; }

/** True when this Mac's ProPresenter keeps its library in the 22+ database. */
function isPro722() {
  const major = majorOf(pro7AppVersion());
  if (major != null) return major >= 22;
  // App not in /Applications (moved/renamed): go by the 22 registry on disk.
  return fs.existsSync(registryPath());
}

/** Workspaces from Pro7 22's registry: [{ uuid, name, cloud, rootPath, active }]. Never writes. */
function listWorkspaces() {
  const reg = registryPath();
  if (!fs.existsSync(reg)) return [];
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(reg, { readOnly: true });
    const active = db.prepare(`SELECT value FROM meta WHERE key = 'active_local_uuid'`).get()?.value || null;
    return db.prepare(`SELECT local_uuid, root_path, display_name, cloud_uuid FROM workspaces ORDER BY display_name`).all()
      .map(r => ({
        uuid: r.local_uuid,
        name: r.display_name,
        cloud: !!r.cloud_uuid,
        rootPath: r.root_path,
        active: r.local_uuid === active,
      }));
  } catch (err) {
    console.error('pro7v22: could not read workspace registry:', err.message);
    return [];
  } finally {
    try { db && db.close(); } catch (_) {}
  }
}

function activeWorkspace() { return listWorkspaces().find(w => w.active) || null; }

/** Where DeckPro keeps the .pro files it hands to Pro7 22's import. */
function importDir() {
  const base = process.env.DECKPRO_DATA_DIR || path.join(os.homedir(), '.deckpro');
  return path.join(base, 'pro7-import');
}

/** Write each { safeName, buf } into importDir() and return their paths. */
function writeImportFiles(items) {
  const dir = importDir();
  fs.mkdirSync(dir, { recursive: true });
  return items.map(({ safeName, buf }) => {
    const p = path.join(dir, `${safeName}.pro`);
    fs.writeFileSync(p, buf);
    return p;
  });
}

/** Hand the files to ProPresenter (launching it if needed). Resolves true when `open` accepted them. */
function importIntoPro7(filePaths) {
  if (process.env.DECKPRO_E2E === '1' || process.env.DECKPRO_NO_PRO7_IMPORT === '1') return Promise.resolve(false);
  return new Promise(resolve => {
    execFile('open', ['-a', 'ProPresenter', ...filePaths], { timeout: 15000 }, err => {
      if (err) console.error('pro7v22: open -a ProPresenter failed:', err.message);
      resolve(!err);
    });
  });
}

function pro7Running() {
  if (process.env.DECKPRO_E2E === '1' || process.env.DECKPRO_ASSUME_PRO7_CLOSED === '1') return false;
  try { return execFileSync('pgrep', ['-x', 'ProPresenter'], { timeout: 2000 }).toString().trim().length > 0; }
  catch (_) { return false; }
}

/**
 * Put a deck's LED props into the open workspace's props document (Pro7 must
 * be closed — see pro7doc.js). Never throws: returns { installed, error, backup }.
 */
async function deliverProps(propBuf, bank) {
  if (!propBuf) return { installed: true, error: null, backup: null };
  const ws = activeWorkspace();
  if (!ws) return { installed: false, error: 'DeckPro couldn\'t find which ProPresenter workspace is open, so the LED wall props were not updated.', backup: null };
  if (pro7Running()) {
    return { installed: false, backup: null,
      error: 'ProPresenter was open, so the LED wall props were not updated. ProPresenter 22 only takes prop changes while it\'s closed. Quit ProPresenter and export again, or turn on "Auto-manage ProPresenter on export" in Preferences.' };
  }
  try {
    const r = await require('./pro7doc').writePropCues(ws.rootPath, propBuf, bank);
    console.log(`pro7v22: props → "${ws.name}": ${r.replaced} replaced, ${r.added} added (backup ${r.backup})`);
    return { installed: true, error: null, backup: r.backup, workspace: ws.name };
  } catch (err) {
    console.error('pro7v22: writing props failed:', err);
    return { installed: false, error: `The LED wall props could not be written to ProPresenter: ${err.message}`, backup: null };
  }
}

const PROPS_NOT_SUPPORTED_22 =
  'ProPresenter 22 keeps props in its own database, so DeckPro couldn\'t update the LED wall props. '
  + 'The slides are in, but their props show whatever ProPresenter already had in those slots.';

module.exports = {
  pro7Base, pro7AppVersion, isPro722, listWorkspaces, activeWorkspace,
  importDir, writeImportFiles, importIntoPro7, PROPS_NOT_SUPPORTED_22, deliverProps, pro7Running,
};
