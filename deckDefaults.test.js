// Deck Settings: new Scripture/Point slides take this deck's defaults for
// Fit Width, + Display 2, Strip, Verse numbers and Superscript; verse number
// settings are per slide. Pulls the real functions out of public/app.js.
const fs = require('fs'), vm = require('vm');
const src = fs.readFileSync(__dirname + '/public/app.js', 'utf8');
function fn(name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) throw new Error('missing ' + name);
  let depth = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
  return src.slice(i, j + 1);
}
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.error('FAIL', n, x ?? ''); } };
const ctx = { state: null, uid: () => Math.random().toString(36).slice(2), render() {} };
vm.createContext(ctx);
vm.runInContext(['deckSlideDefaults', 'addSlide', 'slideHasVerseNums', 'slideVerseNums', 'slideVerseSuper'].map(fn).join('\n'), ctx);
const fresh = (config = {}) => { ctx.state = { config, slides: [{ id: 'start', type: 'start' }, { id: 'end', type: 'end' }], activeId: 'start' }; };
const added = () => ctx.state.slides.find(s => s.id === ctx.state.activeId);

fresh();
ctx.addSlide('scripture'); let s = added();
ok('built-in: fit on', s.fitWidth === true && s.propFitWidth === true);
ok('built-in: strip off, verses off, super on', s.stripNewlines === false && s.verseNumbers === false && s.verseSuper === true);
ctx.addSlide('point'); s = added();
ok('point built-in', s.fitWidth === true && s.propFitWidth === true && !('verseNumbers' in s));

fresh({ verseNumbers: true, verseSuper: false });
ok('legacy app-wide verse pref seeds deck default', ctx.deckSlideDefaults().verseNumbers === true && ctx.deckSlideDefaults().verseSuper === false);

fresh({ slideDefaults: { fitWidth: false, propFitWidth: true, stripNewlines: true, verseNumbers: true, verseSuper: false }, verseNumbers: false });
ctx.addSlide('scripture'); s = added();
ok('deck: fit off → display 2 off too', s.fitWidth === false && s.propFitWidth === false);
ok('deck: strip + verses', s.stripNewlines === true && s.verseNumbers === true && s.verseSuper === false);
ok('slide verse helpers read the slide', ctx.slideVerseNums(s) === true && ctx.slideVerseSuper(s) === false);
ctx.addSlide('point'); s = added();
ok('deck: point fit off', s.fitWidth === false && s.propFitWidth === false);
ctx.addSlide('blank'); s = added();
ok('blank untouched', !('fitWidth' in s));

fresh({ slideDefaults: { fitWidth: true, propFitWidth: false } });
ctx.addSlide('point'); s = added();
ok('deck: fit on, display 2 off', s.fitWidth === true && s.propFitWidth === false);

// Older slides without their own verse setting
fresh({ slideDefaults: { verseNumbers: false, verseSuper: true } });
const old = { type: 'scripture', bodies: [[{ text: '16', verseNum: true, super: false }, { text: 'For God' }]] };
ok('old slide with numbers stays on', ctx.slideVerseNums(old) === true);
ok('old slide keeps its own superscript', ctx.slideVerseSuper(old) === false);
ok('old slide without numbers → deck default', ctx.slideVerseNums({ type: 'scripture', bodies: [[{ text: 'x' }]] }) === false);

console.log(`deckDefaults: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
