import type { CSSProperties } from 'react';
import type { BuiltinThemeId, CustomThemeSpec, ThemeId } from '../types';

export interface ThemePalette {
  id: ThemeId;
  name: string;
  colorScheme: 'light' | 'dark';
  palette: string[];
  isCustom?: boolean;
  tokens: {
    bg: string;
    surface: string;
    surfaceMuted: string;
    border: string;
    text: string;
    textMuted: string;
    accent: string;
    accentStrong: string;
    positive: string;
    negative: string;
    warning: string;
    gridLine: string;
    heroBg?: string | null;
  };
}

export const THEME_PALETTES: Record<BuiltinThemeId, ThemePalette> = {
  exec_brief: {
    id: 'exec_brief',
    name: '高管商分风',
    colorScheme: 'light',
    palette: ['#1d4ed8', '#0284c7', '#0d9488', '#d97706', '#6366f1', '#dc2626', '#475569', '#0f766e'],
    tokens: {
      bg: '#f3f6fb',
      surface: '#ffffff',
      surfaceMuted: '#f8fbff',
      border: '#e2e9f5',
      text: '#0f2350',
      textMuted: '#5b6c8c',
      accent: '#1d4ed8',
      accentStrong: '#102a6b',
      positive: '#15803d',
      negative: '#dc2626',
      warning: '#b45309',
      gridLine: '#e8eef7',
    },
  },
  ops_monitor: {
    id: 'ops_monitor',
    name: '高密度运营监控风',
    colorScheme: 'light',
    palette: ['#2563eb', '#0891b2', '#16a34a', '#ea580c', '#7c3aed', '#e11d48', '#4f46e5', '#0d9488'],
    tokens: {
      bg: '#eef2f8',
      surface: '#ffffff',
      surfaceMuted: '#f6f9fd',
      border: '#d8e1f0',
      text: '#0f172a',
      textMuted: '#475569',
      accent: '#2563eb',
      accentStrong: '#1e3a8a',
      positive: '#16a34a',
      negative: '#dc2626',
      warning: '#d97706',
      gridLine: '#e2e8f0',
    },
  },
  dark_cockpit: {
    id: 'dark_cockpit',
    name: '深色汇报大屏风',
    colorScheme: 'dark',
    palette: ['#60a5fa', '#22d3ee', '#34d399', '#fbbf24', '#a78bfa', '#f87171', '#38bdf8', '#fb923c'],
    tokens: {
      bg: '#081124',
      surface: '#0f1c36',
      surfaceMuted: '#142445',
      border: '#20345c',
      text: '#f1f5f9',
      textMuted: '#94a8cb',
      accent: '#60a5fa',
      accentStrong: '#93c5fd',
      positive: '#34d399',
      negative: '#f87171',
      warning: '#fbbf24',
      gridLine: '#1d3156',
    },
  },
  audit_sheet: {
    id: 'audit_sheet',
    name: '工程验数与对账等宽风',
    colorScheme: 'light',
    palette: ['#1e3a8a', '#0f766e', '#b45309', '#b91c1c', '#4338ca', '#334155', '#0369a1', '#6d28d9'],
    tokens: {
      bg: '#f6f7f9',
      surface: '#ffffff',
      surfaceMuted: '#fafbfc',
      border: '#d5dce6',
      text: '#111827',
      textMuted: '#4b5563',
      accent: '#1e3a8a',
      accentStrong: '#0f172a',
      positive: '#047857',
      negative: '#b91c1c',
      warning: '#b45309',
      gridLine: '#e5e7eb',
    },
  },
};

const CUSTOM_THEMES: Record<string, ThemePalette> = {};

export function registerCustomThemes(themes: CustomThemeSpec[] | null | undefined): void {
  if (!Array.isArray(themes)) return;
  for (const t of themes) {
    if (!t || !t.id || !t.tokens) continue;
    CUSTOM_THEMES[t.id] = {
      id: t.id,
      name: t.name || t.id,
      colorScheme: t.color_scheme === 'dark' ? 'dark' : 'light',
      palette: Array.isArray(t.palette) && t.palette.length >= 4 ? t.palette : THEME_PALETTES.exec_brief.palette,
      isCustom: true,
      tokens: { ...t.tokens },
    };
  }
}

export function listAllThemePalettes(): ThemePalette[] {
  return [...Object.values(THEME_PALETTES), ...Object.values(CUSTOM_THEMES)];
}

export function getThemePalette(themeId?: string): ThemePalette {
  if (themeId && themeId in CUSTOM_THEMES) {
    return CUSTOM_THEMES[themeId];
  }
  if (themeId && themeId in THEME_PALETTES) {
    return THEME_PALETTES[themeId as BuiltinThemeId];
  }
  return THEME_PALETTES.exec_brief;
}

/**
 * Build scoped CSS custom properties for `.bih-page-container` so custom BI themes
 * render identically in Studio Live & Offline WASM Export without polluting Codex IDE chrome.
 */
export function buildScopedThemeStyle(theme: ThemePalette): CSSProperties {
  if (!theme.isCustom) return {};
  const t = theme.tokens;
  const hero = t.heroBg || `linear-gradient(135deg, ${t.accentStrong} 0%, ${t.accent} 100%)`;
  return {
    ['--bih-bg' as string]: t.bg,
    ['--bih-surface' as string]: t.surface,
    ['--bih-surface-muted' as string]: t.surfaceMuted,
    ['--bih-border' as string]: t.border,
    ['--bih-border-strong' as string]: t.border,
    ['--bih-text' as string]: t.text,
    ['--bih-text-muted' as string]: t.textMuted,
    ['--bih-accent' as string]: t.accent,
    ['--bih-accent-strong' as string]: t.accentStrong,
    ['--bih-accent-soft' as string]: `${t.accent}18`,
    ['--bih-positive' as string]: t.positive,
    ['--bih-positive-bg' as string]: `${t.positive}16`,
    ['--bih-negative' as string]: t.negative,
    ['--bih-negative-bg' as string]: `${t.negative}16`,
    ['--bih-warning' as string]: t.warning,
    ['--bih-warning-bg' as string]: `${t.warning}16`,
    ['--bih-grid-line' as string]: t.gridLine,
    ['--bih-hero-bg' as string]: hero,
    backgroundColor: t.bg,
    color: t.text,
  };
}

export function applyThemeToDocument(themeId: ThemeId): void {
  const tp = getThemePalette(themeId);
  document.documentElement.setAttribute('data-theme', tp.isCustom ? (tp.colorScheme === 'dark' ? 'dark_cockpit' : 'exec_brief') : tp.id);
  document.documentElement.style.colorScheme = tp.colorScheme;
}
