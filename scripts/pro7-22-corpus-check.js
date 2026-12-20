#!/usr/bin/env node
// Dev check for pro7doc.js's protobuf → ProPresenter 22 conversion, against
// real data on this Mac: every DeckPro prop and every presentation that
// ProPresenter 22 migrated itself from the old UserWorkspaces folder.
// Re-run after a ProPresenter update — any difference means 22 changed its
// model and the rules in pro7doc.js need a look.
//
//   node scripts/pro7-22-corpus-check.js [workspace-uuid]
// (default: the workspace the registry says was copied from UserWorkspaces)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const pd = require('../pro7doc');

const BASE = path.join(os.homedir(), 'Library/Application Support/RenewedVision/ProPresenter');
const LEGACY = path.join(BASE, 'UserWorkspaces/ProPresenter');

const counts = new Map();
const rec = s => counts.set(s, (counts.get(s) || 0) + 1);
const fix = v => (v instanceof Uint8Array ? Array.from(v) : v);
function cmp(a, b, p) {
  a = fix(a); b = fix(b);
  if (a === b) return;
  if (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-4) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) rec(`${p} length ${a.length} vs ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) cmp(a[i], b[i], p + '[]');
    return;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of Object.keys(a)) if (!(k in b)) rec(`${p}.${k} only DeckPro`);
    for (const k of Object.keys(b)) if (!(k in a)) rec(`${p}.${k} only ProPresenter`);
    for (const k of Object.keys(a)) if (k in b) cmp(a[k], b[k], `${p}.${k}`);
    return;
  }
  rec(`${p} DeckPro=${JSON.stringify(a)?.slice(0, 60)} ProPresenter=${JSON.stringify(b)?.slice(0, 60)}`);
}

(async () => {
  const reg = new DatabaseSync(path.join(BASE, 'Workspaces/registry-v1.sqlite3'), { readOnly: true });
  let wsId = process.argv[2];
  if (!wsId) {
    const row = reg.prepare(`SELECT key FROM meta WHERE key LIKE 'copied_from:%' AND value = ?`).get(LEGACY);
    wsId = row && row.key.split(':')[1];
  }
  const ws = wsId && reg.prepare('SELECT root_path, display_name FROM workspaces WHERE local_uuid = ?').get(wsId);
  if (!ws) { console.error('No migrated workspace found — pass a workspace uuid.'); process.exit(2); }
  console.log(`Workspace "${ws.display_name}"`);
  const db = new DatabaseSync(pd.documentStorePath(ws.root_path), { readOnly: true });
  const root = await pd.protoRoot();
  const Cue = root.lookupType('rv.data.Cue');

  // Props
  const propsRow = db.prepare(`SELECT snapshot FROM workspace_streams WHERE kind = 'Props' AND scope = 0`).get();
  const legacyProps = path.join(LEGACY, 'Configuration/Props');
  let nProps = 0;
  if (propsRow && fs.existsSync(legacyProps)) {
    const mine = Object.fromEntries((await pd.propCuesToPro7(fs.readFileSync(legacyProps))).map(c => [c.uuid, c]));
    for (const col of pd.loadDoc(propsRow.snapshot).toJSON().root.prop_collections || []) {
      for (const c of col.cues || []) if (mine[c.uuid]) { cmp(mine[c.uuid], c, 'propCue'); nProps++; }
    }
  }

  // Presentation cues
  const P = root.lookupType('rv.data.Presentation');
  let nDecks = 0;
  for (const r of db.prepare(`SELECT core_path, snapshot FROM workspace_streams WHERE kind = 'Presentation' AND availability = 0`).all()) {
    const f = path.join(LEGACY, 'Libraries', r.core_path + '.pro');
    if (!fs.existsSync(f)) continue;
    const obj = P.toObject(P.decode(fs.readFileSync(f)), pd.TO_OBJECT);
    const lcues = pd.loadDoc(r.snapshot).toJSON().root.cues || {};
    for (const c of obj.cues || []) if (lcues[c.uuid?.string]) cmp(pd.convMsg(Cue, c), lcues[c.uuid.string], 'deckCue');
    nDecks++;
  }
  console.log(`Compared ${nProps} props and the cues of ${nDecks} presentations.`);
  // Props are what DeckPro writes today, so any difference there fails.
  // Presentations are only converted for a future in-place deck update
  // (decks go in through ProPresenter's own import), so they're reported only.
  const rows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const propRows = rows.filter(([k]) => k.startsWith('propCue'));
  const deckRows = rows.filter(([k]) => k.startsWith('deckCue'));
  console.log(propRows.length ? `❌ Props: ${propRows.length} kinds of difference` : '✅ Props: DeckPro converts exactly like ProPresenter.');
  for (const [k, n] of propRows.slice(0, 40)) console.log(String(n).padStart(6), k);
  console.log(deckRows.length ? `ℹ️  Presentations: ${deckRows.length} kinds of difference (not written by DeckPro yet)` : '✅ Presentations: exact match.');
  for (const [k, n] of deckRows.slice(0, process.argv.includes('--decks') ? 200 : 10)) console.log(String(n).padStart(6), k);
  process.exit(propRows.length ? 1 : 0);
})();
