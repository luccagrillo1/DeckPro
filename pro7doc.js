// ProPresenter 22 document store: read and write Pro7's own Loro documents.
//
// Pro7 22 keeps each presentation / the props / config as a Loro CRDT
// document in Workspaces/<uuid>/DocumentStore/workspace-v1.sqlite3
// (table workspace_streams). The document is Pro7's own model, converted from
// the old protobuf: toPro7Json() reproduces that conversion. Its rules were
// learned by diffing every DeckPro prop and 45 decks Pro7 migrated itself
// against the original files — pro7doc.test.js keeps them honest.
//
// Writing rules (see writePropCues):
//  - Pro7 must be closed: it holds the documents in memory and would write
//    its own copy back over ours.
//  - The whole DocumentStore database is copied to DeckPro's backups first.
//  - Changes are made as normal Loro edits on top of Pro7's own document
//    (never a replaced document), so a Cloud workspace syncs them like an
//    edit made on this Mac.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const protobuf = require('protobufjs');

let _loro = null;
function loro() { return _loro || (_loro = require('loro-crdt')); }

const PROTO_DIR = path.join(__dirname, 'ProPresenter7-Proto/proto');

let _root = null;
async function protoRoot() {
  if (_root) return _root;
  const root = new protobuf.Root();
  root.resolvePath = (origin, target) => path.join(PROTO_DIR, target);
  await root.load(['propresenter.proto', 'propDocument.proto'], { keepCase: true });
  root.resolveAll();
  return (_root = root);
}
const TO_OBJECT = { defaults: true, enums: Number, longs: Number, bytes: String, oneofs: true, arrays: true, objects: true };

// ── protobuf → Pro7 22 model ────────────────────────────────────────────────

// Fields 22's model no longer has (or renamed).
const DROP = new Set([
  'Cue.trigger_time', 'Cue.pending_imports', 'HotKey.control_identifier',
  'Action.old_type', 'Action.layer_identification',
  'Element.build_in', 'Element.build_out', 'Stroke.pattern',
  'Text.is_superscript_standardized', 'Font.face', 'Slide.element_build_order',
]);
// Fields 22 added, with the value it gives them when converting old data.
const ADD = {
  Text: { alternate_texts: () => ({}) },
  Attributes: { ligature_style: () => 0 },
  PropSlide: { auto_clear_enabled: () => false, auto_clear_duration: () => 0 },
  Slide: { element_build_order_v2: () => [] },
};
// Message fields 22 fills with an object of nulls when absent.
const ALWAYS_OBJECT = { 'Action.label': () => ({ color: null, text: null }) };
// Oneofs 22 stores as null (not {__tag:null}) when nothing is set.
const ONEOF_NULL = new Set(['Shape.AdditionalData']);
// String fields where 22 stores null instead of "".
const NULL_IF_EMPTY = new Set(['Cue.name']);
// Messages 22 stores as one plain value instead of a Loro map.
const VALUE_TYPES = new Set(['ClearType', 'Color', 'Font', 'IntRange', 'Point', 'Rect', 'Shape', 'Size', 'URL']);
// Repeated fields 22 stores as one plain value instead of a Loro list.
const VALUE_ARRAYS = new Set(['MediaType.effects']);

const TYPE = Symbol('pro7Type');

function convMsg(type, obj) {
  if (obj == null) return null;
  if (type.fullName === '.rv.data.UUID') return obj.string || null;
  const out = {};
  Object.defineProperty(out, TYPE, { value: type.name, enumerable: false });
  for (const f of type.fieldsArray) {
    if (f.partOf) continue;
    const key = type.name + '.' + f.name;
    if (DROP.has(key)) continue;
    let v = convField(f, obj[f.name]);
    if (v == null && ALWAYS_OBJECT[key]) v = ALWAYS_OBJECT[key]();
    if (v === '' && NULL_IF_EMPTY.has(key)) v = null;
    out[f.name] = v;
  }
  for (const [k, fn] of Object.entries(ADD[type.name] || {})) if (!(k in out)) out[k] = fn();
  for (const o of type.oneofsArray) {
    const sel = obj[o.name] || null;
    if (!sel && ONEOF_NULL.has(type.name + '.' + o.name)) { out[o.name] = null; continue; }
    const v = { __tag: sel };
    if (sel) v[sel] = convField(type.fields[sel], obj[sel]);
    out[o.name] = v;
  }
  return out;
}
function convField(f, v) {
  if (f.repeated) return (v || []).map(x => convOne(f, x));
  if (f.map) { const o = {}; for (const k of Object.keys(v || {})) o[k] = convOne(f, v[k]); return o; }
  return convOne(f, v);
}
function convOne(f, v) {
  if (f.resolvedType && f.resolvedType instanceof protobuf.Type) return convMsg(f.resolvedType, v);
  if (f.type === 'bytes') return v ? new Uint8Array(Buffer.from(v, 'base64')) : new Uint8Array(0);
  return v;
}

