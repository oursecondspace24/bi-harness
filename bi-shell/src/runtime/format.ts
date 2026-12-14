export function formatValue(
  value: unknown,
  format: 'currency' | 'number' | 'percent' | 'integer' | 'decimal' | 'text' | 'date' | 'badge' | 'wan' = 'number',
  unit?: string | null,
): string {
  if (value === null || value === undefined || value === '') return '—';
  if (format === 'text' || format === 'badge' || format === 'date') {
    return String(value);
  }
  const num = Number(value);
  if (Number.isNaN(num) || !Number.isFinite(num)) return String(value);

  if (format === 'wan') {
    return Math.abs(num) >= 1e4 ? `${(num / 1e4).toFixed(1)}万` : String(Math.round(num));
  }
  if (format === 'currency') {
    const abs = Math.abs(num);
    const sign = num < 0 ? '-' : '';
    const formatted = Math.round(abs).toLocaleString('zh-CN');
    return `${sign}¥${formatted}`;
  }
  if (format === 'percent') {
    return `${num.toFixed(1)}%`;
  }
  if (format === 'integer') {
    const base = Math.round(num).toLocaleString('zh-CN');
    return unit ? `${base}` : base;
  }
  if (format === 'decimal') {
    return num.toLocaleString('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
  }
  return num.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

export function formatWanAxis(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (Math.abs(v) >= 1e4) {
    const w = v / 1e4;
    return Math.abs(w) >= 100 || Math.abs(w - Math.round(w)) < 1e-6 ? `${Math.round(w)}万` : `${w.toFixed(1)}万`;
  }
  return String(Math.round(v));
}

export function interpolateRowTemplate(template: string, row: Record<string, unknown> | undefined): string {
  if (!template) return '';
  if (!row) {
    return template
      .replace(/\{\{[^}]+\}\}/g, '—')
      .replace(/\{[a-zA-Z0-9_]+(?::[a-z]+)?\}/g, '—');
  }
  const renderField = (field: string, fmt?: string) => {
    const val = row[field];
    if (val === null || val === undefined || val === '') return '—';
    const mode = (fmt || 'text') as 'currency' | 'number' | 'percent' | 'integer' | 'decimal' | 'text' | 'wan';
    return formatValue(val, mode);
  };
  return template
    .replace(/\{\{\s*([a-zA-Z0-9_]+)(?:\|([a-z]+))?\s*\}\}/g, (_m, field, fmt) => renderField(field, fmt))
    .replace(/\{\s*([a-zA-Z0-9_]+)(?::([a-z]+))?\s*\}/g, (_m, field, fmt) => renderField(field, fmt));
}

export function downloadRowsAsCsv(filename: string, columns: string[], rows: Array<Record<string, unknown>>): void {
  const cols = columns.length > 0 ? columns : rows[0] ? Object.keys(rows[0]) : [];
  if (cols.length === 0) return;
  const esc = (x: unknown) => `"${String(x ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.map(esc).join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))];
  const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
