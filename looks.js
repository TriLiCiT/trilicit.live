// How a member's name looks: color, a second color, a font and an effect. Everything that reaches a page
// comes from these fixed lists, so a member can never inject their own CSS or markup.

export const SWATCHES = ['#ff4fa3', '#ff7a1a', '#ffd23f', '#9dff3a', '#2ee6a6', '#2ad4ff', '#6aa0ff', '#b48aff', '#ff6b6b', '#ffb3c7', '#e6e6e6', '#c9a66b'];

// The site has a dark background, so a name color has to be light enough to read on it.
export function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export const colorOk = (hex) => typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex) && luminance(hex) >= 0.23;

// id, label. The woff2 files live in public/fonts and are declared in public/css/fonts.css.
export const FONTS = [
  ['', 'Normal'],
  ['pacifico', 'Pacifico (brush script)'],
  ['lobster', 'Lobster (bold script)'],
  ['caveat', 'Caveat (handwriting)'],
  ['permanent-marker', 'Permanent Marker'],
  ['bangers', 'Bangers (comic)'],
  ['fredoka', 'Fredoka (round and friendly)'],
  ['righteous', 'Righteous (retro)'],
  ['orbitron', 'Orbitron (sci-fi)'],
  ['audiowide', 'Audiowide (techno)'],
  ['press-start-2p', 'Press Start 2P (arcade)'],
  ['special-elite', 'Special Elite (typewriter)'],
  ['cinzel', 'Cinzel (classic capitals)'],
  ['creepster', 'Creepster (spooky)'],
  ['serif', 'Serif (system)'],
  ['mono', 'Mono (system)'],
];
export const FONT_IDS = new Set(FONTS.map((f) => f[0]));
export const EFFECTS = [
  ['', 'Plain'],
  ['glow', 'Glow'],
  ['gradient', 'Two-color gradient'],
  ['shimmer', 'Shimmer (moving gradient)'],
];
export const EFFECT_IDS = new Set(EFFECTS.map((f) => f[0]));

// Cleans what a member sent from the profile form.
export function cleanLook(v) {
  const color = typeof v.name_color === 'string' ? v.name_color.trim().toLowerCase() : '';
  const color2 = typeof v.name_color2 === 'string' ? v.name_color2.trim().toLowerCase() : '';
  return {
    name_color: color, name_color2: color2,
    name_font: FONT_IDS.has(v.name_font) ? v.name_font : '',
    name_effect: EFFECT_IDS.has(v.name_effect) ? v.name_effect : '',
  };
}

// Class names and inline CSS variables for a member's name (all values come from the lists above).
export function lookOf(u) {
  const c = colorOk(u?.name_color) ? u.name_color.toLowerCase() : '';
  const c2 = colorOk(u?.name_color2) ? u.name_color2.toLowerCase() : '';
  const font = FONT_IDS.has(u?.name_font) ? u.name_font : '';
  const effect = EFFECT_IDS.has(u?.name_effect) ? u.name_effect : '';
  return {
    color: c, color2: c2, font, effect,
    plain: !c && !font && !effect,
    cls: ['uname', font && `nf-${font}`, effect && `ne-${effect}`].filter(Boolean).join(' '),
    style: [c && `--nc:${c}`, c2 && `--nc2:${c2}`, c && `color:${c}`].filter(Boolean).join(';'),
  };
}
