import type { ThemePalette } from '../themes/tokens';
import type { ComponentNodeSpec, CustomComponentSpec, WidgetQueryResult, WidgetSpec } from '../types';
import { formatValue, interpolateRowTemplate } from '../runtime/format';
import { DataTableBlock } from './DataTableBlock';
import { EChartsCustomBlock } from './EChartsCustomBlock';

interface CustomComponentBlockProps {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  theme: ThemePalette;
  customComponents?: Record<string, CustomComponentSpec>;
}

const TONE_COLOR: Record<string, { fg: string; bg: string }> = {
  neutral: { fg: 'var(--bih-text)', bg: 'var(--bih-surface-muted)' },
  accent: { fg: 'var(--bih-accent)', bg: 'var(--bih-accent-soft)' },
  positive: { fg: 'var(--bih-positive)', bg: 'var(--bih-positive-bg)' },
  negative: { fg: 'var(--bih-negative)', bg: 'var(--bih-negative-bg)' },
  warning: { fg: 'var(--bih-warning)', bg: 'var(--bih-warning-bg)' },
};

const FONT_SIZE: Record<string, string> = {
  sm: '12px',
  md: '14px',
  lg: '22px',
  xl: '28px',
};

function renderNode(
  node: ComponentNodeSpec,
  row: Record<string, unknown>,
  data: WidgetQueryResult | undefined,
  theme: ThemePalette,
  key: string,
): React.ReactNode {
  const tone = TONE_COLOR[node.tone || 'neutral'] || TONE_COLOR.neutral;
  const colStyle = node.span ? { gridColumn: `span ${Math.min(12, Math.max(1, node.span))}` } : undefined;

  switch (node.kind) {
    case 'grid': {
      const cols = node.columns ? `repeat(${node.columns}, minmax(0, 1fr))` : 'repeat(12, minmax(0, 1fr))';
      return (
        <div
          key={key}
          style={{
            display: 'grid',
            gridTemplateColumns: cols,
            gap: `${node.gap ?? 12}px`,
            ...colStyle,
          }}
        >
          {(node.children || []).map((c, i) => renderNode(c, row, data, theme, `${key}_${i}`))}
        </div>
      );
    }

    case 'stack': {
      return (
        <div
          key={key}
          style={{
            display: 'flex',
            flexDirection: node.direction === 'row' ? 'row' : 'column',
            gap: `${node.gap ?? 8}px`,
            flexWrap: node.direction === 'row' ? 'wrap' : undefined,
            alignItems: node.direction === 'row' ? 'center' : undefined,
            ...colStyle,
          }}
        >
          {(node.children || []).map((c, i) => renderNode(c, row, data, theme, `${key}_${i}`))}
        </div>
      );
    }

    case 'badge': {
      const text = node.template ? interpolateRowTemplate(node.template, row) : node.label || '';
      return (
        <span
          key={key}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            width: 'fit-content',
            padding: '2px 9px',
            borderRadius: '999px',
            fontSize: '11.5px',
            fontWeight: 600,
            color: tone.fg,
            background: tone.bg,
            ...colStyle,
          }}
        >
          {text}
        </span>
      );
    }

    case 'metric': {
      const rawVal = node.field ? row[node.field] : undefined;
      const formatted = formatValue(rawVal, node.format || 'number');
      return (
        <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: '3px', ...colStyle }}>
          {node.label && (
            <span style={{ fontSize: '12px', color: 'var(--bih-text-muted)', fontWeight: 500 }}>
              {node.label}
            </span>
          )}
          <span
            className="tabular"
            style={{
              fontSize: FONT_SIZE[node.size || 'lg'] || '22px',
              fontWeight: 700,
              color: node.tone && node.tone !== 'neutral' ? tone.fg : 'var(--bih-text)',
              lineHeight: 1.2,
            }}
          >
            {formatted}
          </span>
        </div>
      );
    }

    case 'progress': {
      const numVal = Number(node.field ? row[node.field] : 0) || 0;
      const target = Number(node.target_value || 100) || 100;
      const ratio = Math.max(0, Math.min(1, numVal / target));
      const pctText = `${(ratio * 100).toFixed(1)}%`;
      return (
        <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: '4px', width: '100%', ...colStyle }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: 'var(--bih-text-muted)' }}>
            <span>{node.label || node.field}</span>
            <strong className="tabular" style={{ color: tone.fg }}>{pctText}</strong>
          </div>
          <div
            style={{
              height: '8px',
              borderRadius: '999px',
              background: 'var(--bih-surface-muted)',
              overflow: 'hidden',
              border: '1px solid var(--bih-border)',
            }}
          >
            <div
              style={{
                width: `${ratio * 100}%`,
                height: '100%',
                borderRadius: '999px',
                background: node.tone && node.tone !== 'neutral' ? tone.fg : 'var(--bih-accent)',
                transition: 'width 0.25s ease',
              }}
            />
          </div>
        </div>
      );
    }

    case 'text': {
      const content = node.template
        ? interpolateRowTemplate(node.template, row)
        : node.field
          ? formatValue(row[node.field], node.format || 'text')
          : node.label || '';
      return (
        <div
          key={key}
          style={{
            fontSize: FONT_SIZE[node.size || 'sm'] || '13px',
            color: node.tone && node.tone !== 'neutral' ? tone.fg : 'var(--bih-text-muted)',
            lineHeight: 1.55,
            ...colStyle,
          }}
        >
          {content}
        </div>
      );
    }

    case 'divider':
      return <hr key={key} style={{ border: 0, borderTop: '1px solid var(--bih-border)', margin: '4px 0', width: '100%', ...colStyle }} />;

    case 'chart': {
      const syntheticWidget: WidgetSpec = {
        id: `${key}_chart`,
        type: 'echarts_custom',
        title: node.label || '',
        option: node.option || {},
        height: 240,
      };
      return (
        <div key={key} style={{ width: '100%', ...colStyle }}>
          <EChartsCustomBlock widget={syntheticWidget} theme={theme} />
        </div>
      );
    }

    case 'table': {
      const syntheticWidget: WidgetSpec = {
        id: `${key}_table`,
        type: 'data_table',
        title: node.label || '',
        columns: node.table_columns || [],
      };
      return (
        <div key={key} style={{ width: '100%', ...colStyle }}>
          <DataTableBlock widget={syntheticWidget} data={data} />
        </div>
      );
    }

    default:
      return null;
  }
}

export function CustomComponentBlock({ widget, data, theme, customComponents }: CustomComponentBlockProps) {
  const compId = String(widget.component_id || '');
  const spec = customComponents?.[compId];

  if (!spec) {
    return (
      <div style={{ padding: '12px', fontSize: '12.5px', color: 'var(--bih-text-muted)' }}>
        未找到自定义组件定义：<code>{compId || '(空)'}</code>（请在右侧「BI 模板与组件库」或通过 Harness 注册）
      </div>
    );
  }

  const propsMap = (widget.props && typeof widget.props === 'object' ? (widget.props as Record<string, unknown>) : {}) || {};
  const firstRow = { ...propsMap, ...(data?.rows?.[0] || {}) };

  return (
    <div className="bih-custom-comp-root" data-component-id={spec.id}>
      {renderNode(spec.layout, firstRow, data, theme, spec.id)}
    </div>
  );
}