/** Prop cues from an encoded rv.data.PropDocument → Pro7 22 JSON objects. */
async function propCuesToPro7(propDocBuf) {
  const root = await protoRoot();
  const T = root.lookupType('rv.data.PropDocument');
  const Cue = root.lookupType('rv.data.Cue');
  const obj = T.toObject(T.decode(propDocBuf), TO_OBJECT);
  return (obj.cues || []).map(c => convMsg(Cue, c));
}

// ── writing JSON into Loro containers the way Pro7 lays them out ───────────

function fillMap(map, obj) {
  const typeName = obj[TYPE];
  for (const [k, v] of Object.entries(obj)) setInMap(map, k, v, typeName ? `${typeName}.${k}` : k);
}
function isPlainObject(v) { return v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array); }
function isValueObject(v) { return isPlainObject(v) && (v[TYPE] ? VALUE_TYPES.has(v[TYPE]) : false); }
function plain(v) { return JSON.parse(JSON.stringify(v, (k, x) => (x instanceof Uint8Array ? undefined : x))); }

function setInMap(map, key, v, fieldKey) {
  const { LoroMap, LoroMovableList } = loro();
  if (Array.isArray(v)) {
    if (VALUE_ARRAYS.has(fieldKey)) return map.set(key, plain(v));
    fillList(map.setContainer(key, new LoroMovableList()), v, fieldKey);
  } else if (isPlainObject(v) && !isValueObject(v)) {
    fillMap(map.setContainer(key, new LoroMap()), v);
  } else if (isPlainObject(v)) {
    map.set(key, plain(v));
  } else {
    map.set(key, v === undefined ? null : v);
  }
}
function fillList(list, arr, fieldKey) {
  const { LoroMap, LoroMovableList } = loro();
  arr.forEach((v, i) => {
    if (Array.isArray(v)) fillList(list.insertContainer(i, new LoroMovableList()), v, fieldKey);
    else if (isPlainObject(v) && !isValueObject(v)) fillMap(list.insertContainer(i, new LoroMap()), v);
    else if (isPlainObject(v)) list.insert(i, plain(v));
    else list.insert(i, v);
  });
}

// ── the workspace database ──────────────────────────────────────────────────

function documentStorePath(workspaceRoot) { return path.join(workspaceRoot, 'DocumentStore', 'workspace-v1.sqlite3'); }

function backupsDir() {
  const base = process.env.DECKPRO_DATA_DIR || path.join(os.homedir(), '.deckpro');
  return path.join(base, 'pro7-22-backups');
}
const BACKUP_KEEP = 10;

/** Copy the workspace database (with its -wal/-shm) before DeckPro writes to it. Pro7 must be closed. */
function backupDocumentStore(workspaceRoot, label) {
  const db = documentStorePath(workspaceRoot);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(backupsDir(), `${stamp}_${label}`);
  fs.mkdirSync(dest, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(db + suffix)) fs.copyFileSync(db + suffix, path.join(dest, path.basename(db) + suffix));
  }
  fs.writeFileSync(path.join(dest, 'restore-to.txt'), db + '\n');
  try {
    const all = fs.readdirSync(backupsDir()).sort();
    while (all.length > BACKUP_KEEP) fs.rmSync(path.join(backupsDir(), all.shift()), { recursive: true, force: true });
  } catch (_) {}
  return dest;
}

// One stable Loro peer per DeckPro install, so its edits read as one author.
function deckproPeerId() {
  const base = process.env.DECKPRO_DATA_DIR || path.join(os.homedir(), '.deckpro');
  const f = path.join(base, 'pro7-loro-peer');
  try { const v = fs.readFileSync(f, 'utf8').trim(); if (/^\d+$/.test(v)) return BigInt(v); } catch (_) {}
  // Loro peer ids are u64; keep clear of 0/1 (Pro7 uses 1 for its migration).
  const id = (crypto.randomBytes(8).readBigUInt64BE() >> 1n) + 2n;
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(f, id.toString());
  return id;
}

function openDb(dbPath, readOnly) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});
  if (!readOnly) db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function loadDoc(snapshot) {
  const doc = new (loro().LoroDoc)();
  doc.import(new Uint8Array(snapshot));
  return doc;
}

