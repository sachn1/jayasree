/**
 * jayasree - self-contained stroke-trace animation library.
 *
 * No server, no font file, no build step required at runtime.
 *
 * Two data files, both committed to the repo:
 *   glyph-data.json  - font-specific SVG outlines + advance widths.
 *                      Re-generate when the font changes:
 *                        python tools/build_glyph_data.py [/path/to/Font.ttf]
 *   stroke-data.json - font-agnostic hand-authored centerline strokes,
 *                      produced by tools/stroke-recorder.html.
 *                      Falls back to outer-contour outline when absent.
 *
 * @example
 * import { createStrokeWriter } from "jayasree";
 * const writer = createStrokeWriter(document.getElementById("stage"));
 * await writer.load();
 * await writer.loadStrokes();   // optional - silent no-op if file absent
 * await writer.play("നന്ദി");
 *
 * @module jayasree
 */

const SVGNS = "http://www.w3.org/2000/svg";

/** Number of sample points used when resampling an outline subpath. */
const OUTLINE_SAMPLES = 200;

/** Pause between consecutive strokes of one glyph (milliseconds). */
const PEN_LIFT_MS = 120;

/**
 * A stroke is a dot (a visarga's, an anusvara, a nukta ...) rather than part of a letter when it is both
 * compact (its bounding box no larger than this fraction of the em) and short. Compactness is what matters:
 * a dot drawn as a tiny loop is long for its size, while the smallest real letter stroke is several times
 * wider than the widest dot. The length bound only guards against a thin, long line.
 */
const DOT_MAX_EXTENT_FRACTION = 0.036;
const DOT_MAX_LENGTH_FRACTION = 0.12;

/**
 * Whether a stroke of this bounding box and path length is a dot, for an em of `unitsPerEm`.
 * @param {{width: number, height: number}} box - The stroke's bounding box.
 * @param {number} length - The stroke's path length.
 * @param {number} unitsPerEm - The font's em, which the thresholds are fractions of.
 * @returns {boolean} True when the stroke is both compact (larger box side below `DOT_MAX_EXTENT_FRACTION`
 *   of the em) and short (length below `DOT_MAX_LENGTH_FRACTION` of it).
 */
function isDotSized(box, length, unitsPerEm) {
  return (
    Math.max(box.width, box.height) < unitsPerEm * DOT_MAX_EXTENT_FRACTION &&
    length < unitsPerEm * DOT_MAX_LENGTH_FRACTION
  );
}

/** Pause between repeats when `play`/`replay` is given `count > 1` (milliseconds). */
const REPLAY_PAUSE_MS = 500;

/**
 * Default inter-cluster tightening, as a fraction of unitsPerEm, trimmed from
 * each cluster's advance before accumulating pen position.
 *
 * The font's advance width bakes in a trailing sidebearing gap - measured at
 * a near-constant ~200/2048 em-units across this font's glyphs regardless of
 * glyph width, rather than a proportional amount - that reads as too loose
 * for this handwriting-trace UI. Trimming a fraction of it tightens
 * inter-character spacing without touching any cluster's own internal glyph
 * layout. Override per writer via `options.tighten` (see createStrokeWriter).
 */
const DEFAULT_TIGHTEN_FRACTION = 0.06;

/**
 * Default ink line thickness, as a fraction of unitsPerEm. Override per
 * writer via `options.strokeWidth` (see createStrokeWriter).
 */
const DEFAULT_STROKE_WIDTH_FRACTION = 0.022;

/**
 * Language-agnostic whitespace/punctuation, rendered as plain static text
 * instead of animated handwriting - these aren't part of any script's
 * letterforms (every language's text uses the same ".", "!", ";", " ", ...),
 * so they don't need, and don't make sense with, hand-stroke tracing the
 * way an actual Malayalam glyph does. Never touches glyph-data.json or
 * stroke-data.json: no font-shaping, no ghost outline, no recorded stroke -
 * just a fixed advance width (fraction of unitsPerEm) and the character
 * itself drawn as text, appearing immediately with the rest of the trace.
 *
 * Deliberately script-independent - adding a second language (see
 * docs/ROADMAP.md's "Multi-language support") never means touching this:
 * it's checked before any language-specific cluster/mark lookup in
 * resolveSegments, and stays exactly the same regardless of which
 * language's glyph-data/stroke-data is loaded.
 *
 * Exported (not just internal) so tooling - specifically
 * tools/stroke-recorder.js - can import this same set at runtime and refuse
 * to ever let one of these get recorded into stroke-data(.raw).json; see
 * also tools/validate_data.py's matching (necessarily duplicated - Python
 * can't import a JS module - but minimal and clearly cross-referenced)
 * check.
 *
 * @type {Record<string, number>}
 */
export const UNIVERSAL_CHARS = {
  " ": 0.28,
  ".": 0.15,
  ",": 0.15,
  "!": 0.18,
  "?": 0.24,
  ";": 0.15,
  ":": 0.13,
  "-": 0.18,
  "'": 0.12,
  '"': 0.16,
  "(": 0.15,
  ")": 0.15,
};

// The default data files sit beside this file in the repository but are not in the npm package. The base
// is a variable so that bundlers (Vite, webpack) don't try to resolve the files while building an app.
const HERE = import.meta.url;

/** Default URL for the glyph data (repository only; the npm data packages export their own). */
const GLYPH_DATA_URL = new URL("./glyph-data.json", HERE);

/** Default URL for the stroke data (repository only). */
const STROKE_DATA_URL = new URL("./stroke-data.json", HERE);

/**
 * Per-cluster start-point overrides.
 * Key: Unicode cluster string. Value: "leftmost" | "rightmost" | "topmost" |
 * "bottommost" | number (0–1, fraction of path length), or an array of those
 * for multi-stroke glyphs.
 *
 * @type {Record<string, string | number | Array<string | number>>}
 */
export const START_OVERRIDES = {};

/**
 * Per-cluster direction overrides.
 * Key: Unicode cluster string. Value: "forward" | "reverse", or an array.
 *
 * @type {Record<string, string | Array<string>>}
 */
export const DIRECTION_OVERRIDES = {};

/**
 * Hand-authored centerline strokes, keyed by Unicode cluster.
 * Populated at runtime by {@link loadStrokes}.
 * Keys: Unicode cluster strings ("ന", "ക്ഷ").
 * Values: `{ strokes: [{ d: "M ..." }] }`.
 *
 * @type {Record<string, { strokes: { d: string }[] }>}
 */
export const STROKE_LIBRARY = {};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Rewrite whatever legacy dual-encoding sequences `legacyEncodings` maps
 * (glyph-data.json's `legacyEncodings` key - e.g. Malayalam's legacy
 * 3-codepoint chillu spelling, base consonant + virama U+0D4D + ZWJ
 * U+200D, mapped to its atomic Unicode 5.1+ chillu codepoint) to their
 * atomic equivalent. `clusters`/`stroke-data.json` only ever key by the
 * atomic form, so text using a legacy sequence - very common in
 * real-world/pasted text, and what old fonts/keyboards produce - would
 * otherwise fall through to a less-correct rendering instead of the
 * authored glyph.
 *
 * A language with no such duality (most of them) simply has no
 * `legacyEncodings` key at all - this function then does nothing, and
 * nothing Malayalam-specific is ever loaded into memory for that
 * language's session. See docs/ARCHITECTURE.md's "Chillu letters".
 *
 * @param {string} text
 * @param {Record<string, string>} [legacyEncodings] - From glyphData.legacyEncodings.
 * @returns {string}
 */
function normalizeChillus(text, legacyEncodings = {}) {
  let result = text;
  for (const [legacy, atomic] of Object.entries(legacyEncodings)) {
    result = result.split(legacy).join(atomic);
  }
  return result;
}

/**
 * Derive the set of atomic codepoints `legacyEncodings` normalizes *to* -
 * used to detect the "chillu + trailing consonant" base (currently only
 * ൻറ; see build_glyph_data.py's `_standalone_inputs`) where a following
 * prefix mark (െ/േ/ൈ) must split the base instead of shifting it as one
 * block. See {@link composeMark}'s docstring for why. Empty for any
 * language with no `legacyEncodings` at all.
 *
 * @param {Record<string, string>} [legacyEncodings]
 * @returns {Set<string>}
 */
function legacyAtoms(legacyEncodings = {}) {
  return new Set(Object.values(legacyEncodings));
}

/**
 * Create an SVG element with the given attributes.
 *
 * @param {string} tag
 * @param {Record<string, string | number>} attrs
 * @returns {SVGElement}
 */
