import type { ThemePalette } from '../themes/tokens';

const HEX_COLOR_RE = /(?<![a-zA-Z0-9_])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![a-zA-Z0-9_])/;
const FUNC_COLOR_RE = /\b(?:rgba?|hsla?)\s*\(/i;
const JS_FUNC_RE = /(?:\bfunction\s*\(|\bfunction\s+[a-zA-Z_$]|=>|\beval\s*\(|\bnew\s+Function\b|\bwindow\.|\bdocument\.)/i;

export function resolveEChartsCustomOption(
  option: unknown,
  theme: ThemePalette,
  path = 'option',
): unknown {
  if (option === null || option === undefined) return option;
  if (typeof option === 'number' || typeof option === 'boolean') return option;
  if (typeof option === 'string') {
    if (JS_FUNC_RE.test(option)) {
      throw new Error(`echarts_custom blocked JS function string at ${path}`);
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
      if (key in theme.tokens) {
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
      if (JS_FUNC_RE.test(k)) {
        throw new Error(`echarts_custom blocked JS key at ${path}.${k}`);
      }
      out[k] = resolveEChartsCustomOption(v, theme, `${path}.${k}`);
    }
    return out;
  }
  throw new Error(`Unsupported value in echarts_custom at ${path}`);
}