/** Save the edited document back into its row: snapshot, version vector, checksum, size, time. */
function saveDocRow(db, documentId, scope, doc) {
  doc.commit();
  const snap = Buffer.from(doc.export({ mode: 'snapshot' }));
  const vv = Buffer.from(doc.oplogVersion().encode());
  const sha = crypto.createHash('sha256').update(snap).digest();
  const r = db.prepare(`UPDATE workspace_streams SET snapshot = ?, version_vector = ?, sha256 = ?, byte_count = ?, updated_at_ms = ?
    WHERE document_id = ? AND scope = ?`).run(snap, vv, sha, snap.length, Date.now(), documentId, scope);
  if (r.changes !== 1) throw new Error(`expected to update 1 document row, updated ${r.changes}`);
  return snap.length;
}

/**
 * Put DeckPro's prop cues into a Pro7 22 workspace's Props document.
 * Each cue replaces the cue with the same UUID wherever it is; cues that
 * aren't there yet go into the bank's collection (created if missing).
 * @returns {{ replaced, added, backup, bytes }}
 */
async function writePropCues(workspaceRoot, propDocBuf, bank) {
  const dbPath = documentStorePath(workspaceRoot);
  if (!fs.existsSync(dbPath)) throw new Error(`ProPresenter workspace database not found at ${dbPath}`);
  const cues = await propCuesToPro7(propDocBuf);
  if (!cues.length) return { replaced: 0, added: 0, backup: null, bytes: 0 };

  const backup = backupDocumentStore(workspaceRoot, 'props');
  const db = openDb(dbPath, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare(`SELECT document_id, scope, snapshot FROM workspace_streams WHERE kind = 'Props' AND scope = 0 AND location_type = 0 AND availability = 0`).get();
    if (!row) throw new Error('This ProPresenter workspace has no props document yet — open ProPresenter once, then export again.');
    const doc = loadDoc(row.snapshot);
    doc.setPeerId(deckproPeerId());
    const { LoroMap, LoroMovableList } = loro();
    const rootMap = doc.getMap('root');
    let cols = rootMap.get('prop_collections');
    if (!cols) cols = rootMap.setContainer('prop_collections', new LoroMovableList());

    // Find each existing cue by UUID across all collections.
    const where = new Map();
    let bankCol = null;
    for (let i = 0; i < cols.length; i++) {
      const col = cols.get(i);
      if (col.get('uuid') === bank.collectionUuid || bank.matchNames.has(col.get('name'))) bankCol = bankCol || col;
      const list = col.get('cues');
      for (let j = 0; list && j < list.length; j++) where.set(list.get(j).get('uuid'), { list, j });
    }
    if (!bankCol) {
      bankCol = cols.insertContainer(cols.length, new LoroMap());
      bankCol.setContainer('cues', new LoroMovableList());
      bankCol.set('name', bank.name);
      bankCol.set('single_prop_enabled', true);
      bankCol.set('uuid', bank.collectionUuid);
    }
    if (bankCol.get('name') !== bank.name) bankCol.set('name', bank.name);
    bankCol.set('single_prop_enabled', true);

    let replaced = 0, added = 0;
    for (const cue of cues) {
      const at = where.get(cue.uuid);
      if (at) {
        at.list.delete(at.j, 1);
        fillMap(at.list.insertContainer(at.j, new LoroMap()), cue);
        replaced++;
      } else {
        const list = bankCol.get('cues') || bankCol.setContainer('cues', new LoroMovableList());
        fillMap(list.insertContainer(list.length, new LoroMap()), cue);
        added++;
      }
    }
    const bytes = saveDocRow(db, row.document_id, row.scope, doc);
    db.exec('COMMIT');
    return { replaced, added, backup, bytes };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    db.close();
  }
}

/** The props document of a workspace as plain JSON (read-only), or null. */
function readPropsJson(workspaceRoot) {
  const dbPath = documentStorePath(workspaceRoot);
  if (!fs.existsSync(dbPath)) return null;
  const db = openDb(dbPath, true);
  try {
    const row = db.prepare(`SELECT snapshot FROM workspace_streams WHERE kind = 'Props' AND scope = 0 AND availability = 0`).get();
    return row ? loadDoc(row.snapshot).toJSON().root : null;
  } finally { db.close(); }
}

module.exports = { protoRoot, TO_OBJECT, convMsg, propCuesToPro7, writePropCues, readPropsJson, backupDocumentStore, backupsDir, documentStorePath, loadDoc, TYPE };
