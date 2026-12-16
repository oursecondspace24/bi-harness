import type { ThemePalette } from '../themes/tokens';
import { safeHref } from './sanitize';

const HEX_COLOR_RE = /(?<![a-zA-Z0-9_])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![a-zA-Z0-9_])/;
const FUNC_COLOR_RE = /\b(?:rgba?|hsla?)\s*\(/i;
const JS_FUNC_RE =
  /(?:\bfunction\s*\(|\bfunction\s+[a-zA-Z_$]|=>|\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\bwindow\.|\bdocument\.|\bglobalThis\b|\bself\.|__TAURI_INTERNALS__|\bjavascript\s*:|<\s*script\b|\bon[a-z]+\s*=)/i;
const HTML_TAG_RE = /<\s*\/?\s*[a-z!]/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function resolveEChartsCustomOption(
  option: unknown,
  theme: ThemePalette,
  path = 'option',
  keyName = '',
): unknown {
  if (option === null || option === undefined) return option;
  if (typeof option === 'number' || typeof option === 'boolean') return option;
  if (typeof option === 'string') {
    if (JS_FUNC_RE.test(option)) {
      throw new Error(`echarts_custom blocked JS/HTML injection string at ${path}`);
    }
    if ((keyName === 'formatter' || keyName === 'extraCssText') && HTML_TAG_RE.test(option)) {
      throw new Error(`echarts_custom blocked HTML markup in ${keyName} at ${path}`);
    }
    if (keyName === 'link' || keyName === 'sublink') {
      if (!safeHref(option)) {
        throw new Error(`echarts_custom blocked unsafe URL in ${keyName} at ${path}`);
      }
    }
    if (HEX_COLOR_RE.test(option) || FUNC_COLOR_RE.test(option)) {
      throw new Error(`echarts_custom blocked hardcoded color at ${path}: ${option}`);
    }
    if (option.startsWith('$palette.')) {
      const idx = Number(option.slice('$palette.'.length));
      if (!Number.isNaN(idx)) {
        return theme.palette[Math.abs(idx) % theme.palette.length];
      }
    }
    if (option.startsWith('$token.')) {
      const key = option.slice('$token.'.length) as keyof ThemePalette['tokens'];
      if (Object.hasOwn(theme.tokens, key)) {
        return theme.tokens[key];
      }
    }
    return option;
  }
  if (Array.isArray(option)) {
    return option.map((item, idx) => resolveEChartsCustomOption(item, theme, `${path}[${idx}]`));
  }
  if (typeof option === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(option as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) {
        throw new Error(`echarts_custom blocked forbidden key '${k}' at ${path}`);
      }
      if (JS_FUNC_RE.test(k)) {
        throw new Error(`echarts_custom blocked JS key at ${path}.${k}`);
      }
      out[k] = resolveEChartsCustomOption(v, theme, `${path}.${k}`, k);
    }
    return out;
  }
  throw new Error(`Unsupported value in echarts_custom at ${path}`);
}
