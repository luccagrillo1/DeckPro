'use strict';

/**
 * buildProp.js
 * Generates a single Pro7 prop (.pro) file containing all props as cues.
 *
 * Matching: parameterName in presentation prop action = cue.name in prop file.
 *
 * Usage:
 *   const { buildAllPropCues, encodePropDocument } = require('./buildProp');
 *
 *   const propSpecs = [
 *     { type: 'scripture', propName: 'John 13:35', reference: 'John 13:35', bodies: [[spans]] },
 *     { type: 'point-single', propName: 'Create Opportunities', bodyText: 'Create Opportunities' },
 *     { type: 'point-revealing', propName: 'Series_1', title: 'Vision', bullets: [...], activeIdx: 0 },
 *   ];
 *
 *   const propDoc = buildAllPropCues(propSpecs);
 *   const buf = await encodePropDocument(propDoc);
 *   fs.writeFileSync('output_Props.pro', buf);
 */

const { randomUUID } = require('crypto');
const protobuf = require('protobufjs');
const path = require('path');
const rtf = require('./rtf');
const { titleAdvFollowingBody, bodyTextAlign } = require('./public/titleAlign');

const PROTO_PATH = path.join(__dirname, 'ProPresenter7-Proto/proto/propDocument.proto');

// ─── Proto loader (cached) ─────────────────────────────────────────────────

