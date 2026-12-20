// ProPresenter 22+ delivery: the deck must go to Pro7's import (pro7-import
// folder), never into the old Libraries/ or Configuration/Props that 22 no
// longer reads, and props must be reported as not installed.

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deckpro-pro7v22-'));
process.env.DECKPRO_DATA_DIR = path.join(tmp, 'data');
process.env.DECKPRO_PRO7_BASE = path.join(tmp, 'RenewedVision', 'ProPresenter');
process.env.DECKPRO_PRO7_VERSION = '22.1';
process.env.DECKPRO_NO_PRO7_IMPORT = '1'; // never open the real ProPresenter
process.env.DECKPRO_ASSUME_PRO7_CLOSED = '1';

const pro7v22 = require('./pro7v22');
const { encode, encodeDeliverPair } = require('./encode.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) { if (cond) { console.log('✅', name); pass++; } else { console.log('❌', name, extra || ''); fail++; } }

// A legacy workspace folder like the one 22 copies on first launch and then ignores.
const legacyRoot = path.join(process.env.DECKPRO_PRO7_BASE, 'UserWorkspaces', 'ProPresenter');
const legacyLib = path.join(legacyRoot, 'Libraries', 'Default');
const legacyProps = path.join(legacyRoot, 'Configuration', 'Props');
fs.mkdirSync(legacyLib, { recursive: true });
fs.mkdirSync(path.dirname(legacyProps), { recursive: true });
fs.writeFileSync(legacyProps, Buffer.alloc(0));

// Workspace registry as 22.1 writes it.
const wsDir = path.join(process.env.DECKPRO_PRO7_BASE, 'Workspaces');
fs.mkdirSync(wsDir, { recursive: true });
{
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(wsDir, 'registry-v1.sqlite3'));
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    CREATE TABLE workspaces (local_uuid TEXT PRIMARY KEY NOT NULL, root_path TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL, cloud_uuid TEXT UNIQUE, schema_version TEXT NOT NULL, availability TEXT NOT NULL);
    INSERT INTO meta VALUES ('active_local_uuid', 'aaaa');
    INSERT INTO workspaces VALUES ('aaaa', '${path.join(wsDir, 'aaaa')}', 'LocalTesting', NULL, '22.9.0', 'local');
    INSERT INTO workspaces VALUES ('bbbb', '/x/bbbb', 'KA-CHURCH', 'cloud-1', '22.9.0', 'local');`);
  db.close();
}

// The open workspace's document store, with a props document like a fresh
// 22 workspace has (one empty Default Collection).
const wsRoot = path.join(wsDir, 'aaaa');
{
  const { LoroDoc, LoroMap, LoroMovableList } = require('loro-crdt');
  const doc = new LoroDoc(); doc.setPeerId(1n);
  const root = doc.getMap('root');
  const cols = root.setContainer('prop_collections', new LoroMovableList());
  const def = cols.insertContainer(0, new LoroMap());
  def.setContainer('cues', new LoroMovableList()); def.set('name', 'Default Collection');
  def.set('single_prop_enabled', false); def.set('uuid', '6D31B2DA-8764-40F1-B3DB-08C3ECBB3993');
  root.set('value_array_migration_version', '1');
  doc.commit();
  const snap = Buffer.from(doc.export({ mode: 'snapshot' }));
  fs.mkdirSync(path.join(wsRoot, 'DocumentStore'), { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(wsRoot, 'DocumentStore', 'workspace-v1.sqlite3'));
  db.exec(`CREATE TABLE workspace_streams (document_id BLOB NOT NULL, scope INTEGER NOT NULL, location_type INTEGER NOT NULL,
    kind TEXT NOT NULL, core_path TEXT, availability INTEGER NOT NULL, snapshot BLOB, version_vector BLOB, sha256 BLOB,
    byte_count INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, last_shared_version_vector BLOB,
    last_shared_version_vector_absence_reason INTEGER, core_path_key TEXT, PRIMARY KEY(document_id, scope))`);
  db.prepare(`INSERT INTO workspace_streams VALUES (?, 0, 0, 'Props', NULL, 0, ?, ?, ?, ?, 0, NULL, 2, NULL)`)
    .run(Buffer.alloc(16, 7), snap, Buffer.from(doc.oplogVersion().encode()), require('crypto').createHash('sha256').update(snap).digest(), snap.length);
  db.close();
}

function deck(name, sentinel) {
  return {
    name, deliverMode: true, propCollection: 1,
    pro7RootFolder: legacyRoot, // a saved pre-22 folder must not win on 22
    slides: [{ type: 'point', mode: 'single', label: sentinel, bodyText: sentinel, propName: sentinel }],
  };
}

(async () => {
  try {
    ok('22.1 detected', pro7v22.isPro722() === true);
    const ws = pro7v22.listWorkspaces();
    ok('registry lists both workspaces', ws.length === 2, JSON.stringify(ws));
    ok('active workspace found', pro7v22.activeWorkspace()?.name === 'LocalTesting');
    ok('cloud flag read', ws.find(w => w.name === 'KA-CHURCH')?.cloud === true);

    const r = await encode(deck('V22_Single', 'SENTINEL_ONE'));
    ok('single: delivered via 22 import', r.delivered && r.pro7v22 === true, JSON.stringify(r).slice(0, 200));
    ok('single: file written to pro7-import', r.presentationPath === path.join(pro7v22.importDir(), 'V22_Single.pro') && fs.existsSync(r.presentationPath));
    ok('single: nothing written to legacy library', fs.readdirSync(legacyLib).length === 0);
    ok('single: legacy Configuration/Props untouched', fs.statSync(legacyProps).size === 0);
    ok('single: props installed', r.propsInstalled === true, r.propsError);
    const pd = require('./pro7doc');
    let J = pd.readPropsJson(wsRoot);
    let col = J.prop_collections.find(c => c.name === 'DeckPro Slot 1');
    ok('single: DeckPro Slot 1 collection created in the workspace', !!col && col.single_prop_enabled === true);
    ok('single: prop cue written with its text', !!col && col.cues.some(c => c.name === 'SENTINEL_ONE'));
    const cueCount = col ? col.cues.length : 0;
    ok('single: Default Collection kept', J.prop_collections.some(c => c.name === 'Default Collection'));
    ok('single: workspace backed up first', fs.readdirSync(pd.backupsDir()).length === 1);
    ok('single: snapshot kept for hand-edit baseline', !!r.presentationSnapshot);
    ok('single: workspace name returned', r.workspace === 'LocalTesting');

    const p = await encodeDeliverPair(deck('V22_A', 'SENTINEL_A'), deck('V22_B', 'SENTINEL_A'));
    ok('pair: both files in pro7-import', p.presentations.every(x => x.path.startsWith(pro7v22.importDir()) && fs.existsSync(x.path)));
    ok('pair: nothing written to legacy library', fs.readdirSync(legacyLib).length === 0);
    ok('pair: props installed', p.propsInstalled === true, p.propsError);
    J = pd.readPropsJson(wsRoot);
    col = J.prop_collections.find(c => c.name === 'DeckPro Slot 1');
    ok('pair: re-export replaces slots instead of adding', col.cues.length === cueCount, `${col.cues.length} vs ${cueCount}`);
    ok('pair: new prop text in, old gone', col.cues.some(c => c.name === 'SENTINEL_A') && !col.cues.some(c => c.name === 'SENTINEL_ONE'));

    process.env.DECKPRO_ASSUME_PRO7_CLOSED = '';
    const { pro7Running } = pro7v22;
    if (!pro7Running()) ok('skipped: Pro7-open refusal (ProPresenter not running here)', true);
    else {
      const r3 = await encode(deck('V22_Open', 'SENTINEL_OPEN'));
      ok('props refused while ProPresenter is open', r3.propsInstalled === false && /closed/.test(r3.propsError || ''));
    }
    process.env.DECKPRO_ASSUME_PRO7_CLOSED = '1';

    process.env.DECKPRO_PRO7_VERSION = '21.4';
    ok('21.4 not treated as 22', pro7v22.isPro722() === false);
  } catch (err) {
    console.error(err);
    fail++;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
