// Outline + shadow switched off in a style must export with no outline and no shadow.
const { rtfStartEnd, rtfResponseBody } = require('./rtf');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('❌ ' + m); } };
const dec = b => Buffer.from(b, 'base64').toString('latin1');
const off = { strokeEnabled: false, shadowEnabled: false };
ok(/strokewidth-0 /.test(dec(rtfStartEnd('Hi', { startEndFontAdv: off }))), 'start/end RTF outline off');
ok(/strokewidth-0 /.test(dec(rtfResponseBody('Hi', { bodyFontAdv: off }))), 'RC body RTF outline off');
ok(/strokewidth-60 /.test(dec(rtfResponseBody('Hi', { bodyFontAdv: { strokeEnabled: true, strokeWidth: 3 } }))), 'RC body RTF outline on');
for (const f of ['./builder', './buildProp']) {
  const src = require('fs').readFileSync(require.resolve(f), 'utf8');
  const m = {}; new Function('module', 'require', 'C_BLACK_A', 'hexToColor', 'resolveShadow',
    src.match(/function resolveTextStroke[\s\S]*?\n}\n/)[0] + src.match(/function resolveTextShadow[\s\S]*?\n}\n/)[0] +
    'module.s = resolveTextStroke; module.h = resolveTextShadow;')(m, require, {}, x => x, (a, d) => d);
  ok(m.s(off).strokeWidth === 0, f + ' text stroke off');
  ok(m.h(off, { enable: true }).enable === false, f + ' text shadow off');
  ok(m.s(undefined).strokeWidth === -1, f + ' unset keeps legacy');
}
console.log(`outlineOff: ${pass} passed, ${fail} failed`); if (fail) process.exit(1);
