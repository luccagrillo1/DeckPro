// Response Card prop elements shrink to fit by default; "Leave as is" (shrink:false) turns it off.
const { buildResponseCardPropCue } = require('./buildProp');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('❌ ' + m); } };
const els = cue => { const out = []; (function walk(o) { if (o && typeof o === "object") { if (o.text && o.bounds) out.push(o); else Object.values(o).forEach(walk); } })(JSON.parse(JSON.stringify(cue))); return out; };
const def = els(buildResponseCardPropCue({ responses: { r1: 'One', r2: 'Two' } }));
ok(def.length === 5, 'five default elements');
ok(def.every(e => e.text.scaleBehavior === 'SCALE_BEHAVIOR_SCALE_FONT_DOWN'), 'all default elements shrink to fit');
const custom = els(buildResponseCardPropCue({ responses: {} }, { rcElements: [
  { role: 'r1', name: 'Response 1', x: 0, y: 0, w: 100, h: 50 },
  { role: 'custom', name: 'Mark 1', text: 'Hi', x: 0, y: 0, w: 100, h: 50, shrink: false },
  { role: 'title', name: 'Response Card', text: 'RC', x: 0, y: 0, w: 100, h: 50, shrink: true },
] }));
ok(custom[0].text.scaleBehavior === 'SCALE_BEHAVIOR_SCALE_FONT_DOWN', 'unset shrinks');
ok(!custom[1].text.scaleBehavior, 'shrink:false leaves text as is');
ok(custom[2].text.scaleBehavior === 'SCALE_BEHAVIOR_SCALE_FONT_DOWN', 'shrink:true shrinks');
console.log(`rcShrink: ${pass} passed, ${fail} failed`); if (fail) process.exit(1);
