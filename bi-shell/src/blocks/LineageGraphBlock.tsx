import type { LineageGraphData, LineageNode, WidgetQueryResult, WidgetSpec } from '../types';

const LAYER_ORDER: Record<string, number> = {
  raw_table: 0,
  stg_view: 1,
  int_view: 2,
  view: 2,
  mart_view: 3,
};

const LAYER_TITLES: Record<number, string> = {
  0: 'Raw 明细层',
  1: 'Staging 清洗层',
  2: 'Int 关联宽表层',
  3: 'Mart 展示层',
};

export function LineageGraphBlock({
  widget,
  data,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
}) {
  const lineage: LineageGraphData =
    data?.lineage || {
      nodes: (widget.nodes as LineageNode[]) || [],
      edges: (widget.edges as LineageGraphData['edges']) || [],
    };

  if (!lineage.nodes.length) {
    return (
      <div style={{ padding: '20px', color: 'var(--bih-text-muted)', fontSize: '13px' }}>
        尚未检测到表或视图血缘，请先执行 `data ingest` 与 `audit discover`。
      </div>
    );
  }

  // Group nodes into columns by architectural layer
  const columns = new Map<number, LineageNode[]>();
  for (const n of lineage.nodes) {
    const colIdx = LAYER_ORDER[n.kind] ?? 1;
    if (!columns.has(colIdx)) columns.set(colIdx, []);
    columns.get(colIdx)!.push(n);
  }

  const activeCols = Array.from(columns.keys()).sort((a, b) => a - b);
  const colWidth = 270;
  const nodeW = 215;
  const nodeH = 66;
  const rowGap = 24;
  const maxRows = Math.max(...activeCols.map((c) => columns.get(c)!.length), 1);

  const svgW = Math.max(680, activeCols.length * colWidth + 60);
  const svgH = Math.max(240, maxRows * (nodeH + rowGap) + 74);

  const posMap = new Map<string, { x: number; y: number; colIdx: number }>();
  activeCols.forEach((layerIdx, colPos) => {
    const nodes = columns.get(layerIdx)!;
    nodes.forEach((n, rowIdx) => {
      const x = 30 + colPos * colWidth;
      const y = 50 + rowIdx * (nodeH + rowGap);
      posMap.set(n.id, { x, y, colIdx: colPos });
    });
  });

  const discoveryEdges = lineage.edges.filter((e) => e.kind === 'discovered_relation');
  const derivationEdges = lineage.edges.filter((e) => e.kind === 'derivation');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div className="lineage-canvas">
        <svg
          viewBox={`0 0 ${svgW} ${svgH}`}
          style={{ width: '100%', minWidth: `${Math.min(svgW, 640)}px`, height: 'auto', display: 'block' }}
          role="img"
          aria-label="表关系与视图血缘图谱"
        >
          <defs>
            <marker id="arrow-derive" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--bih-accent)" />
            </marker>
            <marker id="arrow-rel" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--bih-warning)" />
            </marker>
          </defs>

          {/* Column headers */}
          {activeCols.map((layerIdx, colPos) => (
            <text
              key={layerIdx}
              x={30 + colPos * colWidth + nodeW / 2}
              y={24}
              textAnchor="middle"
              fill="var(--bih-text-muted)"
              fontSize="12"
              fontWeight="700"
            >
              {LAYER_TITLES[layerIdx] || 'Views'}
            </text>
          ))}

          {/* Derivation edges */}
          {derivationEdges.map((e) => {
            const s = posMap.get(e.source);
            const t = posMap.get(e.target);
            if (!s || !t) return null;
            const x1 = s.x + nodeW;
            const y1 = s.y + nodeH / 2;
            const x2 = t.x;
            const y2 = t.y + nodeH / 2;
            const mx = (x1 + x2) / 2;
            return (
              <g key={e.id}>
                <path
                  d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                  fill="none"
                  stroke="var(--bih-accent)"
                  strokeWidth="1.8"
                  strokeOpacity="0.72"
                  markerEnd="url(#arrow-derive)"
                />
              </g>
            );
          })}

          {/* Same-layer discovered relationship arcs */}
          {discoveryEdges.map((e, idx) => {
            const s = posMap.get(e.source);
            const t = posMap.get(e.target);
            if (!s || !t) return null;
            const sameCol = s.colIdx === t.colIdx;
            const stroke = e.requires_pre_aggregation ? 'var(--bih-negative)' : 'var(--bih-warning)';
            if (sameCol) {
              const x = s.x + nodeW;
              const y1 = s.y + nodeH / 2;
              const y2 = t.y + nodeH / 2;
              const bend = 26 + (idx % 3) * 18;
              return (
                <path
                  key={e.id}
                  d={`M ${x} ${y1} C ${x + bend} ${y1}, ${x + bend} ${y2}, ${x} ${y2}`}
                  fill="none"
                  stroke={stroke}
                  strokeWidth="1.8"
                  strokeDasharray="5 3"
                  markerEnd="url(#arrow-rel)"
                />
              );
            }
            const x1 = s.x + nodeW;
            const y1 = s.y + nodeH / 2;
            const x2 = t.x;
            const y2 = t.y + nodeH / 2;
            return (
              <line
                key={e.id}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke={stroke}
                strokeWidth="1.8"
                strokeDasharray="5 3"
                markerEnd="url(#arrow-rel)"
              />
            );
          })}

          {/* Nodes */}
          {lineage.nodes.map((n) => {
            const pos = posMap.get(n.id);
            if (!pos) return null;
            const isMart = n.kind === 'mart_view';
            const isRaw = n.kind === 'raw_table';
            const fill = isMart ? 'var(--bih-accent)' : 'var(--bih-surface)';
            const textFill = isMart ? '#ffffff' : 'var(--bih-text)';
            const subFill = isMart ? 'rgba(255,255,255,0.82)' : 'var(--bih-text-muted)';
            const stroke = isRaw ? 'var(--bih-warning-border)' : 'var(--bih-accent)';
            return (
              <g key={n.id} transform={`translate(${pos.x}, ${pos.y})`}>
                <rect width={nodeW} height={nodeH} rx="10" fill={fill} stroke={stroke} strokeWidth="1.5" />
                <text x="12" y="24" fill={textFill} fontSize="13" fontWeight="700">
                  {n.label}
                </text>
                <text x="12" y="43" fill={subFill} fontSize="11">
                  {n.kind}
                  {n.row_count !== undefined ? ` · ${n.row_count.toLocaleString('zh-CN')} 行` : ''}
                </text>
                {n.grain && n.grain.length > 0 && (
                  <text x="12" y="57" fill={subFill} fontSize="10.5">
                    grain: {n.grain.join(', ')}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Explicit relation legend table for cardinality, match rates & fan-out warnings */}
      {discoveryEdges.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          {discoveryEdges.map((e) => (
            <span
              key={e.id}
              className={`bih-pill tabular ${e.requires_pre_aggregation ? 'bih-pill-phase1' : 'bih-pill-neutral'}`}
            >
              <strong>
                {e.source} ↔ {e.target}
              </strong>
              <span>({e.join_key})</span>
              <span>· {e.cardinality}</span>
              {e.left_match_rate !== undefined && e.right_match_rate !== undefined && (
                <span>
                  · 匹配 {(e.left_match_rate * 100).toFixed(1)}% / {(e.right_match_rate * 100).toFixed(1)}%
                </span>
              )}
              {e.fan_out_ratio !== undefined && <span>· 膨胀 {e.fan_out_ratio.toFixed(2)}x</span>}
              {e.requires_pre_aggregation && <span>· 需预聚合防膨胀</span>}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
