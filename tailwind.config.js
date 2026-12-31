import colors from 'tailwindcss/colors.js';

const withOpacity = (color) => ({ opacityValue }) =>
  opacityValue === undefined ? color : `color-mix(in srgb, ${color} calc(${opacityValue} * 100%), transparent)`;

const adaptive = (light, dark) => withOpacity(`light-dark(${light}, ${dark})`);
const palette = (family, darkForShade) => Object.fromEntries(Object.entries(colors[family]).map(([shade, light]) =>
  [shade, adaptive(light, darkForShade(Number(shade)))]));

const neutralText = (shade) => shade < 300 ? 'var(--ui-text)' : shade <= 500 ? 'var(--ui-text-tertiary)'
  : shade <= 600 ? 'var(--ui-text-muted)' : 'var(--ui-text)';
const neutralBackground = (shade) => shade <= 50 ? 'var(--ui-surface-subtle)' : shade <= 200 ? 'var(--ui-surface-muted)'
  : shade <= 400 ? 'var(--ui-hover)' : shade <= 600 ? 'var(--ui-border-strong)' : 'var(--ui-surface-inset)';
const neutralBorder = (shade) => shade <= 200 ? 'var(--ui-border)' : 'var(--ui-border-strong)';

const statusFamilies = { blue: 'info', sky: 'info', green: 'success', emerald: 'success', red: 'danger',
  rose: 'danger', amber: 'warning', orange: 'warning' };
const statusColors = (role) => Object.fromEntries(Object.entries(statusFamilies).map(([family, status]) =>
  [family, palette(family, (shade) => {
    if (role === 'text') return `var(--ui-${status})`;
    if (role === 'border') return `color-mix(in srgb, var(--ui-${status}) 45%, var(--ui-border))`;
    return shade <= 400 ? `var(--ui-${status}-soft)` : colors[family][shade];
  })]));
const indigo = (role) => Object.fromEntries(Object.keys(colors.indigo).map((shade) =>
  [shade, withOpacity(role === 'text' ? 'var(--ui-primary-ink)' : role === 'border'
    ? 'var(--ui-primary-ink)' : Number(shade) <= 300 ? 'var(--ui-primary-soft)' : 'var(--ui-primary)')]));

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ['class', '[data-theme="dark"]'],
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    container: { center: true },
    extend: {
      backgroundColor: {
        white: withOpacity('var(--ui-surface)'),
        slate: palette('slate', neutralBackground),
        gray: palette('gray', neutralBackground),
        indigo: indigo('background'),
        ...statusColors('background'),
      },
      textColor: {
        slate: palette('slate', neutralText),
        gray: palette('gray', neutralText),
        indigo: indigo('text'),
        ...statusColors('text'),
      },
      borderColor: {
        white: adaptive('#fff', 'var(--ui-border)'),
        slate: palette('slate', neutralBorder),
        gray: palette('gray', neutralBorder),
        indigo: indigo('border'),
        ...statusColors('border'),
      },
      ringColor: { indigo: indigo('border') },
    },
  },
  plugins: [],
};
