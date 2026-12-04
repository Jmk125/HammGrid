// "Color by property" rules: a template (and every take-off item created from
// it) can derive its color from where one numeric property falls between a low
// and a high value. This file is the ONLY implementation, shared by both sides:
// the server require()s it (authoritative - items are stored with the computed
// value in their ordinary `color` column, so every consumer of that column
// needs no knowledge of rules) and the browser loads it for live preview (see
// takeoffColorRuleUI.js). Hence no import/export statements.
//
// Rule shape: { property, low, high, mode: 'shade'|'spectrum'|'two', steps,
//   baseColor, lightLow, lightHigh,   // shade
//   hueLow, hueHigh,                  // spectrum
//   colorLow, colorHigh,              // two
//   override }                        // items only: color was set by hand
(function (root) {
  const MODES = ['shade', 'spectrum', 'two'];
  const STEP_OPTIONS = [0, 4, 5, 6];
  const SPECTRUM_SATURATION = 75;
  const SPECTRUM_LIGHTNESS = 45;

  const DEFAULTS = {
    property: '',
    low: 0,
    high: 100,
    mode: 'shade',
    steps: 0,
    baseColor: '#d62828',
    lightLow: 70,
    lightHigh: 22,
    hueLow: 220,
    hueHigh: 0,
    colorLow: '#e9a400',
    colorHigh: '#6a1b9a',
  };

  function slug(name) {
    let s = String(name || '')
      .trim()
      .replace(/[^A-Za-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!s) s = 'Property';
    if (/^[0-9]/.test(s)) s = `_${s}`;
    return s;
  }

  function hslToHex(h, s, l) {
    s /= 100;
    l /= 100;
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    const hex = (x) => Math.round(255 * x).toString(16).padStart(2, '0');
    return `#${hex(f(0))}${hex(f(8))}${hex(f(4))}`;
  }

  function hexToRgb(hex) {
    return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  }

  function hexToHsl(hex) {
    const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    const l = (max + min) / 2;
    if (!d) return [0, 0, l * 100];
    const s = d / (1 - Math.abs(2 * l - 1));
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    return [h, s * 100, l * 100];
  }

  // Color at position t (0 = low end, 1 = high end), banding applied.
  function colorAt(rule, t) {
    t = Math.max(0, Math.min(1, t));
    if (rule.steps > 1) t = Math.min(rule.steps - 1, Math.floor(t * rule.steps)) / (rule.steps - 1);
    const mix = (a, b) => a + (b - a) * t;
    if (rule.mode === 'spectrum') {
      return hslToHex(mix(rule.hueLow, rule.hueHigh), SPECTRUM_SATURATION, SPECTRUM_LIGHTNESS);
    }
    if (rule.mode === 'two') {
      const lo = hexToRgb(rule.colorLow);
      const hi = hexToRgb(rule.colorHigh);
      return `#${lo.map((v, i) => Math.round(mix(v, hi[i])).toString(16).padStart(2, '0')).join('')}`;
    }
    const [h, s] = hexToHsl(rule.baseColor);
    return hslToHex(h, s, mix(rule.lightLow, rule.lightHigh));
  }

  // Accepts the stored JSON string or an object; null for "no rule".
  function parse(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try {
      return JSON.parse(raw) || null;
    } catch (err) {
      return null;
    }
  }

  // null when the rule's property isn't among `properties` - the caller keeps
  // whatever color it already has.
  function compute(rawRule, properties) {
    const rule = parse(rawRule);
    if (!rule) return null;
    const wanted = slug(rule.property);
    const match = (properties || []).find((p) => p.name && slug(p.name) === wanted);
    if (!match || match.value === '' || match.value === null || !Number.isFinite(Number(match.value))) return null;
    return colorAt(rule, (Number(match.value) - rule.low) / (rule.high - rule.low));
  }

  // CSS background showing the whole scale, for list swatches and previews.
  function cssScale(rule, direction = 'to right') {
    const count = rule.steps > 1 ? rule.steps : 12;
    const stops = [];
    for (let i = 0; i < count; i++) {
      if (rule.steps > 1) {
        const c = colorAt(rule, (i + 0.5) / count);
        stops.push(`${c} ${(i / count) * 100}%`, `${c} ${((i + 1) / count) * 100}%`);
      } else {
        stops.push(colorAt(rule, i / (count - 1)));
      }
    }
    return `linear-gradient(${direction}, ${stops.join(', ')})`;
  }

  // Returns { ok: true, rule } (rule null = none) or { ok: false, error }.
  function validate(raw) {
    if (raw === undefined || raw === null || raw === '') return { ok: true, rule: null };
    const input = parse(raw);
    if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid color rule' };
    const rule = { ...DEFAULTS };
    rule.property = typeof input.property === 'string' ? input.property.trim() : '';
    if (!rule.property) return { ok: false, error: 'Pick a property to color by' };
    if (!MODES.includes(input.mode)) return { ok: false, error: 'Unknown color mode' };
    rule.mode = input.mode;
    for (const key of ['low', 'high']) {
      if (input[key] === '' || input[key] === null || !Number.isFinite(Number(input[key]))) {
        return { ok: false, error: 'Low and high values must be numbers' };
      }
      rule[key] = Number(input[key]);
    }
    if (rule.high <= rule.low) return { ok: false, error: 'High value must be greater than low value' };
    rule.steps = STEP_OPTIONS.includes(Number(input.steps)) ? Number(input.steps) : 0;
    const ranges = { lightLow: 100, lightHigh: 100, hueLow: 360, hueHigh: 360 };
    for (const [key, max] of Object.entries(ranges)) {
      const v = Number(input[key]);
      if (input[key] !== undefined && Number.isFinite(v)) rule[key] = Math.max(0, Math.min(max, v));
    }
    for (const key of ['baseColor', 'colorLow', 'colorHigh']) {
      if (/^#[0-9a-f]{6}$/i.test(input[key] || '')) rule[key] = input[key];
    }
    if (input.override) rule.override = true;
    return { ok: true, rule };
  }

  const api = { DEFAULTS, SPECTRUM_SATURATION, SPECTRUM_LIGHTNESS, parse, compute, colorAt, cssScale, validate, slug, hslToHex, hexToHsl };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TakeoffColorRule = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