function svgEl(tag, attrs) {
  const el = document.createElementNS(SVGNS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}

/**
 * Cubic ease-in-out: slow start, fast middle, slow end.
 *
 * A real pen accelerates into a stroke and decelerates at its end, so this is
 * the default pen profile (see {@link penProgress}; a writer can opt into a
 * constant speed with `steadyPen`). Standard shape (equivalent to CSS
 * `ease-in-out`); not tunable per stroke.
 *
 * @param {number} t - Linear progress, 0-1.
 * @returns {number} Eased progress, 0-1.
 */
function easeInOut(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/**
 * How far along its path the pen is, given how much of the stroke's time has passed.
 *
 * @param {number} t - Linear progress, 0-1.
 * @param {boolean} steady - True for a constant pen speed (the pen covers equal distance in equal time),
 *   false for {@link easeInOut}'s slow-fast-slow.
 * @returns {number} Progress along the path, 0-1.
 */
function penProgress(t, steady) {
  return steady ? t : easeInOut(t);
}

/**
 * Whether the pen moves at a constant speed: the `steadyPen` option if given, else on for a script with a
 * headline (its glyph data has `shirorekha`) and off otherwise.
 *
 * @param {boolean | undefined} option - The writer's `steadyPen` option.
 * @param {{ shirorekha?: object } | null} glyphData
 * @returns {boolean}
 */
function isSteadyPen(option, glyphData) {
  return option ?? Boolean(glyphData?.shirorekha);
}

/**
 * Split a compound SVG `d` string into individual subpath strings.
 *
 * @param {string} d
 * @returns {string[]}
 */
function splitSubpaths(d) {
  return d.match(/M[^M]*/g) ?? [d];
}

/**
 * Resolve the start-point override for a cluster and stroke index.
 *
 * @param {string} cluster
 * @param {number} i
 * @returns {string | number}
 */
function resolveStart(cluster, i) {
  const e = START_OVERRIDES[cluster];
  if (e === undefined) return "leftmost";
  return Array.isArray(e) ? (e[i] ?? "leftmost") : e;
}

/**
 * Resolve the direction override for a cluster and stroke index.
 *
 * @param {string} cluster
 * @param {number} i
 * @returns {string}
 */
function resolveDirection(cluster, i) {
  const e = DIRECTION_OVERRIDES[cluster];
  if (e === undefined) return "forward";
  return Array.isArray(e) ? (e[i] ?? "forward") : e;
}

/**
 * Classify subpaths of a glyph outline as outer (true) or inner hole (false).
 *
 * A subpath whose arc length is at least 45% of the longest subpath is
 * considered an outer contour; shorter ones are treated as interior holes.
 *
 * @param {string[]} subDs - Individual subpath `d` strings.
 * @param {SVGPathElement} scratch - Reusable off-screen path element.
 * @returns {boolean[]}
 */
function classifySubpaths(subDs, scratch) {
  const lengths = subDs.map((d) => {
    scratch.setAttribute("d", d);
    return scratch.getTotalLength();
  });
  const max = Math.max(...lengths);
  return lengths.map((l) => l >= max * 0.45);
}

/**
 * Resample an SVG outline path and return a smooth animated trace path string.
 *
 * The trace starts at the point specified by `startOverride`, then follows the
 * path in `direction` order. The result can be fed directly to a
 * `stroke-dasharray` / `stroke-dashoffset` animation.
 *
 * @param {SVGPathElement} pathEl - Path element with the outline `d` set.
 * @param {string | number} startOverride - "leftmost" | "rightmost" | "topmost" | "bottommost" | fraction.
 * @param {string} direction - "forward" | "reverse".
 * @returns {string} SVG path `d` string, or `""` if the path has no length.
 */
function buildTracePath(pathEl, startOverride, direction) {
  const len = pathEl.getTotalLength();
  if (len <= 0) return "";

  let pts = Array.from({ length: OUTLINE_SAMPLES }, (_, i) =>
    pathEl.getPointAtLength((i / OUTLINE_SAMPLES) * len)
  );

  let si = 0;
  if (typeof startOverride === "number") {
    si = Math.round(startOverride * OUTLINE_SAMPLES) % OUTLINE_SAMPLES;
  } else {
    const axis = { leftmost: "x", rightmost: "x", topmost: "y", bottommost: "y" }[startOverride] ?? "x";
    const prefer =
      startOverride === "rightmost" || startOverride === "bottommost"
        ? (a, b) => a > b
        : (a, b) => a < b;
    let best = pts[0][axis];
    for (let i = 1; i < pts.length; i++) {
      if (prefer(pts[i][axis], best)) {
        best = pts[i][axis];
        si = i;
      }
    }
  }

  pts = [...pts.slice(si), ...pts.slice(0, si)];
  if (direction === "reverse") pts = [pts[0], ...pts.slice(1).reverse()];

  return "M " + pts.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" L ") + " Z";
}

// ---------------------------------------------------------------------------
// Segmentation
// ---------------------------------------------------------------------------

/**
 * Compose a base cluster entry with a trailing mark's prefix/suffix recipe.
 *
 * For most multi-glyph bases (fused conjuncts like ത്യ) a prefix mark
 * legitimately belongs to the whole base and shifting every glyph right as
 * one block, then prepending the mark at x=0, is correct - real shaping
 * agrees (see index.js's resolveSegments docstring, "പ്രത്യേക"/"ജ്യോതി").
 *
 * ൻറ is the one base this is wrong for: it's chillu + a trailing, unrelated
 * റ, not a fused ligature, and real HarfBuzz output confirms the mark
 * belongs only to the tail - it sits *between* the chillu and റ, not before
 * the chillu (verified: in "നിൻറെ", n1cil/e1/rh land at relative x
 * 0/2052/3447 - e1 exactly at the chillu's own advance, rh shifted from
 * there by the mark's own shift - not e1 at 0 with the chillu pushed right).
 * `baseKey` (the base's own character string) is what lets this be detected;
 * callers pass it through from the cluster string they're already tracking.
 *
 * @param {{ glyphs: {d: string, x: number, y: number}[], advance: number }} base
 * @param {{ shift: number, prefix: object[], suffix: object[], trailingWidth: number }} mark
 * @param {string} [baseKey] - The base's character sequence, e.g. "ൻറ".
 * @param {Set<string>} [legacyAtomsSet] - From {@link legacyAtoms}; empty for a
 *   language with no legacy-encoded atoms (i.e. no chillu-style quirk) at all.
 * @returns {{ glyphs: {d: string, x: number, y: number}[], advance: number }}
 */
function composeMark(base, mark, baseKey, legacyAtomsSet = new Set()) {
  if (
    baseKey &&
    mark.prefix.length > 0 &&
    mark.suffix.length === 0 &&
    base.glyphs.length > 1 &&
    legacyAtomsSet.has(baseKey[0])
  ) {
    const chilluAdvance = base.glyphs[1].x;
    const glyphs = [
      base.glyphs[0],
      ...mark.prefix.map((p) => ({ d: p.d, x: chilluAdvance + p.x, y: p.y })),
      ...base.glyphs.slice(1).map((g) => ({ d: g.d, x: g.x + mark.shift, y: g.y })),
    ];
    return { glyphs, advance: mark.shift + base.advance + mark.trailingWidth };
  }
  const glyphs = [
    ...mark.prefix.map((p) => ({ d: p.d, x: p.x, y: p.y })),
    ...base.glyphs.map((g) => ({ d: g.d, x: g.x + mark.shift, y: g.y })),
    ...mark.suffix.map((s) => ({ d: s.d, x: mark.shift + base.advance + s.x, y: s.y })),
  ];
  return { glyphs, advance: mark.shift + base.advance + mark.trailingWidth };
}

/**
 * Where a cluster has real ink at headline (shirorekha) height, as `[x0, x1]` ranges in the cluster's own
 * frame, plus its advance - or `null` if that can't be worked out.
 *
 * `inkRanges` (glyph-data's `shirorekha.inkRanges`) is computed at build time for every cluster the font
 * shaped. A cluster built at runtime (a conjunct plus a vowel sign, say श्च + ि) isn't one of those, so its
 * ranges are assembled the same way {@link composeMark} assembles its glyphs: the base's ranges shifted by the
 * mark's `shift`, plus the mark's own ranges (a prefix mark sits at the start, a suffix mark after the base).
 * A *known* cluster with no entry simply has no headline ink (the numerals, a lone vowel sign): that is an
 * answer ("draw nothing"), not a missing one.
 *
 * @param {string} cluster
 * @param {Record<string, { advance: number }>} clusters
 * @param {Record<string, { shift: number, prefix: object[], suffix: object[], trailingWidth: number }> | undefined} marks
 * @param {Record<string, [number, number][]>} inkRanges
 * @param {number} [depth]
 * @returns {{ ranges: [number, number][], advance: number } | null}
 */
function clusterInkRanges(cluster, clusters, marks, inkRanges, depth = 0) {
  const known = clusters[cluster];
  if (known) return { ranges: inkRanges[cluster] ?? [], advance: known.advance };
  if (depth > 8 || !marks) return null;
  for (const markLen of [2, 1]) {
    if (cluster.length <= markLen) continue;
    const markKey = cluster.slice(-markLen);
    const mark = marks[markKey];
    if (!mark) continue;
    const base = clusterInkRanges(cluster.slice(0, -markLen), clusters, marks, inkRanges, depth + 1);
    if (!base) continue;
    // A mark's own ranges are in its standalone frame, where its content glyph was shaped next to a dotted
    // circle (a prefix mark's content first, a suffix mark's content last). In the composed cluster that
    // glyph sits at the mark's own `prefix`/`suffix` position instead; the difference is the offset.
    // A mark with both parts (a split vowel) can't be told apart here, so it is left to the caller.
    const standalone = clusters[markKey]?.glyphs;
    if (!standalone?.length || (mark.prefix.length > 0 && mark.suffix.length > 0)) continue;
    const markOffset = mark.prefix.length > 0
      ? mark.prefix[0].x - standalone[0].x
      : mark.shift + base.advance + mark.suffix[0].x - standalone[standalone.length - 1].x;
    const ranges = [
      ...base.ranges.map(([a, b]) => [a + mark.shift, b + mark.shift]),
      ...(inkRanges[markKey] ?? []).map(([a, b]) => [a + markOffset, b + markOffset]),
    ].sort((r, s) => r[0] - s[0]);
    return { ranges, advance: mark.shift + base.advance + mark.trailingWidth };
  }
  return null;
}

/**
 * Return a copy of `marks` with every prefix mark's `shift` trimmed by
 * `tightenUnits`, clamped to 0.
 *
 * `shift` is a prefix mark's own measured advance (literally where HarfBuzz
 * placed the dotted-circle placeholder after it - see `_build_marks()`'s
 * docstring in build_glyph_data.py), so it bakes in the same kind of
 * trailing-sidebearing looseness `DEFAULT_TIGHTEN_FRACTION` already exists
 * to trim from every cluster's own `advance` - but until now, only
 * inter-cluster spacing (the `penX` accumulation in buildTrace) got that
 * trim; a prefix mark's *internal* gap before its base (e.g. ്ര's base
 * consonant, shifted 615 units right of the prefix curl) never did,
 * making some atom pairings read as far more loosely spaced than others
 * for no principled reason - see the ചന്ദ്രൻ example this was found from.
 *
 * Applying the exact same flat per-writer trim here as everywhere else
 * (rather than a separate constant/formula) is what keeps spacing
 * consistent without needing to hand-tune each mark: every gap in a trace,
 * inter-cluster or intra-cluster, narrows by the same fixed amount.
 *
 * @param {Record<string, { shift: number, prefix: object[], suffix: object[], trailingWidth: number }>} marks
 * @param {number} tightenUnits
 * @returns {Record<string, object>}
 */
function tightenMarks(marks, tightenUnits) {
  const out = {};
  for (const [key, mark] of Object.entries(marks)) {
    out[key] =
      mark.prefix.length > 0 ? { ...mark, shift: Math.max(0, mark.shift - tightenUnits) } : mark;
  }
  return out;
}

/**
 * Resolve `cluster`'s ghost glyph entry ({glyphs, advance}), composing it
 * from a shorter base + mark recursively when it isn't already a directly
 * registered `clusters` entry - mirrors {@link resolveSegments}'s top-level
 * ghost composition, but keyed for lookup by any (possibly-composed) cluster
 * string rather than built up while parsing text left-to-right.
 *
 * {@link tryComposeStroke} needs this: it requires each intermediate base's
 * *advance* to position a composed mark stroke, even when that intermediate
 * cluster (e.g. "ത്സ്യ" en route to "ത്സ്യം") was never itself pre-baked as
 * its own glyph-data entry - only its own base ("ത്സ") and the mark ("്യ")
 * were. Without this, tryComposeStroke bails on any 2+-level mark chain
 * whose intermediate step isn't separately registered, silently dropping to
 * the outline-trace fallback even when every stroke it needs is available.
 *
 * @param {string} cluster
 * @param {Record<string, object>} clusters
 * @param {Record<string, object>} marks
 * @param {Set<string>} [legacyAtomsSet] - See {@link composeMark}.
 * @returns {{ glyphs: object[], advance: number } | null}
 */
function resolveGhostEntry(cluster, clusters, marks, legacyAtomsSet = new Set()) {
  if (clusters[cluster]) return clusters[cluster];
  for (const markLen of [2, 1]) {
    if (cluster.length <= markLen) continue;
    const baseKey = cluster.slice(0, -markLen);
    const markKey = cluster.slice(-markLen);
    const mark = marks[markKey];
    if (!mark) continue;
    const base = resolveGhostEntry(baseKey, clusters, marks, legacyAtomsSet);
    if (!base) continue;
    return composeMark(base, mark, baseKey, legacyAtomsSet);
  }
  return null;
}

/**
 * The leftmost and rightmost x of the ink in a laid-out text, from its glyph outlines' absolute path
 * coordinates (control points included, so it never under-measures a curve).
 *
 * A mark drawn past its base's advance (a word-final Malayalam virama, say) has ink outside
 * `0..totalAdvance`, so the drawing frame cannot be sized from the advances alone.
 *
 * @param {{ components: { d: string, x: number }[] }[]} segGroups
 * @returns {{ minX: number, maxX: number }} `Infinity`/`-Infinity` if there is no ink.
 */
function inkExtentX(segGroups) {
  let minX = Infinity;
  let maxX = -Infinity;
  for (const grp of segGroups) {
    for (const c of grp.components) {
      for (const [, cmd, coordStr] of c.d.matchAll(/([MLCSQTH])\s*([-\d.e]+(?:\s+[-\d.e]+)*)/g)) {
        const coords = coordStr.trim().split(/\s+/).map(Number);
        const xs = cmd === "H" ? coords : coords.filter((_, i) => i % 2 === 0);
        for (const v of xs) {
          minX = Math.min(minX, c.x + v);
          maxX = Math.max(maxX, c.x + v);
        }
      }
    }
  }
  return { minX, maxX };
}

/**
 * Offset every absolute coordinate in an SVG path's `d` string by (dx, dy).
 * Mirrors tools/.../stroke_compose.py's `offset_svg_path` exactly - same
 * regex-based approach, needed here to compose *stroke* paths at runtime
 * the same way {@link composeMark} composes glyph outlines.
 *
 * @param {string} d
 * @param {number} dx
 * @param {number} dy
 * @returns {string}
 */
function offsetSvgPath(d, dx, dy) {
  if (dx === 0 && dy === 0) return d;
  return d.replace(/([MLCSQTHVmlcsqthv])\s*([-\d.e]+(?:\s+[-\d.e]+)*)/g, (_, cmd, coordStr) => {
    const coords = coordStr.trim().split(/\s+/).map(Number);
    const upper = cmd.toUpperCase();
    let shifted;
    if (upper === "H") shifted = coords.map((v) => v + dx);
    else if (upper === "V") shifted = coords.map((v) => v + dy);
    else shifted = coords.map((v, i) => (i % 2 === 0 ? v + dx : v + dy));
    return `${cmd} ${shifted.map((v) => v.toFixed(1)).join(" ")}`;
  });
}

// Compound vowel signs decomposed into the simpler marks they're built from
// (e.g. Malayalam's ൊ→[െ,ാ]) live in glyphData.splitVowelParts, not a
// hardcoded constant here - see build_glyph_data.py's `_runtime_quirks` and
// {@link tryComposeStroke}, which reads `glyphData.splitVowelParts[markKey]`
// directly. A language with no split marks (most of them) simply has no
// such key, and this file holds none of that data for that language's
// session. (For Malayalam specifically: ൊ/ോ/ൌ match their official Unicode
// canonical decomposition, NFD ൊ→െ+ാ, ോ→േ+ാ, ൌ→െ+ൗ; ൈ has no such
// decomposition and, in this font, shapes as a single prefix-only glyph
// rather than two, so it's deliberately absent from that map - it composes
// fine as its own atom already.)

/**
 * The x-position where a mark's own *content* glyph (as opposed to the
 * dotted-circle placeholder HarfBuzz inserts for a base-less combining
 * mark) naturally sits in that mark's standalone `clusters` entry.
 *
 * A suffix mark's standalone shaping is [circle, content] - HarfBuzz's own
 * cluster order - so content is the *last* glyph, typically offset well
 * past 0 (the circle's own advance width). A prefix mark's standalone
 * shaping reorders to [content, circle] (prefix marks visually precede
 * their base, circle or not), so content is already the *first* glyph, at
 * x=0 - no correction needed there, which is why this is only read for the
 * suffix case in {@link applyMarkStroke}.
 *
 * A hand-drawn stroke for that mark was traced over this same standalone
 * ghost, so it's anchored at this x, not 0 - unlike the marks-table's own
 * `suffix` glyph array, which `_build_marks()` (tools/build_glyph_data.py)
 * already re-anchors to 0. Returns 0 (no correction) for marks with no
 * standalone `clusters` entry at all (the 2-char subjoined forms
 * ്യ/്വ/്ല, never added there - see `_standalone_inputs()`).
 *
 * @param {string} markKey
 * @param {Record<string, object>} clusters
 * @returns {number}
 */
function markContentAnchorX(markKey, clusters) {
  const entry = clusters?.[markKey];
  if (!entry || entry.glyphs.length < 2) return 0;
  return entry.glyphs[entry.glyphs.length - 1].x;
}

/**
 * Compose a base cluster's *strokes* (not glyph outlines) with a trailing
 * mark's own recorded stroke, using the same shift/prefix/suffix recipe as
 * {@link composeMark}. This is what lets `stroke-data.json` stay small (just
 * the hand-authored + per-glyph-composed base) instead of pre-baking every
 * mark combination - the same principle already applied to `glyph-data.json`
 * via runtime composition, extended to strokes.
 *
 * Returns `null` for compound marks (both prefix and suffix parts) - only
 * one recorded stroke exists for those, and it can't be cleanly offset
 * without also warping the gap in the middle to match the base's width.
 * {@link tryComposeStroke} handles that case instead, by applying the
 * mark's `glyphData.splitVowelParts` recipe one at a time through this function.
 *
 * @param {{d: string}[]} baseStrokes
 * @param {{ shift: number, prefix: object[], suffix: object[], trailingWidth: number }} mark
 * @param {{d: string}[]} markStrokes
 * @param {number} baseAdvance
 * @param {number} [markAnchorX] - See {@link markContentAnchorX}; only used for suffix marks.
 * @param {{ strokeCount: number, advance: number } | null} [chilluSplit] - See
 *   {@link composeMark}'s chillu-base case; mirrors it at the stroke level.
 *   `strokeCount` is how many of `baseStrokes`' *leading* strokes are the
 *   chillu's own (left untouched); `advance` is the chillu's own advance,
 *   i.e. where the mark's stroke gets placed instead of x=0.
 * @returns {{ strokes: {d: string}[], advance: number } | null}
 */
function applyMarkStroke(baseStrokes, mark, markStrokes, baseAdvance, markAnchorX = 0, chilluSplit = null) {
  if (mark.prefix.length > 0 && mark.suffix.length > 0) return null;
  const shift = mark.shift;
  if (chilluSplit && mark.prefix.length > 0) {
    const { strokeCount, advance: chilluAdvance } = chilluSplit;
    const strokes = [
      ...baseStrokes.slice(0, strokeCount).map((s) => ({ d: s.d })),
      ...markStrokes.map((s) => ({ d: offsetSvgPath(s.d, chilluAdvance, 0) })),
      ...baseStrokes.slice(strokeCount).map((s) => ({ d: offsetSvgPath(s.d, shift, 0) })),
    ];
    return { strokes, advance: shift + baseAdvance + mark.trailingWidth };
  }
  const composed = baseStrokes.map((s) => ({ d: offsetSvgPath(s.d, shift, 0) }));
  const strokes =
    mark.prefix.length > 0
      ? mark.writeAfterBase
        ? [...composed, ...markStrokes.map((s) => ({ d: s.d }))]
        : [...markStrokes.map((s) => ({ d: s.d })), ...composed]
      : [
          ...composed,
          ...markStrokes.map((s) => ({ d: offsetSvgPath(s.d, shift + baseAdvance - markAnchorX, 0) })),
        ];
  return { strokes, advance: shift + baseAdvance + mark.trailingWidth };
}

/**
 * Apply a sequence of single-sided marks (each looked up and offset via
 * {@link applyMarkStroke}) to a base, one after another - used to compose a
 * compound vowel sign from its `glyphData.splitVowelParts` recipe instead of
 * needing its own recorded stroke. Requires every part to already have a recorded
 * stroke in {@link STROKE_LIBRARY} (e.g. "െ" and "ാ" for ൊ); returns `null`
 * if any part is missing or its recipe is itself unexpectedly compound.
 *
 * @param {{d: string}[]} strokes
 * @param {number} advance
 * @param {string[]} markChars
 * @param {Record<string, object>} marks
 * @param {Record<string, object>} clusters
 * @returns {{ strokes: {d: string}[], advance: number } | null}
 */
function applySequentialMarkStrokes(strokes, advance, markChars, marks, clusters) {
  let result = { strokes, advance };
  for (const mc of markChars) {
    const mark = marks?.[mc];
    const markEntry = STROKE_LIBRARY[mc];
    if (!mark || !markEntry?.strokes?.length) return null;
    result = applyMarkStroke(result.strokes, mark, markEntry.strokes, result.advance, markContentAnchorX(mc, clusters));
    if (!result) return null;
  }
  return result;
}

/**
 * Compose `markKey` directly onto `base` via its own recorded stroke and
 * marks-table recipe (the common case: a single-sided mark like ാ/ി/ീ/്).
 *
 * @param {{d: string}[]} baseStrokes
 * @param {number} baseAdvance
 * @param {string} markKey
 * @param {Record<string, object>} marks
 * @param {Record<string, object>} clusters
 * @param {{ strokeCount: number, advance: number } | null} [chilluSplit] - See {@link applyMarkStroke}.
 * @returns {{ strokes: {d: string}[], advance: number } | null}
 */
function tryDirectMarkStroke(baseStrokes, baseAdvance, markKey, marks, clusters, chilluSplit = null) {
  const mark = marks?.[markKey];
  const markEntry = STROKE_LIBRARY[markKey];
  if (!mark || !markEntry?.strokes?.length) return null;
  return applyMarkStroke(
    baseStrokes,
    mark,
    markEntry.strokes,
    baseAdvance,
    markContentAnchorX(markKey, clusters),
    chilluSplit
  );
}

/**
 * The dot-like strokes (per `isDot`) of every glyph unit, left where they are.
 *
 * A dot is written with its own letter, so it keeps its place in the drawing order; the caller only needs to
 * know which strokes they are, to keep each one hidden until its turn (a tiny stroke would otherwise show as
 * a dot on the page before it is drawn). A shirorekha unit is skipped.
 *
 * @param {{ subUnits: object[], isShirorekha?: boolean }[]} glyphUnits
 * @param {(sub: object) => boolean} isDot - Whether a stroke is a dot.
 * @returns {object[]} The dot sub-units, in drawing order.
 */
function findDotUnits(glyphUnits, isDot) {
  return glyphUnits.flatMap((unit) => (unit.isShirorekha ? [] : unit.subUnits.filter(isDot)));
}

/**
 * Move a suffix mark's strokes by a cluster's own `markNudge`, if its glyph-data entry has one.
 *
 * A cluster the font shaped for real (rather than one built from the generic base + mark recipe) can seat its
 * mark glyph somewhere other than the recipe's position - a conjunct + ू, say. The build records how far
 * (`markNudge: {dx, dy}`) so the mark's recorded stroke can follow its ghost. No entry carries one unless the
 * build wrote it, so a language that doesn't use this is untouched.
 *
 * @param {{d: string}[]} strokes - Base strokes followed by the mark's (a suffix mark's go last).
 * @param {{ dx: number, dy: number } | undefined} nudge
 * @param {string} markKey
 * @param {Record<string, object>} marks
 * @returns {{d: string}[]}
 */
function nudgeMarkStrokes(strokes, nudge, markKey, marks) {
  const mark = marks?.[markKey];
  const markCount = STROKE_LIBRARY[markKey]?.strokes?.length ?? 0;
  if (!nudge || !mark || mark.prefix.length > 0 || mark.suffix.length === 0 || !markCount) return strokes;
  const first = strokes.length - markCount;
  return strokes.map((s, i) => (i >= first ? { d: offsetSvgPath(s.d, nudge.dx, nudge.dy) } : s));
}

/**
 * Try composing a stroke for `cluster` from a shorter base plus a trailing
 * mark - mirrors {@link resolveSegments}'s glyph-level composition, one
 * level up. The base isn't required to already be in {@link STROKE_LIBRARY}
 * - if it's itself a multi-character cluster with no stroke yet (e.g.
 * "ദ്യ" while composing "ദ്യു"), it's composed recursively first, so a
 * chain of marks (conjunct + subjoined form + vowel sign) resolves down to
 * its recorded atoms instead of bailing at the first not-yet-cached link.
 * Recursion always strips at least one character per call, so it bottoms
 * out within `cluster.length` levels.
 *
 * A compound 1-char mark (both prefix and suffix, e.g. ൊ/ോ/ൌ) is composed
 * via `glyphData.splitVowelParts` instead of its own stroke - see {@link
 * applySequentialMarkStrokes}. Composed results are cached into {@link
 * STROKE_LIBRARY} under `cluster` so repeated traces of the same word (or
 * repeated use of the same intermediate base) don't recompose it.
 *
 * @param {string} cluster
 * @param {{ clusters: Record<string, object>, marks: Record<string, object>, legacyEncodings?: Record<string, string>, splitVowelParts?: Record<string, string[]> }} glyphData
 * @returns {{ strokes: {d: string}[] } | null}
 */
function tryComposeStroke(cluster, glyphData) {
  const { clusters, marks, legacyEncodings, splitVowelParts } = glyphData;
  const legacyAtomsSet = legacyAtoms(legacyEncodings);
  for (const markLen of [2, 1]) {
    if (cluster.length <= markLen) continue;
    const baseKey = cluster.slice(0, -markLen);
    const markKey = cluster.slice(-markLen);
    const base = STROKE_LIBRARY[baseKey] ?? tryComposeStroke(baseKey, glyphData);
    const baseGlyphEntry = resolveGhostEntry(baseKey, clusters, marks, legacyAtomsSet);
    if (!base?.strokes?.length || !baseGlyphEntry) continue;

    // See composeMark's chillu-base case: ൻറ (chillu + trailing റ) needs a
    // following prefix mark split between the two, not shifted along with
    // the whole base - strokeCount is the chillu's own recorded stroke
    // count (always present, so this always resolves when baseGlyphEntry
    // does), which marks where its strokes end and റ's begin in the flat
    // `base.strokes` array (built by concatenating each character's own
    // strokes in order - see tryComposeFromCharacters/compose_per_glyph).
    let chilluSplit = null;
    if (baseKey.length > 1 && legacyAtomsSet.has(baseKey[0]) && baseGlyphEntry.glyphs.length > 1) {
      const chilluEntry = STROKE_LIBRARY[baseKey[0]] ?? tryComposeStroke(baseKey[0], glyphData);
      if (chilluEntry?.strokes?.length) {
        chilluSplit = { strokeCount: chilluEntry.strokes.length, advance: baseGlyphEntry.glyphs[1].x };
      }
    }

    const splitParts = markLen === 1 ? (splitVowelParts ?? {})[markKey] : undefined;
    const result = splitParts
      ? applySequentialMarkStrokes(base.strokes, baseGlyphEntry.advance, splitParts, marks, clusters)
      : tryDirectMarkStroke(base.strokes, baseGlyphEntry.advance, markKey, marks, clusters, chilluSplit);

    if (result) {
      const entry = { strokes: nudgeMarkStrokes(result.strokes, clusters[cluster]?.markNudge, markKey, marks) };
      STROKE_LIBRARY[cluster] = entry;
      return entry;
    }
  }
  return null;
}

/**
 * How far to shift character `ch`'s own recorded stroke so it lands at
 * `targetGx` within a larger cluster - mirrors
 * tools/.../stroke_compose.py's `_char_dx` exactly (same anchor
 * correction for a multi-glyph standalone entry, e.g. a mark's
 * circle+content ghost - see {@link markContentAnchorX}).
 *
 * @param {string} ch
 * @param {number} targetGx
 * @param {Record<string, object>} clusters
 * @returns {number}
 */
function charDx(ch, targetGx, clusters) {
  const entry = clusters[ch];
  if (!entry) return targetGx;
  if (entry.glyphs.length > 1) {
    return targetGx - entry.glyphs[entry.glyphs.length - 1].x;
  }
  return targetGx - (entry.glyphs[0]?.x ?? 0);
}

/**
 * Last-resort composition: cluster not resolvable as base+mark (see {@link
 * tryComposeStroke}), so fall back to treating every character as its own
 * independent atom and placing each one's own recorded stroke at its glyph
 * slot - mirrors tools/.../stroke_compose.py's `compose_per_glyph` (the
 * offline bake's equivalent fallback), restricted the same way: only when
 * the character count matches the glyph count, since a mismatch means some
 * character actually contributes more than one glyph (a mark attachment,
 * not independent characters side by side - see that function's docstring
 * for the concretely-verified failure mode of ignoring this).
 *
 * Also bails when any character is a *prefix*-type mark (e.g. െ/േ/ൈ) even
 * though the count matches: HarfBuzz visually reorders a prefix mark's
 * glyph *before* its base's, so glyph index no longer matches character
 * index - see `compose_per_glyph`'s docstring for the concretely-verified
 * "ടെ" failure this avoids (both characters' strokes landing on top of
 * each other at the mark's position).
 *
 * However imperfect the result (no font ligatures, just each atom's own
 * shape offset into place), it's still each atom in the position the font
 * says it belongs - closer to the real word than the plain outline-trace
 * fallback for any cluster where every character actually has its own
 * recorded stroke.
 *
 * @param {string} cluster
 * @param {{ clusters: Record<string, object>, marks: Record<string, object> }} glyphData
 * @returns {{ strokes: {d: string}[] } | null}
 */
function tryComposeFromCharacters(cluster, glyphData) {
  const { clusters, marks } = glyphData;
  const clusterEntry = clusters[cluster];
  const chars = [...cluster];
  if (chars.length < 2 || !clusterEntry || clusterEntry.glyphs.length !== chars.length) return null;
  if (chars.some((ch) => marks?.[ch]?.prefix?.length > 0)) return null;

  const strokes = [];
  for (const [i, ch] of chars.entries()) {
    const sub = STROKE_LIBRARY[ch] ?? tryComposeStroke(ch, glyphData);
    if (!sub?.strokes?.length) return null;
    const g = clusterEntry.glyphs[i];
    const dx = charDx(ch, g.x, clusters);
    for (const s of sub.strokes) strokes.push({ d: offsetSvgPath(s.d, dx, g.y) });
  }

  const entry = { strokes };
  STROKE_LIBRARY[cluster] = entry;
  return entry;
}

/**
 * Compose a stroke for a "contextual form" cluster - a 3-character,
 * 2-glyph cluster where one character (a virama) contributes no glyph of
 * its own and the *other* two characters' real, already-shaped glyph
 * positions (`glyphData.clusters[cluster].glyphs`) each resolve to a
 * `STROKE_LIBRARY` key that isn't the literal character at that position.
 * Devanagari half-forms and reph are the two known cases (see
 * `docs/languages/hi/README.md`'s "headline finding" and
 * `docs/languages/hi/README.md`) - neither fits
 * {@link tryComposeStroke}'s mark-recipe model (the base itself changes
 * shape, or the mark detaches from its own position) nor
 * {@link tryComposeFromCharacters}'s `chars.length === glyphs.length` gate.
 *
 * Driven entirely by `glyphData.contextualForms` (absent/empty for any
 * language without this quirk, Malayalam included - a guaranteed no-op via
 * the first check below): each entry's key is a 2-character "trigger"
 * (e.g. "क्", "र्") and its `role` says which glyph slot the trigger's own
 * recorded atom (looked up in `STROKE_LIBRARY` under the literal trigger
 * string - never a `clusters`/`marks` key, so this can never be picked up
 * by {@link resolveSegments}'s segmentation, only by this function once
 * segmentation already resolved the full 3-character cluster via its own,
 * separately-existing `clusters` entry) fills:
 *
 * - `"halfForm"`: trigger's atom is glyph 0 (the substituted base shape),
 *   the third character's own ordinary stroke is glyph 1.
 * - `"reph"`: the third character's own ordinary stroke is glyph 0, the
 *   trigger's atom (the reph hook) is glyph 1 - reph types first but
 *   renders last, so the glyph order is swapped relative to half-forms.
 *
 * @param {string} cluster
 * @param {{ clusters: Record<string, object>, contextualForms?: Record<string, object> }} glyphData
 * @returns {{ strokes: {d: string}[] } | null}
 */
function tryComposeContextualForm(cluster, glyphData) {
  const { clusters, contextualForms } = glyphData;
  if (!contextualForms) return null;
  const chars = [...cluster];
  if (chars.length !== 3) return null;
  const clusterEntry = clusters[cluster];
  if (!clusterEntry || clusterEntry.glyphs.length !== 2) return null;

  const trigger = chars[0] + chars[1];
  const form = contextualForms[trigger];
  if (!form) return null;

  const atomStroke = STROKE_LIBRARY[trigger];
  const otherChar = chars[2];
  const otherStroke = STROKE_LIBRARY[otherChar] ?? tryComposeStroke(otherChar, glyphData);
  if (!atomStroke?.strokes?.length || !otherStroke?.strokes?.length) return null;

  const [g0, g1] = clusterEntry.glyphs;
  const atomGlyph = form.role === "reph" ? g1 : g0;
  const otherGlyph = form.role === "reph" ? g0 : g1;
  // The atom's own recorded stroke is already anchored at x=0 by
  // construction (tools/build_glyph_data.py's `_extract_ghost`) - no
  // charDx correction needed, unlike otherChar's arbitrary standalone atom.
  const atomStrokes = atomStroke.strokes.map((s) => ({
    d: offsetSvgPath(s.d, atomGlyph.x, atomGlyph.y),
  }));
  const otherDx = charDx(otherChar, otherGlyph.x, clusters);
  const otherStrokes = otherStroke.strokes.map((s) => ({
    d: offsetSvgPath(s.d, otherDx, otherGlyph.y),
  }));

  const strokes = form.role === "reph" ? [...otherStrokes, ...atomStrokes] : [...atomStrokes, ...otherStrokes];
  const entry = { strokes };
  STROKE_LIBRARY[cluster] = entry;
  return entry;
}

/**
 * Resolve `text` into an ordered list of `{ cluster, entry }` pairs.
 *
 * Tries a direct longest-match lookup first, but only at 4/3/2 chars
 * (conjunct+matra → conjunct → consonant+matra) - 1-char is deliberately
 * excluded here even though virama and every matra now have their own
 * `clusters` entry (added so the recorder has a real ghost to record them
 * against, see tools/build_glyph_data.py's `_standalone_inputs()`). A
 * length-1 slice that's *also* a registered mark must get first crack at
 * attaching onto the previously matched segment below - matching it
 * directly here instead would render its isolated dotted-circle-placeholder
 * shape standalone, wrongly splitting it off the consonant it belongs to
 * (e.g. "ദ്യു" as "ദ്യ" + orphaned "ു" instead of one composed cluster).
 *
 * A character with no 4/3/2-length direct match is composed onto the
 * *previously matched* segment (base and mark are adjacent by construction,
 * so "the segment just pushed" is exactly the base this mark attaches to)
 * - see {@link composeMark}. Mark lookup tries a 2-char tail first
 * (subjoined conjunct forms - virama plus a reduced ya/va/la, e.g. "്യ")
 * before falling back to 1-char (virama or a dependent vowel sign alone).
 * Some marks (ു/ൂ/ൃ, and subjoined la) fuse into a glyph unique to the
 * specific preceding consonant in real shaping - composing them generically
 * can't reproduce that exact fused glyph, so they render as the base's own
 * glyph plus the mark's separate standalone shape instead: less tightly
 * kerned than a true font ligature, but still correct and legible (see
 * glyphData.marks / tools/build_glyph_data.py's _build_marks() docstring
 * for the full derivation).
 *
 * A prefix mark (െ/േ/ൈ) composes onto a multi-glyph base the same way as
 * any other base: {@link composeMark} shifts the *entire* base - however
 * many glyphs it has - right as one block by the mark's `shift`, then
 * prepends the mark's own prefix glyphs at x=0. An earlier version of this
 * function skipped composition here (base.glyphs.length > 1) on the theory
 * that this reordering wasn't safe for a non-ligating multi-glyph conjunct
 * (see _build_marks()'s docstring) - but that guard's fallback (rendering
 * the mark as its own isolated dotted-circle-placeholder shape, floating
 * disconnected from the base it belongs to) was strictly worse than the
 * shift it was trying to avoid: real words like "പ്രത്യേക" (േ prefixing
 * "ത്യ", a 2-glyph subjoined conjunct) and "ജ്യോതി" render correctly
 * composed, with no observed reordering, so the guard was removed.
 *
 * Only once mark composition doesn't apply (no previous segment - start of
 * text) does a length-1 direct match get tried, rendering the character's
 * own isolated shape (correct for e.g. a stray mark with nothing to attach
 * to). Failing that, the character is skipped with a console warning.
 *
 * @param {string} text
 * @param {Record<string, unknown>} clusters - The `clusters` map from glyph-data.json.
 * @param {Record<string, unknown>} marks - The `marks` map from glyph-data.json.
 * @param {Record<string, string>} [legacyEncodings] - glyph-data.json's `legacyEncodings`, if any.
 * @returns {{ cluster: string, entry: { glyphs: object[], advance: number } }[]}
 */
function resolveSegments(text, clusters, marks, legacyEncodings = {}) {
  const normalized = normalizeChillus(text, legacyEncodings);
  const legacyAtomsSet = legacyAtoms(legacyEncodings);
  const segs = [];
  let i = 0;
  while (i < normalized.length) {
    if (Object.hasOwn(UNIVERSAL_CHARS, normalized[i])) {
      segs.push({
        cluster: normalized[i],
        entry: { glyphs: [], advanceFraction: UNIVERSAL_CHARS[normalized[i]], universal: true },
      });
      i++;
      continue;
    }

    let matched = false;
    for (const len of [4, 3, 2]) {
      if (i + len > normalized.length) continue;
      const slice = normalized.slice(i, i + len);
      if (!clusters[slice]) continue;
      // A registered mark (e.g. ്ര's own standalone glyph-data entry, kept
      // only so the stroke recorder has a real ghost to record it against
      // - see build_glyph_data.py's _standalone_inputs()) must get first
      // crack at attaching onto the previous segment, exactly like the
      // 1-char virama/matra case below: matching it directly here would
      // render its isolated content+dotted-circle shape standalone in real
      // text instead of composing onto the base it belongs to.
      if (marks[slice] && segs.length > 0) continue;
      segs.push({ cluster: slice, entry: clusters[slice] });
      i += len;
      matched = true;
      break;
    }
    if (matched) continue;

    let composed = false;
    for (const markLen of [2, 1]) {
      if (i + markLen > normalized.length) continue;
      const markCh = normalized.slice(i, i + markLen);
      const mark = marks[markCh];
      const prev = segs[segs.length - 1];
      if (!mark || !prev) continue;
      segs[segs.length - 1] = {
        cluster: prev.cluster + markCh,
        entry: composeMark(prev.entry, mark, prev.cluster, legacyAtomsSet),
      };
      i += markLen;
      composed = true;
      break;
    }
    if (composed) continue;

    const single = normalized[i];
    if (clusters[single]) {
      segs.push({ cluster: single, entry: clusters[single] });
      i++;
      continue;
    }

    console.warn(`jayasree: no glyph data for ${JSON.stringify(single)} in ${JSON.stringify(text)} - skipping`);
    i++;
  }
  return segs;
}

/**
 * Decide how a cluster is drawn: with its authored strokes, as an outline trace, or not at all.
 *
 * @param {{ strokes?: object[] }|null|undefined} authored - The strokes found for the cluster, if any.
 * @param {boolean} outlineOnly - Trace outlines for every cluster, ignoring authored strokes.
 * @param {boolean} outlineFallback - Whether a cluster with no strokes may be traced as an outline.
 * @returns {"strokes"|"outline"|"blank"}
 */
function drawMode(authored, outlineOnly, outlineFallback) {
  if (authored?.strokes?.length) return "strokes";
  return outlineOnly || outlineFallback ? "outline" : "blank";
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * The width a cluster takes: its glyph's advance, or the stroke entry's own `advance` if that asks for
 * more (strokes written with gaps between their parts need the room), less the spacing trim.
 *
 * @param {number} glyphAdvance
 * @param {{ advance?: number } | undefined} strokeEntry
 * @param {number} tightenUnits
 * @returns {number}
 */
function clusterAdvance(glyphAdvance, strokeEntry, tightenUnits) {
  return Math.max(0, Math.max(glyphAdvance, strokeEntry?.advance ?? 0) - tightenUnits);
}

/**
 * Create a stroke-writer bound to `container`.
 *
 * @param {HTMLElement} container - The DOM element that will hold the SVG stage.
 * @param {{ speed?: number, glyphData?: object, tighten?: number, strokeWidth?: number, steadyPen?: boolean }} [options]
 * @param {number} [options.speed=6000] - Nominal pen speed in font-units per second.
 * @param {boolean} [options.steadyPen] - Keep the pen speed constant along every stroke, with no slow start
 *   or end. Defaults to true for a script with a headline (Devanagari) and false otherwise. Very short
 *   strokes (dots) keep a minimum duration so they stay visible, so they move slower than the rest.
 * @param {object} [options.glyphData=null] - Pre-loaded glyph data object (skips `load()`).
 * @param {number} [options.tighten=0.06] - Inter-cluster tightening, as a fraction of
 *   unitsPerEm trimmed from each cluster's advance. 0 reproduces the font's raw spacing;
 *   higher values pull characters closer together. See {@link DEFAULT_TIGHTEN_FRACTION}.
 * @param {number} [options.strokeWidth=0.022] - Ink line thickness, as a fraction of
 *   unitsPerEm. See {@link DEFAULT_STROKE_WIDTH_FRACTION}.
 * @param {boolean} [options.outlineOnly=false] - Ignore {@link STROKE_LIBRARY} entirely and
 *   always animate the outer-contour outline fallback, even for clusters with authored
 *   strokes. Useful for a consistent tracing style independent of authoring coverage
 *   (e.g. a wordmark mixing authored and not-yet-authored clusters).
 * @param {boolean} [options.outlineFallback=true] - Trace a cluster's outline when it has no strokes.
 *   With `false` no pen stroke is drawn for such a cluster (it is still listed by
 *   `getFallbackClusters`; the faint ghost letter remains), so only authored strokes ever appear.
 * @returns {{ load: Function, loadStrokes: Function, play: Function, replay: Function, cancel: Function, destroy: Function, getFallbackClusters: Function }}
 */
export function createStrokeWriter(container, options = {}) {
  const SPEED = options.speed ?? 6000;
  const STEADY_PEN = options.steadyPen;
  const TIGHTEN = options.tighten ?? DEFAULT_TIGHTEN_FRACTION;
  const STROKE_WIDTH_FRACTION = options.strokeWidth ?? DEFAULT_STROKE_WIDTH_FRACTION;
  const OUTLINE_ONLY = options.outlineOnly ?? false;
  const OUTLINE_FALLBACK = options.outlineFallback ?? true;
  const state = { playToken: 0, lastFallbackClusters: [] };
  let glyphData = options.glyphData ?? null;
  let lastText = null;

  // ── Data loading ──────────────────────────────────────────────────────

  /**
   * Fetch and cache glyph-data.json (idempotent).
   *
   * @param {string | URL} [url] - A language's glyph data, e.g. `glyphData` from
   *   `@jayasree-stroke/ml`. Defaults to the glyph-data.json beside this file, which
   *   exists in the repository but not in the npm package.
   * @returns {Promise<void>}
   */
  async function load(url = GLYPH_DATA_URL) {
    if (glyphData) return;
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(
        `Failed to load glyph data from ${url}: ${resp.status}. ` +
          "Install a data package (e.g. @jayasree-stroke/ml) and pass its glyphData URL to load().",
      );
    }
    glyphData = await resp.json();
  }

  /**
   * Fetch stroke-data.json and merge into {@link STROKE_LIBRARY} (idempotent).
   *
   * A missing file (404 or network error) is silently ignored - the library
   * simply falls back to outline-based animation for unrecognised clusters.
   * Existing keys are never overwritten so multiple calls are safe.
   *
   * @param {string | URL} [url] - A language's strokes, e.g. `strokeData` from
   *   `@jayasree-stroke/ml`. Defaults to the stroke-data.json beside this file.
   * @returns {Promise<void>}
   */
  async function loadStrokes(url = STROKE_DATA_URL) {
    let resp;
    try {
      resp = await fetch(url);
    } catch {
      return;
    }
    if (!resp.ok) return;
    const data = await resp.json();
    for (const [cluster, entry] of Object.entries(data)) {
      if (!STROKE_LIBRARY[cluster]) STROKE_LIBRARY[cluster] = entry;
    }
  }

  // ── Trace building ────────────────────────────────────────────────────

  /**
   * Segment `text` and build the per-cluster group list.
   *
   * Each group corresponds to one Unicode cluster. Components are the
   * individual HarfBuzz glyphs that make up the cluster and are used for
   * ghost rendering and outline fallback - authored strokes fire once per
   * group, not once per component.
   *
   * @param {string} text
   * @returns {{ unitsPerEm: number, ascent: number, descent: number, totalAdvance: number, segGroups: object[] } | null}
   */
  function buildTrace(text) {
    if (!glyphData) throw new Error("Call writer.load() before writer.play()");
    const { meta, clusters, marks } = glyphData;
    const tightenUnits = TIGHTEN * meta.unitsPerEm;
    // Prefix-mark shifts get the same trim as inter-cluster advances below -
    // see tightenMarks's docstring. Threaded through as a modified glyphData
    // (rather than a new parameter on every composition function) so
    // buildStage's tryComposeStroke/tryComposeFromCharacters calls - which
    // need the *same* tightened shifts to keep the animated ink aligned
    // with this ghost - can reuse it via `trace.glyphData` below.
    const tightenedGlyphData = { ...glyphData, marks: tightenMarks(marks ?? {}, tightenUnits) };
    const segs = resolveSegments(text, clusters, tightenedGlyphData.marks, tightenedGlyphData.legacyEncodings);
    if (!segs.length) return null;

    let penX = 0;
    const segGroups = [];
    for (const { cluster, entry } of segs) {
      // Universal chars use their own fixed advance as-is - `tighten` only
      // compensates for a font's own sidebearing looseness, which doesn't
      // apply to a hand-picked width that was never font-shaped. A stroke
      // entry may ask for more room than the glyph has (`advance`), so strokes
      // written with gaps between their parts never touch the next letter.
      const advance = entry.universal
        ? entry.advanceFraction * meta.unitsPerEm
        : clusterAdvance(entry.advance, STROKE_LIBRARY[cluster], tightenUnits);
      segGroups.push({
        cluster,
        components: entry.glyphs.map((g) => ({ d: g.d, x: penX + g.x, y: g.y })),
        groupX: penX,
        advance,
        universal: !!entry.universal,
      });
      penX += advance;
    }

    return {
      unitsPerEm: meta.unitsPerEm,
      ascent: meta.ascent,
      descent: meta.descent,
      totalAdvance: penX,
      segGroups,
      glyphData: tightenedGlyphData,
    };
  }

  /** Spans within this distance (font units) of each other are stitched
   * into one continuous shirorekha run instead of drawn as separate
   * strokes with a visible micro-gap - adjacent characters' own ink
   * ranges rarely touch at an exact shared x (kerning/rounding), so
   * without this a perfectly ordinary letter-to-letter boundary would
   * incorrectly read as a gap.
   */
  const SHIROREKHA_MERGE_TOLERANCE = 12;

  /**
   * Compute the x-ranges a synthetic word-level shirorekha line should
   * paint - never a Hindi-specific computation in this function's own
   * logic, just whatever `glyphData.shirorekha.inkRanges` (if any) says.
   *
   * Reuses the font's own real outline instead of approximating: rather
   * than guessing which letters have a headline gap,
   * `tools/build_glyph_data.py`'s `_hi_cluster_ink_ranges()` mechanically
   * rasterizes every *exact composed cluster*'s own glyphs (not just
   * standalone base characters, so a matra-attached cluster like भा is
   * correct automatically - no base-character lookup needed here) and
   * records exactly where it has real ink at headline height, already
   * positioned in that cluster's own coordinate frame. This function just
   * looks each group's cluster up directly and stitches adjacent ranges
   * together across the word. A cluster the build shaped but found no headline
   * ink in (the numerals, a lone vowel sign) contributes nothing; a cluster
   * built at runtime (a conjunct plus a vowel sign) gets its ranges assembled
   * from its parts by {@link clusterInkRanges}. Only a group whose ranges can't
   * be worked out at all falls back to its own full rendered width.
   *
   * @param {{ totalAdvance: number, segGroups: object[] }} trace
   * @param {{ inkRanges?: Record<string, [number, number][]> }} shirorekha
   * @returns {[number, number][]} Sorted, merged `[x0, x1]` spans to paint.
   */
  function shirorekhaSpans(trace, shirorekha) {
    const real = trace.segGroups.filter((g) => !g.universal);
    if (!real.length) return [];

    const { clusters, marks } = trace.glyphData;
    const raw = [];
    for (const g of real) {
      const found = clusterInkRanges(g.cluster, clusters, marks, shirorekha.inkRanges ?? {});
      if (found) {
        for (const [x0, x1] of found.ranges) raw.push([g.groupX + x0, g.groupX + x1]);
      } else {
        raw.push([g.groupX, g.groupX + g.advance]);
      }
    }
    raw.sort((a, b) => a[0] - b[0]);

    const spans = [];
    for (const [x0, x1] of raw) {
      const last = spans[spans.length - 1];
      if (last && x0 <= last[1] + SHIROREKHA_MERGE_TOLERANCE) {
        last[1] = Math.max(last[1], x1);
      } else {
        spans.push([x0, x1]);
      }
    }
    return spans;
  }

  /**
   * Build the synthetic word-level shirorekha glyph unit, if `glyphData`
   * declares one - drawn last (appended after every real character's own
   * unit), per docs/languages/hi/README.md's agreed sequencing.
   *
   * @param {{ totalAdvance: number, segGroups: object[] }} trace
   * @param {{ shirorekha?: object }} traceGlyphData
   * @param {SVGSVGElement} svg
   * @param {number} sw - Stroke width (font units), same as every other stroke.
   * @returns {{ gEl: null, subUnits: object[] } | null}
   */
  function buildShirorekhaUnit(trace, traceGlyphData, svg, sw) {
    const shirorekha = traceGlyphData.shirorekha;
    if (!shirorekha) return null;
    const spans = shirorekhaSpans(trace, shirorekha);
    if (!spans.length) return null;

    const yMid = (shirorekha.y0 + shirorekha.y1) / 2;
    const subUnits = spans
      .filter(([x0, x1]) => x1 - x0 > 0)
      .map(([x0, x1]) => {
        const el = svgEl("path", {
          d: `M ${x0} ${yMid} L ${x1} ${yMid}`,
          class: "ms-stroke",
          "stroke-width": sw,
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        });
        svg.appendChild(el);
        const len = el.getTotalLength();
        el.setAttribute("stroke-dasharray", `${len} ${len}`);
        el.setAttribute("stroke-dashoffset", String(len));
        return { strokeEl: el, len, tr: { x: 0, y: 0 } };
      });
    // isShirorekha: traceGlyph() skips its usual pen-lift pause between
    // sub-units for this unit specifically - spans here are separated by a
    // real font-outline gap (e.g. भ/अ/औ's own rounded loop not fusing
    // flush against the headline bar), not an actual stroke boundary a
    // real pen would pause at; a visible pause there reads as broken, not
    // as handwriting (reported directly against औ's own shirorekha).
    return subUnits.length ? { gEl: null, subUnits, isShirorekha: true } : null;
  }

  // ── Stage building ────────────────────────────────────────────────────

  /**
   * Render the ghost letterforms and animated stroke paths into `container`.
   *
   * @param {{ unitsPerEm: number, ascent: number, descent: number, totalAdvance: number, segGroups: object[] }} trace
   * @returns {{ glyphUnits: object[], stylus: SVGCircleElement, fallbackClusters: string[] }}
   */
  function buildStage(trace) {
    container.innerHTML = "";
    const { unitsPerEm, ascent, descent, totalAdvance, segGroups, glyphData: traceGlyphData } =
      trace;
    const pad = unitsPerEm * 0.1;
    const ink = inkExtentX(segGroups);
    const left = Math.min(0, ink.minX);
    const right = Math.max(totalAdvance, ink.maxX);
    const vb = `${left - pad} ${-ascent - pad} ${right - left + pad * 2} ${ascent - descent + pad * 2}`;
    const svg = svgEl("svg", { viewBox: vb });

    // Ghost: filled outlines of all clusters.
    const ghostG = svgEl("g", { class: "ms-ghost" });
    for (const grp of segGroups) {
      for (const c of grp.components) {
        ghostG.appendChild(svgEl("path", { d: c.d, transform: `translate(${c.x},${c.y})` }));
      }
    }
    svg.appendChild(ghostG);
    container.appendChild(svg);

    // Off-screen scratch path for arc-length measurement.
    const defs = svgEl("defs", {});
    const scratch = svgEl("path", { fill: "none", stroke: "none" });
    defs.appendChild(scratch);
    svg.appendChild(defs);

    const sw = unitsPerEm * STROKE_WIDTH_FRACTION;
    const stylus = svgEl("circle", { class: "ms-stylus", r: unitsPerEm * 0.016 });
    stylus.style.opacity = "0";
    svg.appendChild(stylus);

    const fallbackClusters = [];
    const glyphUnits = segGroups.map((grp) => {
      // Universal chars (space, punctuation - see UNIVERSAL_CHARS) are
      // plain static text, not handwriting: no ghost, no ink animation, no
      // "missing stroke data" flag - there was never meant to be a stroke
      // for them in the first place.
      if (grp.universal) {
        if (grp.cluster !== " ") {
          svg.appendChild(
            svgEl("text", {
              class: "ms-static",
              x: grp.groupX,
              y: 0,
              "font-size": unitsPerEm * 0.65,
            })
          ).textContent = grp.cluster;
        }
        return { gEl: null, subUnits: [] };
      }

      const authored = OUTLINE_ONLY
        ? null
        : (STROKE_LIBRARY[grp.cluster] ??
           tryComposeStroke(grp.cluster, traceGlyphData) ??
           tryComposeContextualForm(grp.cluster, traceGlyphData) ??
           tryComposeFromCharacters(grp.cluster, traceGlyphData));

      // Only a genuine gap when outline-only wasn't explicitly requested -
      // OUTLINE_ONLY always skips STROKE_LIBRARY by design, so that's not
      // something to flag as missing handwriting data.
      if (!OUTLINE_ONLY && !authored?.strokes?.length) fallbackClusters.push(grp.cluster);

      const mode = drawMode(authored, OUTLINE_ONLY, OUTLINE_FALLBACK);
      if (mode === "blank") return { gEl: null, subUnits: [] };

      // Authored path: one group element translated to the cluster origin.
      if (mode === "strokes") {
        const gEl = svgEl("g", { transform: `translate(${grp.groupX},0)` });
        svg.appendChild(gEl);
        const tr = { x: grp.groupX, y: 0 };
        const subUnits = authored.strokes.map((s) => {
          const el = svgEl("path", {
            d: s.d,
            class: "ms-stroke",
            "stroke-width": sw,
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
          });
          gEl.appendChild(el);
          const len = el.getTotalLength();
          if (len > 0) {
            el.setAttribute("stroke-dasharray", `${len} ${len}`);
            el.setAttribute("stroke-dashoffset", String(len));
          }
          return { strokeEl: el, len, tr };
        });
        return { gEl, subUnits };
      }

      // Outline fallback: resample the outer contour of each component.
      let strokeIndex = 0;
      const subUnits = grp.components.flatMap((c) => {
        const subDs = splitSubpaths(c.d);
        const isOuter = classifySubpaths(subDs, scratch);
        return subDs.flatMap((subD, i) => {
          // Normally only the outer contour is traced (inner counters/holes
          // are skipped as separate pen-strokes). outlineOnly requests the
          // full accurate outline instead, so trace every subpath.
          if (!OUTLINE_ONLY && !isOuter[i]) return [];
          scratch.setAttribute("d", subD);
          const td = buildTracePath(
            scratch,
            resolveStart(grp.cluster, strokeIndex),
            resolveDirection(grp.cluster, strokeIndex)
          );
          strokeIndex++;
          if (!td) return [];
          const cEl = svgEl("g", { transform: `translate(${c.x},${c.y})` });
          svg.appendChild(cEl);
          const el = svgEl("path", {
            d: td,
            class: "ms-stroke",
            "stroke-width": sw,
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
          });
          cEl.appendChild(el);
          const len = el.getTotalLength();
          if (len > 0) {
            el.setAttribute("stroke-dasharray", `${len} ${len}`);
            el.setAttribute("stroke-dashoffset", String(len));
          }
          return [{ strokeEl: el, len, tr: { x: c.x, y: c.y } }];
        });
      });
      return { gEl: null, subUnits };
    });

    // Synthetic word-level shirorekha, if this language's glyphData declares
    // one - drawn last, after every real character's own unit above (see
    // buildShirorekhaUnit's docstring for why).
    const shirorekhaUnit = buildShirorekhaUnit(trace, traceGlyphData, svg, sw);
    if (shirorekhaUnit) glyphUnits.push(shirorekhaUnit);

    // In a script with a headline, a dot (nukta, anusvara, the dots of ङ ...) is written with its own letter, in
    // the order it was composed; only the headline comes after everything. A dot is not on the page before its
    // turn. Gated on the same `shirorekha` data as the headline itself, so a script without one is unchanged.
    if (traceGlyphData.shirorekha) {
      const isDot = (sub) => isDotSized(sub.strokeEl.getBBox(), sub.len, unitsPerEm);
      for (const dot of findDotUnits(glyphUnits, isDot)) {
        dot.revealOnDraw = true;
        dot.strokeEl.style.opacity = "0";
      }
    }

    return { glyphUnits, stylus, fallbackClusters };
  }

  // ── Animation ─────────────────────────────────────────────────────────

  /**
   * Animate one stroke sub-unit using the dash-offset technique.
   *
   * @param {{ strokeEl: SVGPathElement, len: number, tr: { x: number, y: number }, dMs: number }} unit
   * @param {SVGCircleElement} stylus
   * @param {number} token - Cancellation token; animation aborts if it changes.
   * @returns {Promise<void>}
   */
  function traceSub(unit, stylus, token) {
    return new Promise((resolve) => {
      const { strokeEl, len, tr, dMs, revealOnDraw } = unit;
      if (revealOnDraw) strokeEl.style.opacity = "1"; // a dot is hidden until its turn (see buildStage)
      if (len <= 0) return resolve();

      const p0 = strokeEl.getPointAtLength(0);
      stylus.setAttribute("cx", String(p0.x + tr.x));
      stylus.setAttribute("cy", String(p0.y + tr.y));
      stylus.style.opacity = "1";

      const t0 = performance.now();
      function frame(now) {
        if (token !== state.playToken) return resolve();
        const linear = Math.max(0, Math.min(1, (now - t0) / dMs));
        // Resolved per frame, not at construction: glyph data may not be loaded when the writer is created.
        const t = penProgress(linear, isSteadyPen(STEADY_PEN, glyphData));
        strokeEl.setAttribute("stroke-dashoffset", String(len * (1 - t)));
        const pt = strokeEl.getPointAtLength(t * len);
        stylus.setAttribute("cx", String(pt.x + tr.x));
        stylus.setAttribute("cy", String(pt.y + tr.y));
        if (t < 1) requestAnimationFrame(frame);
        else resolve();
      }
      requestAnimationFrame(frame);
    });
  }

  /**
   * Animate all sub-units of one glyph group in sequence.
   *
   * @param {{ subUnits: object[] }} unit
   * @param {SVGCircleElement} stylus
   * @param {number} dMs - Total duration for this glyph in milliseconds.
   * @param {number} token
   * @param {number} [liftMs] - Pause between sub-units (default {@link PEN_LIFT_MS}).
   * @returns {Promise<void>}
   */
  async function traceGlyph(unit, stylus, dMs, token, liftMs = PEN_LIFT_MS) {
    const totalLen = unit.subUnits.reduce((s, u) => s + u.len, 0) || 1;
    for (const sub of unit.subUnits) {
      sub.dMs = Math.max(80, dMs * (sub.len / totalLen));
    }
    for (const [i, sub] of unit.subUnits.entries()) {
      if (token !== state.playToken) return;
      await traceSub(sub, stylus, token);
      if (i < unit.subUnits.length - 1) {
        stylus.style.opacity = "0";
        if (liftMs > 0) await new Promise((r) => setTimeout(r, liftMs));
      }
    }
    stylus.style.opacity = "0";
  }

  // ── Public API ────────────────────────────────────────────────────────

  /**
   * Build the stage and trace `text` through it once.
   *
   * @param {string} text
   * @param {number} speedMul
   * @param {number} token
   * @returns {Promise<void>}
   */
  async function playOnce(text, speedMul, token) {
    const trace = buildTrace(text);
    if (!trace) return;
    const { glyphUnits, stylus, fallbackClusters } = buildStage(trace);
    state.lastFallbackClusters = fallbackClusters;
    if (fallbackClusters.length) {
      console.warn(
        `jayasree: no handwriting data for ${fallbackClusters.map((c) => JSON.stringify(c)).join(", ")} in ${JSON.stringify(text)} - ` +
          (OUTLINE_FALLBACK ? "showing an approximated outline trace instead" : "drawing nothing for them")
      );
    }

    for (const unit of glyphUnits) {
      if (token !== state.playToken) return;
      const totalLen = unit.subUnits.reduce((s, u) => s + u.len, 0) || 1;
      await traceGlyph(
        unit,
        stylus,
        Math.max(200, (totalLen / (SPEED * speedMul)) * 1000),
        token,
        unit.isShirorekha ? 0 : PEN_LIFT_MS
      );
    }
    if (token === state.playToken) stylus.style.opacity = "0";
  }

  /**
   * Animate `text` from scratch.
   *
   * Calls `load()` automatically if glyph data has not been loaded yet.
   *
   * @param {string} text - Text in a supported script (Malayalam or Hindi so far).
   * @param {{ speed?: number, count?: number }} [playOptions]
   * @param {number} [playOptions.speed=1] - Speed multiplier (>1 = faster).
   * @param {number} [playOptions.count=1] - Number of times to trace `text` in a row,
   *   pausing {@link REPLAY_PAUSE_MS} between repeats. A new `play()`/`replay()` call,
   *   or `cancel()`, stops the sequence before its next repeat.
   * @returns {Promise<void>}
   */
  async function play(text, playOptions = {}) {
    if (!glyphData) await load();
    lastText = text;
    const speedMul = playOptions.speed ?? 1;
    const count = Math.max(1, playOptions.count ?? 1);
    const token = ++state.playToken;

    for (let i = 0; i < count; i++) {
      if (token !== state.playToken) return;
      await playOnce(text, speedMul, token);
      if (i < count - 1 && token === state.playToken) {
        await new Promise((r) => setTimeout(r, REPLAY_PAUSE_MS));
      }
    }
  }

  /**
   * Replay the last traced text.
   *
   * @param {{ speed?: number, count?: number }} [options]
   * @returns {Promise<void>}
   */
  function replay(options = {}) {
    return lastText ? play(lastText, options) : Promise.resolve();
  }

  /** Cancel any in-progress animation immediately. */
  function cancel() {
    state.playToken++;
  }

  /**
   * Clusters from the most recent `play()`/`replay()` call that had no
   * authored (or composable-from-authored) handwriting data and fell back
   * to an outline trace instead - i.e. an approximation of the printed
   * glyph's own border, not real handwriting motion. Empty when every
   * cluster in the last-played text had real stroke data, or before any
   * `play()` call has completed.
   *
   * Use this to tell users a trace is only an approximation for part of a
   * word, e.g. `if (writer.getFallbackClusters().length) { ...show a note... }`.
   *
   * @returns {string[]}
   */
  function getFallbackClusters() {
    return state.lastFallbackClusters;
  }

  /** Cancel animation and remove all DOM nodes from `container`. */
  function destroy() {
    cancel();
    container.innerHTML = "";
    lastText = null;
  }

  return { load, loadStrokes, play, replay, cancel, destroy, getFallbackClusters };
}

/**
 * Internal functions exposed only for unit testing (see tests/index.test.js).
 * Not part of the public API - no stability guarantee, may change shape or
 * disappear without notice. Use {@link createStrokeWriter} for real usage.
 */
export const _internal = {
  drawMode,
  composeMark,
  tightenMarks,
  resolveGhostEntry,
  offsetSvgPath,
  inkExtentX,
  markContentAnchorX,
  applyMarkStroke,
  applySequentialMarkStrokes,
  tryDirectMarkStroke,
  tryComposeStroke,
  charDx,
  tryComposeContextualForm,
  tryComposeFromCharacters,
  resolveSegments,
  clusterInkRanges,
  findDotUnits,
  isDotSized,
  nudgeMarkStrokes,
  clusterAdvance,
  normalizeChillus,
  legacyAtoms,
  penProgress,
  isSteadyPen,
};