let _root = null;
async function getRoot() {
  if (!_root) _root = await protobuf.load(PROTO_PATH);
  return _root;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function uuid() { return { string: randomUUID().toUpperCase() }; }

const RECT_PATH = {
  closed: true,
  points: [
    { point: {},              q0: {},              q1: {} },
    { point: { x: 1 },       q0: { x: 1 },        q1: { x: 1 } },
    { point: { x: 1, y: 1 }, q0: { x: 1, y: 1 },  q1: { x: 1, y: 1 } },
    { point: { y: 1 },       q0: { y: 1 },         q1: { y: 1 } },
  ],
  shape: { type: 'TYPE_RECTANGLE' },
};

const C_WHITE   = { red: 1, green: 1, blue: 1, alpha: 1 };
const C_BLACK_A = { alpha: 1 };
const C_CHORD   = { red: 0.9450980424880981, green: 0.8156862854957581, blue: 0.1882352977991104, alpha: 1 };

// ─── Style helpers ────────────────────────────────────────────────────────

const FONT_ADV_DEFAULTS = () => ({
  yOffset: 0, charSpacing: 0, lineHeight: 1,
  paragraphSpacingBefore: 0, paragraphSpacingAfter: 0,
  alignment: '', italic: false, underline: false, capitalization: '',
});

const DEFAULT_STYLE = {
  bodyFill:    '#2196f2',
  titleFill:   '#a9391a',
  fillEnabled: false,
  bodyFont:     'Montserrat-Medium',
  propBodyFont: 'Montserrat-SemiBold',
  pointFont:    'Montserrat-ExtraBold',
  propPointFont:'Montserrat-ExtraBold',
  pointStackedFont: 'Montserrat-Medium',
  titleFont:    'Montserrat-ExtraBold',
  startEndFont: 'Montserrat-ExtraBold',
  bodySize:      44,
  titleSize:     60,
  startEndSize:  45,
  propBodySize:  80,
  propPointSize: 80,
  pointStackedSize: 66,
  propTitleSize: 110,
  transitionType:         'fade',
  transitionDuration:     0.6,
  propTransitionType:     'fade',
  propTransitionDuration: 0.6,
  // Advanced font styling
  bodyFontAdv:     null,
  propBodyFontAdv: null,
  pointFontAdv:    null,
  propPointFontAdv:null,
  pointStackedFontAdv: null,
  titleFontAdv:    null,
  propTitleFontAdv:null,
  boldFontAdv:     null,
  propBoldFontAdv: null,
  // Prop canvas
  propCanvasW: 3200, propCanvasH: 1280,
  // Prop element bounds
  propBodyX: 0, propBodyY: 853, propBodyW: 3200, propBodyH: 427,
  propPointX: 0, propPointY: 853, propPointW: 3200, propPointH: 427,
  propTitleX: -0.30, propTitleY: 1040, propTitleW: 3200.30, propTitleH: 60,
};

// ─── Transitions ──────────────────────────────────────────────────────────

const TRANSITION_DEFS = {
  fade: {
    name: 'Fade', renderId: '99BDD1C3-EE98-4E80-A8DE-3699CE9F338E',
    behaviorDescription: 'Fade', category: 'Dissolves', defaultDuration: 0.6,
  },
  dissolve: {
    name: 'Dissolve', renderId: 'EC52A828-AD85-4602-B70C-1DEE7C904DB6',
    behaviorDescription: 'Cross Dissolve.', category: 'Dissolves', defaultDuration: 0.6,
  },
  cut: {
    name: 'Cut', renderId: 'AB29D07B-E9E2-4E0A-93BD-AD3EA58120FA',
    behaviorDescription: 'Cut.', category: 'None', defaultDuration: 0,
  },
};

function makeTransition(type, duration) {
  const def = TRANSITION_DEFS[type] || TRANSITION_DEFS.fade;
  const dur = (duration !== undefined && duration !== null) ? duration : def.defaultDuration;
  const t = { effect: { uuid: uuid(), name: def.name, renderId: def.renderId, behaviorDescription: def.behaviorDescription, category: def.category } };
  if (dur > 0) t.duration = dur;
  return t;
}

function hexToColor(hex) {
  const h = (hex || '#000000').replace('#', '');
  return {
    red:   (parseInt(h.slice(0,2),16)||0) / 255,
    green: (parseInt(h.slice(2,4),16)||0) / 255,
    blue:  (parseInt(h.slice(4,6),16)||0) / 255,
    alpha: 1,
  };
}

function resolveStyle(style = {}) {
  const s  = { ...DEFAULT_STYLE, ...style };
  const fa = s.fillEnabled ? 1 : 0;
  const out = {
    ...s,
    cFill:        { ...hexToColor(s.bodyFill),  alpha: fa },
    cTitleFill:   { ...hexToColor(s.titleFill), alpha: fa },
  };
  for (const k of ['bodyFontAdv', 'propBodyFontAdv', 'titleFontAdv', 'propTitleFontAdv', 'boldFontAdv', 'propBoldFontAdv', 'pointFontAdv', 'propPointFontAdv', 'pointStackedFontAdv']) {
    out[k] = { ...FONT_ADV_DEFAULTS(), ...(s[k] || {}) };
  }
  return out;
}

/** Overlay prop-specific size/font overrides so RTF calls use LED-wall values. */
function makePropStyle(rs) {
  return {
    ...rs,
    bodyFont:  rs.propBodyFont  || rs.bodyFont,
    bodySize:  rs.propBodySize  || rs.bodySize,
    bodyFontAdv: rs.propBodyFontAdv ? { ...FONT_ADV_DEFAULTS(), ...rs.propBodyFontAdv } : rs.bodyFontAdv,
    titleFont: rs.propTitleFont || rs.titleFont,
    titleSize: rs.propTitleSize || rs.titleSize,
    titleFontAdv: rs.propTitleFontAdv ? { ...FONT_ADV_DEFAULTS(), ...rs.propTitleFontAdv } : rs.titleFontAdv,
    // Emphasis (alt-span) advanced styling on the LED wall
    boldFont: rs.propBoldFont || rs.boldFont || rs.propBodyFont || rs.bodyFont,
    boldFontAdv: rs.propBoldFontAdv ? { ...FONT_ADV_DEFAULTS(), ...rs.propBoldFontAdv } : rs.boldFontAdv,
    // Point text on the LED wall has its own font entry, falling back to the main point font
    pointFont:    rs.propPointFont || rs.pointFont,
    pointSize:    rs.propPointSize || rs.pointSize || rs.propBodySize || rs.bodySize,
    pointFontAdv: rs.propPointFontAdv
      ? { ...FONT_ADV_DEFAULTS(), ...rs.propPointFontAdv }
      : (rs.pointFontAdv || (rs.propBoldFontAdv ? { ...FONT_ADV_DEFAULTS(), ...rs.propBoldFontAdv } : rs.boldFontAdv)),
  };
}

const SHADOW_STD = { angle: 315, offset: 5, radius: 5, color: C_BLACK_A, opacity: 0.75 };
const TXT_SHADOW = { angle: 315, offset: 2, radius: 3, color: C_BLACK_A, opacity: 1, enable: true };

const APP_INFO = {
  platform: 'PLATFORM_MACOS',
  platformVersion: { majorVersion: 26, patchVersion: 1 },
  application: 'APPLICATION_PROPRESENTER',
  applicationVersion: { majorVersion: 20, patchVersion: 1, build: '335544583' },
};

// ─── Element builder for props ────────────────────────────────────────────

function makeTextElement({ name, x, y, w, h, rtfData, font, fontSize, center, charCount, vertAlign, scaleBehavior, margins, adv, spans, altAdv }, rs = {}) {
  const id = uuid();
  const hasAlt = (spans || []).some(s => s.alt);
  const customAttrs = hasAlt
    ? spanCapitalizationRanges(spans, adv, altAdv)
    : capitalizationCustomAttributes(adv, charCount);
  const paraStyle = {
    lineHeightMultiple: adv?.lineHeight ?? 1,
    defaultTabInterval: 84,
    textList: {},
  };
  // Paragraph alignment follows the font's Advanced → Alignment when set,
  // otherwise the element's default (centered for point/title, natural-left for body).
  // LEFT is the proto default, so it's left unset (matches the RTF's natural-left).
  const _al = adv && adv.alignment;
  const _alignEnum = _al === 'right' ? 'ALIGNMENT_RIGHT'
                   : _al === 'center' ? 'ALIGNMENT_CENTER'
                   : _al === 'justify' ? 'ALIGNMENT_JUSTIFIED'
                   : _al === 'left' ? null
                   : (center ? 'ALIGNMENT_CENTER' : null);
  if (_alignEnum) paraStyle.alignment = _alignEnum;

  return {
    uuid: id,
    name,
    bounds: { origin: { x, y }, size: { width: w, height: h } },
    opacity: 1,
    path: RECT_PATH,
    fill: { color: rs.cFill || hexToColor('#2196f2') },
    stroke: resolveStroke(adv, { width: 3, color: C_WHITE }),
    shadow: resolveShadow(adv, SHADOW_STD),
    feather: { radius: 0.05 },
    text: {
      attributes: {
        font: { name: font, size: fontSize, bold: !!adv?.bold, family: font },
        ...capitalizationAttr(adv),
        textSolidFill: adv?.color ? hexToColor(adv.color) : C_WHITE,
        underlineStyle: {},
        paragraphStyle: paraStyle,
        strikethroughStyle: {},
        ...resolveTextStroke(adv),
        customAttributes: customAttrs,
      },
      shadow: resolveTextShadow(adv, TXT_SHADOW),
      rtfData,
      ...(resolveScaleBehavior(adv, scaleBehavior) !== undefined ? { scaleBehavior: resolveScaleBehavior(adv, scaleBehavior) } : {}),
      ...(vertAlign ? { verticalAlignment: vertAlign } : {}),
      margins: margins ?? {},
      isSuperscriptStandardized: true,
      transformDelimiter: '  •  ',
      chordPro: { color: C_CHORD },
    },
    textLineMask: {},
  };
}

function makeSlot(element, info = 3) {
  return {
    element,
    info,
    textScroller: { scrollRate: 0.5, shouldRepeat: true },
  };
}

// ─── Prop cue builder ─────────────────────────────────────────────────────

/**
 * Returns a single cue object for inclusion in a PropDocument.
 * cue.name = propName → matched by parameterName in presentation prop action.
 */
function makePropCue(propName, elements, transition, rs = {}, uuidOverride = null) {
  return {
    uuid: uuidOverride ? { string: uuidOverride } : uuid(),
    name: propName,
    hotKey: {},
    completionActionType: 'COMPLETION_ACTION_TYPE_LAST',
    isEnabled: true,
    actions: [{
      uuid: uuid(),
      isEnabled: true,
      type: 'ACTION_TYPE_PRESENTATION_SLIDE',
      slide: {
        prop: {
          baseSlide: {
            elements,
            elementBuildOrder: [],
            size: { width: rs.propCanvasW ?? 1920, height: rs.propCanvasH ?? 1080 },
            uuid: uuid(),
          },
          transition,
        },
      },
    }],
  };
}

// ─── Font adv helpers ────────────────────────────────────────────────────

function resolveVertAlign(adv, defaultVal) {
  const map = { top: 'VERTICAL_ALIGNMENT_TOP', middle: 'VERTICAL_ALIGNMENT_MIDDLE', bottom: 'VERTICAL_ALIGNMENT_BOTTOM' };
  return (adv?.verticalAlignment && map[adv.verticalAlignment]) || defaultVal;
}

function resolveMargins(adv, defaults = {}) {
  return {
    left:   adv?.marginLeft   ?? defaults.left   ?? 0,
    top:    adv?.marginTop    ?? defaults.top    ?? 0,
    right:  adv?.marginRight  ?? defaults.right  ?? 0,
    bottom: adv?.marginBottom ?? defaults.bottom ?? 0,
  };
}

// Mirrors bodyBlockTop in builder.js — keep both in sync.
// Top edge of a body text block of `blockH` px, where Pro7 actually draws it:
// inside the box's top/bottom margins, placed by the row's vertical
// alignment (BOTTOM when unset — same default the body element is written
// with). Auto Title Y used to assume bottom-flush with no margin, landing the
// title a full bottom margin (60px by default) too low — into the text — and
// nowhere near it for a middle- or top-aligned body.
function bodyBlockTop(by, bh, adv, marginDefaults, blockH) {
  const m = resolveMargins(adv, marginDefaults);
  const top = by + m.top, bottom = by + bh - m.bottom;
  const va = resolveVertAlign(adv, 'VERTICAL_ALIGNMENT_BOTTOM');
  if (va === 'VERTICAL_ALIGNMENT_TOP') return top;
  if (va === 'VERTICAL_ALIGNMENT_MIDDLE') return top + (bottom - top - blockH) / 2;
  return bottom - blockH;
}

function resolveScaleBehavior(adv, defaultVal) {
  const v = adv?.scaleBehavior;
  if (!v) return defaultVal;
  if (v === 'none') return undefined;
  // "Grow or shrink" is no longer offered: Pro7 then sizes the text to fill the
  // whole box, which throws out Fit Width and Auto Title Y (title and body blew
  // up and overlapped on the LED wall). Styles that still carry it shrink only.
  if (v === 'SCALE_BEHAVIOR_SCALE_FONT_UP_DOWN') return 'SCALE_BEHAVIOR_SCALE_FONT_DOWN';
  return v;
}

// Mirrors builder.js — LED-wall (prop) text needs the same meta-level
// capitalization attribute as the main screen, or ProPresenter won't render it.
function resolveCapitalization(adv) {
  const map = {
    allCaps: 'CAPITALIZATION_ALL_CAPS',
    smallCaps: 'CAPITALIZATION_SMALL_CAPS',
    titleCase: 'CAPITALIZATION_TITLE_CASE',
    startCase: 'CAPITALIZATION_START_CASE',
  };
  return map[adv?.capitalization] || null;
}
function capitalizationAttr(adv) {
  const cap = resolveCapitalization(adv);
  return cap ? { capitalization: cap } : {};
}
function capitalizationCustomAttributes(adv, charCount) {
  if (!charCount) return [];
  const cap = resolveCapitalization(adv);
  return cap ? [{ range: { end: charCount }, capitalization: cap }] : [{ range: { end: charCount } }];
}

// Mirrors builder.js — see its spanCapitalizationRanges for the full rationale.
// Every range gets an explicit value (CAPITALIZATION_NONE when unset) rather than
// omitting the field, since an omitted field inherits the element's base
// capitalization instead of explicitly clearing it.
function spanCapitalizationRanges(spans, baseAdv, altAdv) {
  const list = spans || [];
  const totalLen = list.reduce((n, s) => n + (s.text || '').length, 0);
  if (!totalLen) return [];
  const NONE = 'CAPITALIZATION_NONE';
  const ranges = [];
  let pos = 0, curCap = null, curStart = 0;
  for (const s of list) {
    const len = (s.text || '').length;
    if (!len) continue;
    const cap = resolveCapitalization(s.alt ? altAdv : baseAdv) || NONE;
    if (pos === 0) { curCap = cap; curStart = 0; }
    else if (cap !== curCap) {
      ranges.push({ range: { start: curStart, end: pos }, capitalization: curCap });
      curCap = cap; curStart = pos;
    }
    pos += len;
  }
  ranges.push({ range: { start: curStart, end: pos }, capitalization: curCap });
  return ranges;
}

function resolveStroke(adv, defaultStroke) {
  if (!adv?.strokeEnabled) return defaultStroke;
  return { width: adv.strokeWidth ?? 1, color: hexToColor(adv.strokeColor || '#ffffff') };
}

function resolveShadow(adv, defaultShadow) {
  if (!adv?.shadowEnabled) return defaultShadow;
  return {
    angle:   adv.shadowAngle  ?? 315,
    offset:  adv.shadowOffset ?? 5,
    radius:  adv.shadowBlur   ?? 5,
    color:   hexToColor(adv.shadowColor || '#000000'),
    opacity: (adv.shadowOpacity ?? 75) / 100,
  };
}

// TEXT-level stroke/shadow — what ProPresenter actually renders on the text
// (mirrors builder.js; the element-level stroke/shadow above don't drive text).
function resolveTextStroke(adv) {
  if (adv?.strokeEnabled === false) return { strokeWidth: 0, strokeColor: C_BLACK_A }; // switched off = no outline
  if (!adv?.strokeEnabled) return { strokeWidth: -1, strokeColor: C_BLACK_A };
  return {
    strokeWidth: -(adv.strokeWidth ?? 1),
    strokeColor: hexToColor(adv.strokeColor || '#000000'),
  };
}
function resolveTextShadow(adv, defaultShadow) {
  if (adv?.shadowEnabled === false) return { ...defaultShadow, enable: false }; // switched off = no shadow
  if (!adv?.shadowEnabled) return defaultShadow;
  return { ...resolveShadow(adv, defaultShadow), enable: true };
}

// ─── Auto prop title Y estimation ────────────────────────────────────────

// Display 2 (LED wall) counterpart to estimateTitleY in builder.js — same
// formula, same reasoning (see that function's doc comment for the full
// derivation and why capAscent, not the real first line's ink top). `metrics`
// is { ascent, descent, capAscent } for Display 2's OWN resolved font —
// independent of Display 1's, since Display 2 has its own canvas size, font,
// and box width (see computeOptimalBodyWidth's `display` param). `knownLines`
// must be Display 2's own propBodyLines, never Display 1's bodyLines — this
// function has exactly one caller (buildScripturePropCue), always reached
// only when propAutoTitleY is on, so unlike estimateTitleY there's no
// legitimate caller left that would ever need to approximate: missing real
// data here is always a bug upstream, so this always throws rather than
// falling back to a char-width guess.
function estimatePropTitleY(spans, bw, prs, knownLines, metrics) {
  // Real canvas pixels throughout this function (by/bh/th are all pixel
  // coordinates) — NOT RTF half-points, so bodySize must NOT be doubled here.
  const gap = prs.propTitleAutoGap ?? 16;
  const by = prs.propBodyY ?? 729.98;
  const bh = prs.propBodyH ?? 350.02;
  const th = prs.propTitleH ?? 50.51;

  const hasReal = Number.isFinite(knownLines) && knownLines > 0 && metrics
    && Number.isFinite(metrics.ascent) && Number.isFinite(metrics.descent) && Number.isFinite(metrics.capAscent)
    && Number.isFinite(metrics.titleAscent) && Number.isFinite(metrics.titleDescent);
  if (!hasReal) {
    throw new Error(
      `estimatePropTitleY: a real Fit Width result (knownLines + body ascent/descent/capAscent + title ascent/descent, ` +
      `Display 2's own — never Display 1's) is required but wasn't available (knownLines=${knownLines}, metrics=${JSON.stringify(metrics)}). ` +
      `This means a scripture slide with propAutoTitleY on reached prop export without a valid cached Display-2 fit — a bug upstream, not something to approximate.`
    );
  }

  // See estimateTitleY in builder.js for the full derivation of both halves
  // of this formula — same reasoning, Display 2's own metrics throughout.
  // lineHeight sources match exactly what buildScripturePropCue's real
  // elements render with: body uses prs.propBodyFontAdv (raw, not the
  // Display-1-inheriting prs.bodyFontAdv), title uses prs.titleFontAdv
  // (already resolved/inheriting by makePropStyle).
  const lineH    = (metrics.ascent + metrics.descent) * (prs.propBodyFontAdv?.lineHeight ?? 1);
  // Same box, margins and alignment buildScripturePropCue writes (incl. yOffset).
  const blockTop = bodyBlockTop(by + (prs.propBodyFontAdv?.yOffset ?? 0), bh, prs.propBodyFontAdv, { bottom: 60 },
    knownLines * lineH);
  const inkTop   = blockTop + (metrics.ascent - metrics.capAscent);

  // See estimateTitleY's scale-down note: when titleH is shorter than the
  // title font's natural line, ProPresenter shrinks the font to fit instead
  // of overflowing, so clamp to titleH there too.
  const titleNaturalLineH = (metrics.titleAscent + metrics.titleDescent) * (prs.titleFontAdv?.lineHeight ?? 1);
  const titleScalesDown = resolveScaleBehavior(prs.titleFontAdv, 'SCALE_BEHAVIOR_SCALE_FONT_DOWN') === 'SCALE_BEHAVIOR_SCALE_FONT_DOWN';
  const titleLineH = titleScalesDown ? Math.min(titleNaturalLineH, th) : titleNaturalLineH;
  const align = (prs.titleFontAdv && prs.titleFontAdv.verticalAlignment) || 'middle';
  const inkBottomBelowBoxTop = align === 'top'    ? titleLineH
                             : align === 'bottom' ? th
                             : /* middle */         (th + titleLineH) / 2;
  const titleY = inkTop - gap - inkBottomBelowBoxTop;
  // See estimateTitleY: auto-shrinking the body font when a long body leaves
  // no room is explicitly deferred — clamp instead of silently resizing.
  return Math.round(Math.max(0, titleY));
}

// How far to move the scripture block (title box top → last body line's
// bottom) so it sits in the vertical middle of the LED wall. If the block is
// taller than the wall it pins to the top edge instead.
function propCenterShift(titleY, prs, knownLines, ascent, descent) {
  const by = prs.propBodyY ?? 729.98;
  const bh = prs.propBodyH ?? 350.02;
  const ch = prs.propCanvasH ?? 1080;
  const textH = knownLines * (ascent + descent) * (prs.propBodyFontAdv?.lineHeight ?? 1);
  const blockTop = bodyBlockTop(by + (prs.propBodyFontAdv?.yOffset ?? 0), bh, prs.propBodyFontAdv, { bottom: 60 }, textH);
  const groupTop = titleY, groupH = blockTop + textH - titleY;
  if (!Number.isFinite(groupH) || groupH <= 0) return 0;
  const want = Math.max(0, (ch - groupH) / 2);
  return Math.round((want - groupTop) * 100) / 100;
}

// ─── Prop cue builders ────────────────────────────────────────────────────

/**
 * Scripture prop cue: body text (all bodies concatenated) + reference bar.
 * Returns a cue object.
 */
function buildScripturePropCue(spec, rs = {}) {
  const { propName, reference, bodies } = spec;
  const prs = makePropStyle(rs);
  // Every part at once. Fit Width's OWN Display-2 hard-break layout (see
  // buildSpec in public/app.js) was measured on this same joined text, so it
  // replaces the whole thing — never Display 1's spec.bodyDisplaySpans.
  // propJoins[i] goes between part i and i+1: what "Split for main screen"
  // cut at (a space, or a poetry line break), so the passage reads as if it
  // was never split; hand splits keep a line break.
  const allSpans = spec.propBodyDisplaySpans || bodies.reduce((acc, body, idx) => {
    if (idx > 0) acc.push({ text: spec.propJoins?.[idx - 1] === ' ' ? ' ' : '\n', bold: false });
    return acc.concat(body);
  }, []);

  const bodyRtf   = rtf.rtfBody(allSpans, prs);
  const plainBody = allSpans.map(s => s.text).join('');

  // Fit Width override (per-slide, computed against Display 2's OWN metrics —
  // see computeSlideFitWidth in public/app.js) takes precedence over the
  // palette's static prop width. Uses Display 2's own propBodyX/propBodyW —
  // not Display 1's spec.bodyX/bodyW, which is a different box fitted to
  // (possibly) different text on a different canvas.
  const bx = spec.propBodyX ?? prs.propBodyX ?? 0;
  const by = prs.propBodyY ?? 729.98;
  const bw = spec.propBodyW ?? prs.propBodyW ?? prs.propCanvasW ?? 1920;
  const bh = prs.propBodyH ?? 350.02;
  const bodyYOff = prs.propBodyFontAdv?.yOffset ?? 0;

  const bodyEl = makeTextElement({
    name: 'body',
    x: bx, y: by + bodyYOff, w: bw, h: bh,
    rtfData: bodyRtf,
    font: prs.bodyFont || 'Montserrat-SemiBold',
    fontSize: prs.bodySize || 80,
    center: false,
    charCount: plainBody.length,
    vertAlign: resolveVertAlign(prs.propBodyFontAdv, 'VERTICAL_ALIGNMENT_BOTTOM'),
    scaleBehavior: 'SCALE_BEHAVIOR_SCALE_FONT_DOWN',
    margins: resolveMargins(prs.propBodyFontAdv, { bottom: 60 }),
    adv: prs.propBodyFontAdv,
    spans: allSpans,
    altAdv: prs.boldFontAdv,
  }, rs);

  const th = prs.propTitleH ?? 50.51;
  const tx = prs.propTitleX ?? -0.18;
  const tw = prs.propTitleW ?? (prs.propCanvasW ?? 1920) + 0.18;
  // Line the reference text up with the verse box (on by default).
  if (prs.propTitleFollowsBody !== false) {
    prs.titleFontAdv = titleAdvFollowingBody({
      titleX: tx, titleW: tw, titleAdv: prs.titleFontAdv,
      bodyX: bx, bodyW: bw, bodyAlign: bodyTextAlign(prs.propBodyFontAdv, allSpans),
      bodyMarginLeft: prs.propBodyFontAdv?.marginLeft ?? 0,
      bodyMarginRight: prs.propBodyFontAdv?.marginRight ?? 0,
    });
  }
  const titleRtf = rtf.rtfTitle(reference, prs);
  const titleYOff = prs.titleFontAdv?.yOffset ?? 0;
  // A genuinely empty body (no text at all — an unfinished placeholder slide,
  // not a Fit Width bug) has nothing for Fit Width to have measured, so
  // estimatePropTitleY would be throwing over a non-bug. Use the same static
  // fallback as propAutoTitleY-off instead of hard-failing the whole export
  // over one unfinished slide elsewhere in the deck.
  const hasBodyText = allSpans.some(s => (s.text || '').trim());
  let titleY;
  if (prs.propAutoTitleY && hasBodyText) {
    // Display 2's own independent result — never spec.bodyLines/ascent/etc,
    // which are Display 1's (see computeSlideFitWidth in public/app.js: main
    // and prop are two separate computeOptimalBodyWidth searches).
    titleY = estimatePropTitleY(allSpans, bw, prs, spec.propBodyLines,
      { ascent: spec.propAscent, descent: spec.propDescent, capAscent: spec.propCapAscent,
        titleAscent: spec.propTitleAscent, titleDescent: spec.propTitleDescent });
  } else {
    titleY = prs.propTitleY ?? (by + (prs.propTitleGapShort ?? 0));
  }

  // Center on wall: reference + gap + verse move together as one block,
  // centred on the whole LED wall height. Rides on Auto Title Y (same gap).
  const centerShift = prs.propAutoTitleY && prs.propCenterY && hasBodyText
    ? propCenterShift(titleY, prs, spec.propBodyLines, spec.propAscent, spec.propDescent) : 0;
  titleY += centerShift;
  bodyEl.bounds.origin.y += centerShift;

  const titleEl = makeTextElement({
    name: 'reference',
    x: tx, y: titleY + titleYOff, w: tw, h: th,
    rtfData: titleRtf,
    font: prs.titleFont || 'Montserrat-ExtraBold',
    fontSize: prs.titleSize || 60,
    center: true,
    charCount: reference.length,
    scaleBehavior: 'SCALE_BEHAVIOR_SCALE_FONT_DOWN',
    vertAlign: resolveVertAlign(prs.titleFontAdv, 'VERTICAL_ALIGNMENT_MIDDLE'),
    margins: resolveMargins(prs.titleFontAdv, {}),
    adv: prs.titleFontAdv,
  }, prs);

  return makePropCue(propName, [makeSlot(bodyEl), makeSlot(titleEl)], rs._propTransition ?? rs._transition, rs, spec.slotUuid ?? null);
}

/**
 * Point single prop cue: highlighted point text, centered.
 * Returns a cue object.
 */
function buildPointSinglePropCue(spec, rs = {}) {
  const { propName, bodyText } = spec;
  const prs = makePropStyle(rs);
  // Split mode: Display 2 shows its own independent text (propBodyText)
  // instead of mirroring Display 1's bodyText — see buildSpec in
  // public/app.js. Falls back to bodyText for normal (mirrored) single mode.
  const propRawText = spec.mode === 'split' ? (spec.propBodyText || '') : bodyText;
  // Display 2's own hard-break override (spans, bold preserved), independent
  // of Display 1's spec.bodyDisplaySpans.
  const bodyDisplay = spec.propBodyDisplaySpans || spec.propBodyDisplayText || propRawText;
  const bodyRtf = rtf.rtfPointBody(bodyDisplay, prs);
  const adv     = prs.pointFontAdv || prs.boldFontAdv || {};

  // Fit Width override (per-slide, computed against Display 2's own metrics)
  // takes precedence over the palette's static prop width. Uses Display 2's
  // OWN propBodyX/propBodyW — not Display 1's bodyX/bodyW, which is a
  // different box fitted to (possibly) different text on a different canvas.
  const bx = spec.propBodyX ?? prs.propPointX ?? prs.propBodyX ?? 0;
  const by = prs.propPointY ?? prs.propBodyY ?? 729.98;
  const bw = spec.propBodyW ?? prs.propPointW ?? prs.propBodyW ?? prs.propCanvasW ?? 1920;
  const bh = prs.propPointH ?? prs.propBodyH ?? 350.02;
  const boldYOff = adv.yOffset ?? 0;

  const bodyEl = makeTextElement({
    name: 'body',
    x: bx, y: by + boldYOff, w: bw, h: bh,
    rtfData: bodyRtf,
    font: prs.pointFont || 'Montserrat-ExtraBold',
    fontSize: prs.pointSize || prs.bodySize || 80,
    center: true,
    charCount: propRawText.length,
    vertAlign: resolveVertAlign(adv, 'VERTICAL_ALIGNMENT_BOTTOM'),
    scaleBehavior: 'SCALE_BEHAVIOR_SCALE_FONT_DOWN',
    margins: resolveMargins(adv, {}),
    adv,
  }, rs);

  return makePropCue(propName, [makeSlot(bodyEl)], rs._propTransition ?? rs._transition, rs, spec.slotUuid ?? null);
}

/**
 * Revealing point prop cue: shows bullets up to and including activeIdx,
 * with the active one highlighted. Optional title shown as header.
 * Returns a cue object.
 */
function buildRevealingPointPropCue(spec, rs = {}) {
  const { propName, title, bullets, activeIdx } = spec;
  const prs            = makePropStyle(rs);
  const visibleBullets = bullets.slice(0, activeIdx + 1);
  const rtfData        = rtf.rtfRevealingPoints(visibleBullets, title || null, prs);
  const plainText      = visibleBullets.map((p, i) => `${i + 1} \u2014 ${rtf.bulletToText(p)}`).join('\n');
  const adv            = prs.pointFontAdv || prs.boldFontAdv || {};

  // Fit Width override (per-slide, computed against Display 2's OWN metrics,
  // sized off the widest bullet so the box stays static across the reveal
  // sequence) takes precedence over the palette's static prop width. Uses
  // Display 2's own propBodyX/propBodyW — not Display 1's spec.bodyX/bodyW,
  // which is a different box fitted to a different canvas.
  const bx = spec.propBodyX ?? prs.propPointX ?? prs.propBodyX ?? 0;
  const by = prs.propPointY ?? prs.propBodyY ?? 729.98;
  const bw = spec.propBodyW ?? prs.propPointW ?? prs.propBodyW ?? prs.propCanvasW ?? 1920;
  const bh = prs.propPointH ?? prs.propBodyH ?? 350.02;
  const boldYOff = adv.yOffset ?? 0;

  const bodyEl = makeTextElement({
    name: 'body',
    x: bx, y: by + boldYOff, w: bw, h: bh,
    rtfData,
    font: prs.pointFont || 'Montserrat-ExtraBold',
    fontSize: prs.pointSize || prs.bodySize || 80,
    center: true,
    charCount: plainText.length,
    vertAlign: resolveVertAlign(adv, 'VERTICAL_ALIGNMENT_BOTTOM'),
    scaleBehavior: 'SCALE_BEHAVIOR_SCALE_FONT_DOWN',
    margins: resolveMargins(adv, {}),
    adv,
  }, prs);

  return makePropCue(propName, [makeSlot(bodyEl)], rs._propTransition ?? rs._transition, rs, spec.slotUuid ?? null);
}

// ─── Response Card prop cue ───────────────────────────────────────────────

// Default Response Card elements for the LED wall prop (display 2). The base 5
// (title + 4 responses) plus any custom elements live per-scheme as
// rs.rcElements; users edit name/text/position/style and add more via the UI.
// font/size/color/align empty ('' or 0) = inherit the scheme's prop title/body.
function DEFAULT_RC_ELEMENTS() {
  return [
    { id: 'rc-title', role: 'title', name: 'Response Card', text: 'Response Card', x: 325, y: 856, w: 2550, h: 400, font: '', size: 0, color: '', align: 'center' },
    { id: 'rc-r1',    role: 'r1',    name: 'Response 1',    text: '',              x: 400, y: 150, w: 2600, h: 150, font: '', size: 0, color: '', align: 'center' },
    { id: 'rc-r2',    role: 'r2',    name: 'Response 2',    text: '',              x: 400, y: 330, w: 2600, h: 150, font: '', size: 0, color: '', align: 'center' },
    { id: 'rc-r3',    role: 'r3',    name: 'Response 3',    text: '',              x: 400, y: 510, w: 2600, h: 150, font: '', size: 0, color: '', align: 'center' },
    { id: 'rc-r4',    role: 'r4',    name: 'Response 4',    text: '',              x: 400, y: 690, w: 2600, h: 150, font: '', size: 0, color: '', align: 'center' },
  ];
}

function buildResponseCardPropCue(spec, rs = {}) {
  const prs = makePropStyle(rs);
  const responses = spec.responses || {};
  // Per-scheme, fully-editable element list (display 2). Response 1-4 text
  // comes from the Response Card deck item; title/custom text from the element.
  const defs = (Array.isArray(rs.rcElements) && rs.rcElements.length) ? rs.rcElements : DEFAULT_RC_ELEMENTS();
  const roleText = {
    r1: responses.r1 || '', r2: responses.r2 || '', r3: responses.r3 || '', r4: responses.r4 || '',
  };
  const elements = defs.map(el => {
    const isTitle = el.role === 'title';
    const text = (el.role in roleText) ? roleText[el.role] : (el.text || '');
    // Empty font/size/color inherit the scheme's prop title/body styling.
    const font  = el.font  || (isTitle ? (prs.titleFont || 'Montserrat-ExtraBold') : (prs.bodyFont || 'Montserrat-SemiBold'));
    const size  = el.size  || (isTitle ? (prs.titleSize || 110) : (prs.bodySize || 80));
    const color = el.color || ((isTitle ? prs.titleFontAdv : prs.bodyFontAdv) || {}).color || '';
    const align = el.align || 'center';
    // Mini-style so the shared RTF generator picks up this element's font/size/colour.
    const elStyle = { bodyFont: font, bodySize: size, bodyFontAdv: { color, alignment: align } };
    const elEl = makeTextElement({
      name: el.name || 'response element',
      x: el.x ?? 0, y: el.y ?? 0, w: el.w ?? 2600, h: el.h ?? 150,
      rtfData: rtf.rtfResponseBody(text, elStyle),
      font, fontSize: size,
      center: align === 'center',
      charCount: (text || '').length,
      vertAlign: 'VERTICAL_ALIGNMENT_MIDDLE',
      // Shrink to fit unless the element is set to "Leave as is" (shrink: false).
      scaleBehavior: el.shrink === false ? undefined : 'SCALE_BEHAVIOR_SCALE_FONT_DOWN',
      margins: {},
      adv: { color, alignment: align },
    }, prs);
    return makeSlot(elEl);
  });

  return makePropCue(spec.propName || 'Response Card', elements, rs._propTransition ?? rs._transition, rs, spec.slotUuid ?? null);
}

// ─── PropDocument assembler ───────────────────────────────────────────────

/**
 * Builds a full PropDocument object containing all prop cues.
 *
 * @param {Array} propSpecs - Array of prop spec objects:
 *   { type: 'scripture',       propName, reference, bodies }
 *   { type: 'point-single',    propName, bodyText }
 *   { type: 'point-revealing', propName, title?, bullets, activeIdx }
 *   { type: 'response-card',   propName, responses }
 * @returns {object} PropDocument-shaped JS object ready for encodePropDocument()
 */
/**
 * Resolve a transition from a per-spec override or fall back to the global prop transition.
 * specTrans: { type, duration } or null/undefined
 * globalTrans: makeTransition result (the global prop transition object)
 */
function resolveSpecTransition(specTrans, rs) {
  if (specTrans?.type && specTrans.type !== 'default') {
    return makeTransition(specTrans.type, specTrans.duration);
  }
  return rs._propTransition;
}

function buildAllPropCues(propSpecs, style = {}, collectionName = 'DeckPro Slot 1') {
  const rs = resolveStyle(style);
  rs._transition     = makeTransition(rs.transitionType     || 'fade', rs.transitionDuration);
  rs._propTransition = makeTransition(rs.propTransitionType || 'fade', rs.propTransitionDuration);

  const cues = propSpecs.map(spec => {
    // Determine this cue's transition
    let specTrans;
    if (spec.type === 'point-revealing') {
      // Use propInitialTransition for activeIdx=0, propRevealTransition for subsequent
      specTrans = spec.activeIdx === 0
        ? (spec.propInitialTransition || spec.propTransition)
        : (spec.propRevealTransition  || spec.propTransition);
    } else {
      specTrans = spec.propTransition;
    }

    const cueRs = { ...rs, _propTransition: resolveSpecTransition(specTrans, rs) };

    switch (spec.type) {
      case 'scripture':
        return buildScripturePropCue(spec, cueRs);
      case 'point-single':
        return buildPointSinglePropCue(spec, cueRs);
      case 'point-revealing':
        return buildRevealingPointPropCue(spec, cueRs);
      case 'response-card':
        return buildResponseCardPropCue(spec, cueRs);
      case 'manual':
        // Blank cue — slot reserved, user builds the prop manually in Pro7
        return makePropCue(spec.propName, [], cueRs._propTransition ?? cueRs._transition, cueRs, spec.slotUuid ?? null);
      default:
        throw new Error(`Unknown prop spec type: ${spec.type}`);
    }
  });

  return {
    applicationInfo: APP_INFO,
    cues,
    transition: rs._propTransition,
    propCollections: [{
      uuid: uuid(),
      name: collectionName,
      singlePropEnabled: true,
      items: cues.map(c => ({ propCueUuid: c.uuid })),
      cues,
    }],
  };
}

// ─── Encoder ──────────────────────────────────────────────────────────────

async function encodePropDocument(propDocObj) {
  const root = await getRoot();
  const PropDocument = root.lookupType('rv.data.PropDocument');
  const errMsg = PropDocument.verify(PropDocument.fromObject(propDocObj));
  if (errMsg) throw new Error(`PropDocument verify failed: ${errMsg}`);
  const msg = PropDocument.fromObject(propDocObj);
  return PropDocument.encode(msg).finish();
}

// A PropDocument buffer (a _Props.pro or Configuration/Props) as a plain
// object, same options as encode.js's decodePresentationBuffer.
async function decodePropDocument(buf) {
  const root = await getRoot();
  const PropDocument = root.lookupType('rv.data.PropDocument');
  return PropDocument.toObject(PropDocument.decode(buf), { enums: String, defaults: true });
}

module.exports = {
  decodePropDocument,
  buildScripturePropCue,
  buildPointSinglePropCue,
  buildRevealingPointPropCue,
  buildResponseCardPropCue,
  buildAllPropCues,
  encodePropDocument,
  // Legacy aliases for any external callers
  buildScriptureProp: ({ cueUuid, reference, body }) =>
    ({ ...buildScripturePropCue({ propName: cueUuid, reference, bodies: [body] }), cues: undefined }),
};
