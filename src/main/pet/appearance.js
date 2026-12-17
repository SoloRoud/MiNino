'use strict';
/**
 * Apariencia del gato: patrón del pelaje, colores, ojos y bufanda.
 * Función pura: de los ajustes saca clases CSS y variables CSS que el renderer aplica al SVG del skin.
 * (Los skins que no usan estas variables simplemente las ignoran.)
 */

const PATTERNS = ['solid', 'tabby', 'tuxedo', 'bicolor', 'calico', 'spots', 'pointed'];
const PATTERN_LABELS = { solid: 'Liso', tabby: 'Atigrado', tuxedo: 'Esmoquin (patas y pecho blancos)', bicolor: 'Bicolor (blanco por abajo)', calico: 'Tricolor (parches)', spots: 'Moteado', pointed: 'Siamés (puntas oscuras)' };
const HEX = /^#[0-9a-f]{6}$/i;

const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

function parse(hex, fallback) {
  const h = HEX.test(hex) ? hex : fallback;
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
}
const toHex = (rgb) => `#${rgb.map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('')}`;

function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h;
  if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}
function hslToRgb([h, s, l]) {
  h = ((h % 360) + 360) % 360 / 360;
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    t = (t + 1) % 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
}
const shade = (hex, dl, fallback = '#000000') => {
  const [h, s, l] = rgbToHsl(parse(hex, fallback));
  return toHex(hslToRgb([h, s, clamp(l + dl)]));
};
const mix = (a, b, t) => {
  const A = parse(a, '#000000');
  const B = parse(b, '#000000');
  return toHex(A.map((v, i) => v + (B[i] - v) * t));
};
const luminance = (hex) => {
  const [r, g, b] = parse(hex, '#000000').map((v) => v / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** Nombre aproximado de un color en español (para decirle al modelo cómo es el gato). */
function colorName(hex) {
  const [h, s, l] = rgbToHsl(parse(hex, '#000000'));
  if (l < 0.13) return 'negro';
  if (l > 0.92) return 'blanco';
  if (s < 0.12) return l < 0.35 ? 'gris oscuro' : l < 0.68 ? 'gris' : 'gris claro';
  if (l > 0.82 && s < 0.6) return h >= 20 && h < 70 ? 'crema' : 'muy claro';
  const light = l > 0.68 ? ' claro' : l < 0.3 ? ' oscuro' : '';
  let n;
  if (h < 15 || h >= 345) n = 'rojo';
  else if (h < 40) n = l < 0.4 ? 'marrón' : 'naranja';
  else if (h < 65) n = l < 0.4 ? 'marrón' : 'amarillo';
  else if (h < 160) n = 'verde';
  else if (h < 200) n = 'turquesa';
  else if (h < 260) n = 'azul';
  else if (h < 295) n = 'morado';
  else n = 'rosa';
  return n + (n === 'marrón' ? '' : light);
}

function normalize(a = {}) {
  const color = (v, d) => (HEX.test(v) ? v.toLowerCase() : d);
  return {
    pattern: PATTERNS.includes(a.pattern) ? a.pattern : 'solid',
    furColor: color(a.furColor, '#1b1921'),
    patternColor: color(a.patternColor, '#f4efe9'),
    patternColor2: color(a.patternColor2, '#e0892f'),
    eyeColor: color(a.eyeColor, '#f6c21c'),
    scarfEnabled: a.scarfEnabled !== false,
    scarfColor: color(a.scarfColor, '#d62839'),
    scarfStripe: color(a.scarfStripe, '#f2b705'),
  };
}

function buildAppearance(raw) {
  const a = normalize(raw);
  const fur = a.furColor;
  const dark = luminance(fur) < 0.18;
  const rim = luminance(fur) > 0.45 ? shade(fur, -0.28) : shade(mix(fur, '#8a82a0', 0.28), dark ? 0.1 : 0.02);
  const vars = {
    '--fur-1': shade(fur, dark ? 0.07 : 0.05),
    '--fur-2': fur,
    '--fur-3': shade(fur, -0.05),
    '--fur-rim': rim,
    '--fur-far': shade(fur, -0.07),
    '--fur-far-rim': shade(rim, -0.1),
    '--tail': shade(fur, -0.03),
    '--ear-in': mix(fur, '#e88aa0', luminance(fur) > 0.6 ? 0.45 : 0.55),
    '--eye-1': shade(a.eyeColor, 0.2),
    '--eye-2': a.eyeColor,
    '--eye-3': shade(a.eyeColor, -0.18),
    '--scarf-1': shade(a.scarfColor, 0.07),
    '--scarf-2': shade(a.scarfColor, -0.1),
    '--scarf-rim': shade(a.scarfColor, -0.2),
    '--scarf-knot': shade(a.scarfColor, -0.04),
    '--scarf-stripe': a.scarfStripe,
    '--pat': a.patternColor,
    '--pat2': a.patternColor2,
    '--stripe': a.pattern === 'tabby' ? a.patternColor : a.patternColor,
    '--point': a.patternColor,
    '--point-rim': shade(a.patternColor, luminance(a.patternColor) > 0.45 ? -0.25 : 0.12),
  };
  const classes = [`p-${a.pattern}`];
  if (!a.scarfEnabled) classes.push('no-scarf');
  return { classes, vars, pattern: a.pattern };
}

/** «un gato de pelaje naranja con rayas de color marrón, ojos de color verde y bufanda de color azul» */
function describe(raw) {
  const a = normalize(raw);
  const pc = colorName(a.patternColor);
  const pat = {
    solid: '',
    tabby: `, con rayas de color ${pc}`,
    tuxedo: ', con patas, pecho y hocico blancos',
    bicolor: ', con la parte de abajo blanca',
    calico: `, con parches de color ${pc} y ${colorName(a.patternColor2)}`,
    spots: `, con motas de color ${pc}`,
    pointed: `, con orejas, patas y cola de color ${pc}`,
  }[a.pattern];
  const scarf = a.scarfEnabled ? ` y bufanda de color ${colorName(a.scarfColor)}` : ' y sin bufanda';
  return `un gato de pelaje ${colorName(a.furColor)}${pat}, ojos de color ${colorName(a.eyeColor)}${scarf}`;
}

module.exports = { buildAppearance, describe, colorName, normalize, PATTERNS, PATTERN_LABELS, HEX };
