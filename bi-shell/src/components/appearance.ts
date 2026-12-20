export type Appearance = {
  theme: 'light' | 'dark' | 'system';
  accent: keyof typeof accents;
  fontSize: number;
  codeSize: number;
  density: 'compact' | 'comfortable';
};
export const accents = {
  blue: ['蓝色', '#2563eb', '#8bb1ff'],
  teal: ['青绿', '#087668', '#6ed6c7'],
  violet: ['紫色', '#7542c6', '#bea0ff'],
  amber: ['琥珀', '#aa4b0c', '#ffb37a'],
  rose: ['玫红', '#bf315d', '#ff9fba'],
} as const;
export const defaults: Appearance = {
  theme: 'system',
  accent: 'blue',
  fontSize: 14,
  codeSize: 13,
  density: 'comfortable',
};
const key = 'bih:appearance';
export function readAppearance(): Appearance {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '{}');
    return {
      theme: v.theme === 'dark' || v.theme === 'light' ? v.theme : 'system',
      accent: Object.hasOwn(accents, v.accent) ? v.accent : defaults.accent,
      fontSize: v.fontSize >= 12 && v.fontSize <= 20 ? Number(v.fontSize) : defaults.fontSize,
      codeSize: v.codeSize >= 11 && v.codeSize <= 22 ? Number(v.codeSize) : defaults.codeSize,
      density: v.density === 'compact' ? v.density : 'comfortable',
    };
  } catch {
    return defaults;
  }
}
const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();
function resolveAppearance(look: Appearance) {
  const dark = look.theme === 'dark' || (look.theme === 'system' && systemDark?.matches);
  return { look, mode: dark ? 'dark' : 'light' } as const;
}
let snapshot = resolveAppearance(readAppearance());
export const currentAppearance = () => snapshot;
export function subscribeAppearance(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function apply(v: Appearance) {
  const root = document.documentElement;
  snapshot = resolveAppearance(v);
  const dark = snapshot.mode === 'dark';
  root.dataset.uiTheme = dark ? 'dark' : 'light';
  root.dataset.density = v.density;
  root.style.colorScheme = dark ? 'dark' : 'light';
  root.style.setProperty('--ui-accent', accents[v.accent][dark ? 2 : 1]);
  root.style.setProperty('--ui-font-size', `${v.fontSize}px`);
  root.style.setProperty('--ui-code-size', `${v.codeSize}px`);
  root.style.setProperty('--ui-space', v.density === 'compact' ? '6px' : '10px');
  listeners.forEach((listener) => listener());
}
export function saveAppearance(v: Appearance) {
  apply(v);
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* Retain the current window's choice. */
  }
}
export function initializeAppearance() {
  apply(readAppearance());
  systemDark?.addEventListener?.('change', () => apply(snapshot.look));
  window.addEventListener('storage', (e) => {
    if (e.key === key) apply(readAppearance());
  });
}
