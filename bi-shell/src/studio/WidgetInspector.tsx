import { Checkbox } from '@crackrammer/prism-design-react';
import { cardPath, hasMinimumPadding, isContainer } from '../components/CardNodes';
import { Select as UiSelect } from '../components/ui';
import { useEffect, useRef, useState } from 'react';
import { confirmAction } from '../platform/bridge';
import type { GlobalFilterSpec, WidgetSpec, QuerySpec, MeasureSpec, StaticFilterSpec } from '../types';
import { useCanvas, request, path, saveWidget, editTree, insertWidget, setCanvas } from './canvasStore';
import { NativeDialog } from './NativeDialog';

const names: Record<string, string> = {
  card: '卡片',
  layout: '布局',
  image: '图片',
  text: '文本',
  badge: '标记',
  divider: '分隔线',
  button: '按钮',
  input: '输入框',
  html: 'HTML',
  kpi_strip: '指标卡',
  trend_dual_axis: '双轴趋势',
  stacked_breakdown: '堆叠图',
  horizontal_bar: '横向条形图',
  data_table: '数据表',
  metric_flow: '指标流',
  tree_matrix_table: '树形矩阵',
  funnel_conversion: '转化漏斗',
  cohort_heatmap: '留存热力图',
  segment_matrix: '分群矩阵',
  distribution_hist: '分布直方图',
  reconcile_diff_card: '对账差异',
  lineage_graph: '血缘图',
  insight_markdown: '文字洞察',
  control_bar: '筛选条',
  echarts_custom: 'ECharts',
  custom_component: '自定义组件',
};
const cardChoices: Record<string, string> = {
  grid: '十二列网格',
  flex: '弹性横排',
  stack: '纵向堆叠',
  tabs: '选项卡',
  fold: '折叠',
  cover: '裁切铺满',
  contain: '完整显示',
  fill: '拉伸',
  navigate: '跳转到卡片',
  download: '下载数据',
  reset: '重置筛选',
  text: '文本',
  number: '数字',
  date: '日期',
  select: '下拉选择',
  switch: '开关',
  none: '无',
  soft: '浅阴影',
  raised: '深阴影',
  start: '起始',
  center: '居中',
  end: '末尾',
  stretch: '拉伸',
};
const labels: Record<string, string> = {
  layout: '排列方式',
  show_title: '显示标题',
  default_open: '默认展开',
  hide_header: '隐藏分区标题栏',
  src: '图片',
  alt: '替代文本',
  fit: '填充方式',
  text: '文本内容',
  html: 'HTML 内容',
  action: '按钮动作',
  target_widget_id: '目标卡片',
  input_type: '控件类型',
  filter_id: '筛选参数 ID',
  options: '选项',
  placeholder: '占位文字',
  show_total_in_x: '横轴显示总量',
  total_unit: '总量单位',
  footer_note: '脚注',
  y_format: '纵轴格式',
  tabs: '选项卡',
  value_mode: '数值模式',
  max_items: '显示数量',
  entity_label: '实体名称',
  unit_note: '单位说明',
  desc_template: '说明模板',
  percentiles: '百分位',
  root_causes: '差异归因',
  sample_widget_id: '样例组件',
  nodes: '节点',
  edges: '连线',
  searchable_label: '搜索',
  highlight_rule: '高亮规则',
  template: '内容模板',
  lineage_refs: '血缘引用',
  data_bindings: '数据绑定',
  download_widget_id: '下载数据来源',
  x_field: '横轴',
  y_field: '纵轴',
  series_field: '分组',
  label_field: '标签',
  value_field: '数值',
  stage_field: '阶段',
  rate_field: '转化率',
  col_field: '列',
  row_field: '行',
  category_field: '类别',
  size_field: '大小',
  bucket_field: '分桶',
  count_field: '数量',
  desc_field: '说明',
  percent_field: '百分比',
  full_label_field: '完整标签',
  tab_field: '选项卡',
  items: '指标',
  steps: '步骤',
  left_series: '左轴系列',
  right_series: '右轴系列',
  columns: '表格列',
  value_fields: '数值系列',
  variant: '样式',
  show_bar_labels: '显示标签',
  sort_desc: '降序',
  left_y_format: '左轴格式',
  right_y_format: '右轴格式',
  bare: '隐藏边框',
  chart_mode: '图形',
  left_axis_name: '左轴名称',
  right_axis_name: '右轴名称',
  searchable: '支持搜索',
  page_size: '每页行数',
  value_format: '数值格式',
  unit: '单位',
  markdown: '洞察正文',
  label_mode: '标签格式',
  x_label: '横轴名称',
  y_label: '纵轴名称',
  badge: '徽标',
  source: '血缘来源',
  slot: '引用槽位',
  download_filename: '下载文件名',
  reference_lines: '参考线',
  controls: '筛选控件',
  option: 'ECharts 配置',
  props: '实例属性',
  component_id: '组件 ID',
  default_expanded: '默认展开',
  headline_template: '标题模板',
  footer_template: '脚注模板',
  title: '标题',
  subtitle: '副标题',
  org_badge: '组织标识',
  data_range: '数据周期说明',
  caliber_note: '口径说明',
  caliber_badge: '口径标记',
  section: '分区编号',
  section_title: '分区标题',
  span: '宽度（列）',
  height: '图表高度',
  fold_group: '折叠组',
  format: '格式',
  label: '显示名称',
  field: '字段',
  name: '名称',
  chart_type: '图形',
  color_idx: '色板序号',
  featured: '重点展示',
  align: '对齐方式',
  tone: '色调',
  left_label: '左侧名称',
  right_label: '右侧名称',
  left_value: '左值',
  right_value: '右值',
  diff_value: '差值',
  diff_pct: '差异率',
  status: '状态',
};
type Schema = {
  default?: unknown;
  type?: string;
  enum?: string[];
  anyOf?: Schema[];
  items?: Schema;
  minimum?: number;
  maximum?: number;
};
type SchemaResult = { json_schema: { properties: Record<string, Schema> }; minimal_example: WidgetSpec };
type Pick = (w: WidgetSpec) => void;
const listKeys = ['items', 'steps', 'left_series', 'right_series', 'columns', 'value_fields'];
function newFilter(): GlobalFilterSpec {
  return { id: `filter_${Date.now()}`, label: '筛选', type: 'select', options: [{ label: '全部', value: 'ALL' }] };
}
// Examples document business semantics, not user data. Never publish the sample
// SQL, field mappings, targets or figures when creating or converting a block.
export function emptyWidget(kind: string, example: WidgetSpec, componentId?: string): WidgetSpec {
  const spec: WidgetSpec = { type: kind, id: '', title: names[kind], span: example.span || 12 };
  for (const key of Object.keys(example)) {
    if (key.endsWith('_field')) spec[key] = '';
    if (listKeys.includes(key) && Array.isArray(example[key])) spec[key] = [];
  }
  if (kind === 'button') spec.action = 'reset';
  if (kind === 'layout') Object.assign(spec, { layout: 'stack', show_title: false });
  if (kind === 'html') spec.html = '<p>HTML</p>';
  if (kind === 'insight_markdown') spec.markdown = '在属性中编辑正文';
  if (kind === 'custom_component') spec.component_id = componentId;
  if (kind === 'stacked_breakdown') spec.value_fields = [];
  if (kind === 'tree_matrix_table') spec.unit_note = '';
  if (kind === 'reconcile_diff_card')
    Object.assign(spec, {
      left_value: 0,
      right_value: 0,
      diff_value: 0,
      diff_pct: 0,
      left_label: '口径 A',
      right_label: '口径 B',
      status: 'warning',
      subtitle: '待填写对账数据',
    });
  if (kind === 'control_bar') spec.controls = [newFilter()];
  if (kind === 'echarts_custom')
    spec.option = { xAxis: { type: 'category', data: [] }, yAxis: { type: 'value' }, series: [] };
  return spec;
}
export function AddWidget({
  open,
  close,
  select,
  componentIds,
  parentId,
}: {
  parentId?: string;
  open: boolean;
  close: () => void;
  select: Pick;
  componentIds: string[];
}) {
  const [kind, choose] = useState('data_table');
  const [parent, setParent] = useState(parentId || '');
  const containers = useCanvas((s) => s.page)?.widgets.filter(isContainer) || [];
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [custom, setCustom] = useState('');
  const pid = useCanvas((s) => s.pid);
  const documentId = useCanvas((s) => s.documentId);
  async function add() {
    setBusy(true);
    setError('');
    try {
      const { minimal_example: example } = await request<SchemaResult>(`/api/schemas/${kind}`);
      if (useCanvas.getState().pid !== pid || useCanvas.getState().documentId !== documentId) return;
      const spec = emptyWidget(kind, example, custom || componentIds[0]);
      if (parent) spec.parent_id = parent;
      spec.section =
        useCanvas.getState().byId[parent]?.section ||
        useCanvas
          .getState()
          .page?.widgets.filter((w) => !w.parent_id && !w.hero_card)
          .at(-1)?.section ||
        '00';
      spec.title = title.trim() || names[kind];
      const w = await insertWidget(spec);
      if (w) {
        select(w);
        close();
        setTitle('');
      } else setError(useCanvas.getState().notice);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <NativeDialog
      open={open}
      onClose={close}
      title="添加组件"
      footer={
        <button
          className="cdx-btn cdx-btn-dark"
          disabled={busy || (kind === 'custom_component' && !componentIds.length)}
          onClick={() => void add()}
        >
          添加并配置
        </button>
      }
    >
      <div className="st-kinds">
        {Object.entries(names).map(([k, n]) => (
          <button key={k} aria-pressed={kind === k} onClick={() => choose(k)}>
            {n}
          </button>
        ))}
      </div>
      <label className="prop">
        标题
        <input value={title} placeholder={names[kind]} onChange={(e) => setTitle(e.target.value)} />
      </label>
      {containers.length > 0 && (
        <label className="prop">
          所属容器
          <UiSelect value={parent} onChange={(e) => setParent(e.target.value)}>
            <option value="">顶层</option>
            {containers.map((w) => (
              <option value={w.id} key={w.id}>
                {w.title} · {w.id}
              </option>
            ))}
          </UiSelect>
        </label>
      )}
      {kind === 'custom_component' && (
        <label className="prop">
          {componentIds.length ? '组件库' : '请先注册自定义组件'}
          <UiSelect value={custom} onChange={(e) => setCustom(e.target.value)}>
            {componentIds.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </UiSelect>
        </label>
      )}
      {error && <p role="alert">{error}</p>}
    </NativeDialog>
  );
}

function Text({
  value,
  save,
  multiline = false,
  json = false,
  number = false,
  min,
  max,
}: {
  value: unknown;
  save: (v: any) => void;
  multiline?: boolean;
  json?: boolean;
  number?: boolean;
  min?: number;
  max?: number;
}) {
  const original = json ? JSON.stringify(value ?? null, null, 2) : String(value ?? '');
  const [text, set] = useState(original);
  const [err, error] = useState('');
  const fieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const composing = useRef(false);
  const pending = useRef(false);
  const latestText = useRef(original);
  latestText.current = text;
  useEffect(() => {
    const focused = fieldRef.current && document.activeElement === fieldRef.current;
    if (!pending.current || !focused) {
      clearTimeout(timer.current);
      pending.current = false;
      set(original);
      error('');
    }
  }, [original]);
  function flush(v: string) {
    clearTimeout(timer.current);
    if (!pending.current || composing.current) return;
    try {
      const parsed = json ? JSON.parse(v) : number ? (v.trim() ? Number(v) : null) : v;
      if (
        number &&
        parsed !== null &&
        (!Number.isFinite(parsed) || parsed < (min ?? -Infinity) || parsed > (max ?? Infinity))
      )
        throw Error('数值超出范围');
      pending.current = false;
      error('');
      save(parsed);
    } catch {
      error(json ? '请检查 JSON 格式' : '数值超出范围');
    }
  }
  const flushRef = useRef(flush);
  flushRef.current = flush;
  const props = {
    ref: fieldRef,
    value: text,
    'aria-invalid': !!err,
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: (e: React.CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      composing.current = false;
      change(e.currentTarget.value);
    },
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(e.target.value),
    onBlur: () => flush(text),
  };
  function change(v: string) {
    set(v);
    latestText.current = v;
    pending.current = true;
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => flushRef.current(v), 300);
  }
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (pending.current && !composing.current) flushRef.current(latestText.current);
    },
    [],
  );
  return (
    <>
      {json || multiline ? (
        <textarea {...props} rows={json ? 7 : 5} spellCheck={false} />
      ) : (
        <input {...props} type={number ? 'number' : 'text'} min={min} max={max} />
      )}
      {err && <small role="alert">{err}</small>}
    </>
  );
}
function Select({
  value,
  options,
  change,
  translate = false,
  placeholder = '请选择',
}: {
  value: unknown;
  options: string[];
  translate?: boolean;
  change: (s: string) => void;
  placeholder?: string;
}) {
  const values = Array.from(new Set([...(value ? [String(value)] : []), ...options]));
  return (
    <UiSelect
      searchable={values.length > 10}
      value={String(value ?? '')}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const v = e.dataTransfer.getData('text/plain');
        if (values.includes(v)) change(v);
      }}
      onChange={(e) => change(e.target.value)}
    >
      <option value="">{placeholder}</option>
      {values.map((o) => (
        <option key={o} value={o}>
          {translate ? cardChoices[o] || o : o}
        </option>
      ))}
    </UiSelect>
  );
}
type Line = { axis?: 'left' | 'right'; value: number; label?: string };
function LineEditor({ lines, save }: { lines: Line[]; save: (lines: Line[]) => void }) {
  return (
    <div className="prop">
      参考线
      {lines.map((line, i) => {
        const change = (p: Partial<Line>) => save(lines.map((v, n) => (i === n ? { ...v, ...p } : v)));
        return (
          <div className="prop-group" key={i}>
            <div className="st-inline">
              <UiSelect value={line.axis || 'left'} onChange={(e) => change({ axis: e.target.value as Line['axis'] })}>
                <option value="left">左轴</option>
                <option value="right">右轴</option>
              </UiSelect>
              <button onClick={() => save(lines.filter((_, n) => n !== i))}>移除</button>
            </div>
            <label>
              名称
              <Text value={line.label} save={(label) => change({ label })} />
            </label>
            <label>
              数值
              <Text number value={line.value} save={(value) => change({ value })} />
            </label>
          </div>
        );
      })}
      <button className="cdx-btn" onClick={() => save([...lines, { value: 0, label: '目标' }])}>
        ＋ 添加参考线
      </button>
    </div>
  );
}
function ControlEditor({ controls, save }: { controls: GlobalFilterSpec[]; save: (v: GlobalFilterSpec[]) => void }) {
  return (
    <div className="prop">
      筛选控件
      {controls.map((c, i) => {
        const change = (p: Partial<GlobalFilterSpec>) => save(controls.map((v, n) => (i === n ? { ...v, ...p } : v)));
        return (
          <div className="prop-group" key={i}>
            <div className="st-inline">
              <b>{c.label}</b>
              <button onClick={() => save(controls.filter((_, n) => i !== n))}>移除</button>
            </div>
            <label>
              名称
              <Text value={c.label} save={(label) => change({ label })} />
            </label>
            <label>
              筛选 ID
              <Text value={c.id} save={(id) => change({ id })} />
            </label>
            <label>
              类型
              <UiSelect
                value={c.type}
                onChange={(e) => change({ type: e.target.value as GlobalFilterSpec['type'], default: null })}
              >
                <option value="select">单选</option>
                <option value="multi_select">多选</option>
                <option value="toggle">切换</option>
                <option value="date_range">日期范围</option>
              </UiSelect>
            </label>
            {c.type === 'select' && (
              <label>
                展示
                <UiSelect
                  value={c.display || 'auto'}
                  onChange={(e) => change({ display: e.target.value as GlobalFilterSpec['display'] })}
                >
                  <option value="auto">自动</option>
                  <option value="pills">按钮</option>
                  <option value="dropdown">下拉</option>
                </UiSelect>
              </label>
            )}
            {c.type !== 'date_range' && (
              <>
                {(c.options || []).map((o, j) => {
                  const set = (p: Partial<typeof o>) =>
                    change({ options: c.options!.map((x, k) => (j === k ? { ...x, ...p } : x)) });
                  return (
                    <div className="st-inline" key={j}>
                      <Text value={o.label} save={(label) => set({ label })} />
                      <Text value={o.value} number={typeof o.value === 'number'} save={(value) => set({ value })} />
                      <button
                        title="删除选项"
                        onClick={() => change({ options: c.options!.filter((_, k) => j !== k) })}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
                <button
                  onClick={() =>
                    change({
                      options: [
                        ...(c.options || []),
                        { label: '新选项', value: `option_${(c.options?.length || 0) + 1}` },
                      ],
                    })
                  }
                >
                  ＋ 选项（名称 / 值）
                </button>
              </>
            )}
            {c.type === 'select' || c.type === 'toggle' ? (
              <label>
                默认值
                <UiSelect
                  value={String(c.default ?? '')}
                  onChange={(e) =>
                    change({ default: c.options?.find((o) => String(o.value) === e.target.value)?.value ?? null })
                  }
                >
                  <option value="">不筛选</option>
                  {c.options?.map((o) => (
                    <option key={String(o.value)} value={String(o.value)}>
                      {o.label}
                    </option>
                  ))}
                </UiSelect>
              </label>
            ) : (
              <>
                默认值（JSON）
                <Text value={c.default} json save={(v) => change({ default: v })} />
              </>
            )}
          </div>
        );
      })}
      <button className="cdx-btn" onClick={() => save([...controls, newFilter()])}>
        ＋ 添加控件
      </button>
    </div>
  );
}
function QueryEditor({
  q,
  update,
  fields,
  results,
  relations,
}: {
  q?: QuerySpec | null;
  update: (q: QuerySpec | null) => void;
  fields: string[];
  results: string[];
  relations: string[];
}) {
  const measures = q?.measures || [],
    dimensions = q?.dimensions || [],
    filters = q?.filters || [];
  function set(p: Partial<QuerySpec>) {
    if (q) update({ ...q, ...p });
  }
  function measure(i: number, p: Partial<MeasureSpec>) {
    set({ measures: measures.map((m, n) => (n === i ? { ...m, ...p } : m)) });
  }
  function filter(i: number, p: Partial<StaticFilterSpec>) {
    set({ filters: filters.map((m, n) => (n === i ? { ...m, ...p } : m)) });
  }
  return (
    <>
      <label className="prop">
        数据源
        <Select
          options={relations}
          value={q?.view}
          placeholder="无 · 静态内容"
          change={(view) => update(view ? (q ? { ...q, view } : { view, limit: 500 }) : null)}
        />
      </label>
      {q &&
        (q.sql_query ? (
          <>
            <p>自定义 SQL · 下方仅映射结果列，不改写原查询。</p>
            <details>
              <summary>查看 / 编辑 SQL</summary>
              <Text value={q.sql_query} multiline save={(sql_query) => set({ sql_query })} />
            </details>
          </>
        ) : (
          <>
            <div className="prop">
              维度
              <div className="st-fields">
                {dimensions.map((d) => (
                  <button key={d} onClick={() => set({ dimensions: dimensions.filter((f) => f !== d) })}>
                    {d} ×
                  </button>
                ))}
              </div>
              <Select
                value=""
                options={fields.filter((f) => !dimensions.includes(f))}
                placeholder="＋ 添加维度"
                change={(d) => d && set({ dimensions: [...dimensions, d], columns: [] })}
              />
            </div>
            {measures.map((m, i) => (
              <div className="prop-group" key={i}>
                <div className="st-inline">
                  <b>度量 {i + 1}</b>
                  <button onClick={() => set({ measures: measures.filter((_, n) => n !== i) })}>移除</button>
                </div>
                <label>
                  聚合方式
                  <Select
                    value={m.op}
                    options={['sum', 'count', 'count_distinct', 'avg', 'max', 'min', 'ratio', 'expr']}
                    change={(op) => {
                      if (op === 'ratio') measure(i, { op, numerator: 'COUNT(*)', denominator: 'COUNT(*)' });
                      else if (op === 'expr') measure(i, { op, expr: 'COUNT(*)' });
                      else
                        measure(i, {
                          op: op as MeasureSpec['op'],
                          column: fields.includes(m.column || '') ? m.column : fields[0],
                        });
                    }}
                  />
                </label>
                {m.op === 'expr' ? (
                  <label>
                    表达式
                    <Text value={m.expr} save={(expr) => measure(i, { expr })} />
                  </label>
                ) : m.op === 'ratio' ? (
                  <>
                    <label>
                      分子
                      <Text value={m.numerator} save={(numerator) => measure(i, { numerator })} />
                    </label>
                    <label>
                      分母
                      <Text value={m.denominator} save={(denominator) => measure(i, { denominator })} />
                    </label>
                  </>
                ) : (
                  <label>
                    字段
                    <Select
                      value={m.column}
                      options={m.op === 'count' ? ['*', ...fields] : fields}
                      change={(column) => measure(i, { column })}
                    />
                  </label>
                )}
                <label>
                  别名
                  <Text value={m.alias} save={(alias) => measure(i, { alias })} />
                </label>
              </div>
            ))}
            <button
              className="cdx-btn"
              onClick={() =>
                set({
                  columns: [],
                  measures: [...measures, { alias: `count_${measures.length + 1}`, op: 'count', column: '*' }],
                })
              }
            >
              ＋ 添加度量
            </button>
            {!dimensions.length && !measures.length && (
              <div className="prop">
                明细列（空为全部）
                <div className="st-fields">
                  {fields.map((f) => (
                    <button
                      key={f}
                      aria-pressed={q.columns?.includes(f) || false}
                      onClick={() =>
                        set({
                          columns: q.columns?.includes(f)
                            ? q.columns.filter((v) => v !== f)
                            : [...(q.columns || []), f],
                        })
                      }
                    >
                      {f}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <label className="prop">
              排序
              <Select
                value={q.sort?.[0]?.field}
                options={results}
                placeholder="不排序"
                change={(field) =>
                  set({
                    sort: field
                      ? [{ field, direction: q.sort?.[0]?.direction || 'desc' }, ...(q.sort?.slice(1) || [])]
                      : [],
                  })
                }
              />
            </label>
            {q.sort?.[0] && (
              <Select
                value={q.sort[0].direction}
                options={['asc', 'desc']}
                change={(d) => set({ sort: [{ ...q.sort![0], direction: d as 'asc' | 'desc' }, ...q.sort!.slice(1)] })}
              />
            )}
            <label className="prop">
              行数上限
              <Text number min={1} value={q.limit} save={(limit) => set({ limit })} />
            </label>
            {filters.map((f, i) => (
              <div className="prop-group" key={i}>
                <div className="st-inline">
                  <b>条件 {i + 1}</b>
                  <button onClick={() => set({ filters: filters.filter((_, n) => n !== i) })}>移除</button>
                </div>
                <Select value={f.column} options={fields} change={(column) => filter(i, { column })} />
                <Select
                  value={f.op}
                  options={['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_null', 'is_not_null', 'in', 'not_in', 'between']}
                  change={(op) =>
                    filter(i, { op, ...(['in', 'not_in', 'between'].includes(op) ? { value: [0, 1] } : {}) })
                  }
                />
                {!f.op.includes('null') && (
                  <Text value={f.value} json={Array.isArray(f.value)} save={(value) => filter(i, { value })} />
                )}
              </div>
            ))}
            <button
              className="cdx-btn"
              disabled={!fields.length}
              onClick={() => set({ filters: [...filters, { column: fields[0], op: 'is_not_null' }] })}
            >
              ＋ 添加筛选
            </button>
          </>
        ))}{' '}
    </>
  );
}

export function WidgetInspector({
  relations,
  reference,
  componentIds,
}: {
  relations: string[];
  reference: Pick;
  componentIds: string[];
}) {
  const w = useCanvas((s) => (s.selected ? s.byId[s.selected] : undefined));
  return w ? (
    <Inspector
      key={w.id + ':' + w.type}
      componentIds={componentIds}
      w={w}
      relations={relations}
      reference={reference}
    />
  ) : (
    <div className="st-empty">
      <b>选择一个组件</b>
      <p>点击画布上的「属性」，配置数据、样式与交互。</p>
    </div>
  );
}
function Inspector({
  w,
  relations,
  reference,
  componentIds,
}: {
  w: WidgetSpec;
  relations: string[];
  reference: Pick;
  componentIds: string[];
}) {
  const [tab, choose] = useState(
    w.hero_card ? '样式' : w.type === 'control_bar' ? '交互' : isContainer(w) ? '布局' : '数据',
  );
  const [schema, setSchema] = useState<Record<string, Schema>>({});
  const [fields, setFields] = useState<string[]>([]);
  const pid = useCanvas((s) => s.pid);
  const documentId = useCanvas((s) => s.documentId);
  const rev = useCanvas((s) => s.revisions[w.id]);
  const result = useCanvas((s) => s.results[w.id]);
  const page = useCanvas((s) => s.page)!;
  const cols = result?.columns || Object.keys(result?.rows?.[0] || {});
  const q = w.query;
  const [dragged, drag] = useState('');
  const imagePicker = useRef<HTMLInputElement>(null);
  const failure = (e: unknown) => setCanvas({ notice: String(e) });
  useEffect(() => {
    if (w.hero_card) return;
    let current = true;
    request<SchemaResult>(`/api/schemas/${w.type}`)
      .then((s) => {
        if (current) setSchema(s.json_schema.properties);
      })
      .catch(failure);
    return () => {
      current = false;
    };
  }, [w.type, w.hero_card]);
  useEffect(() => {
    let current = true;
    setFields([]);
    if (q?.view)
      request<{ columns: { name: string }[] }>(
        `${path(pid, documentId)}/relations/${encodeURIComponent(q.view)}/schema`,
      )
        .then((r) => {
          if (current) setFields(r.columns.map((c) => c.name));
        })
        .catch(failure);
    return () => {
      current = false;
    };
  }, [pid, documentId, q?.view]);
  const change = (k: string, v: unknown) => {
    const state = useCanvas.getState();
    if (pid !== state.pid || documentId !== state.documentId) return;
    const latest = state.byId[w.id];
    // A debounce for field B may span acknowledgment of field A. Only rebase
    // when the specific field being edited has not changed in the meantime.
    if (latest && JSON.stringify(latest[k]) === JSON.stringify(w[k]))
      void saveWidget(latest, { [k]: v }, false, state.revisions[w.id]);
    else void saveWidget(w, { [k]: v }, false, rev);
  };
  const controls = [
    ...page.widgets.filter((c) => c.type === 'input').map((c) => ({ id: String(c.filter_id || c.id), label: c.title })),
    ...(page.global_filters || []),
    ...Object.values(page.section_controls || {}).flat(),
    ...page.widgets.flatMap((v) => (v.controls as { id: string; label: string }[]) || []),
  ];
  function field(k: string) {
    const raw = schema[k] || {};
    const def = raw.anyOf?.find((v) => v.type !== 'null') || raw;
    const val = w[k] ?? raw.default;
    const save = (v: unknown) => change(k, v);
    if (k === 'src')
      return (
        <div className="prop" key={k}>
          图片来源
          <button type="button" className="cdx-btn" onClick={() => imagePicker.current?.click()}>
            {val ? '更换本地图片' : '选择本地图片'}
          </button>
          {val ? (
            <button type="button" className="cdx-btn" onClick={() => save('')}>
              移除图片
            </button>
          ) : null}
          <input
            hidden
            ref={imagePicker}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              e.target.value = '';
              const reader = new FileReader();
              reader.onload = () => save(reader.result);
              reader.onerror = () => failure('图片读取失败');
              reader.readAsDataURL(f);
            }}
          />
        </div>
      );
    if (k === 'target_widget_id')
      return (
        <label className="prop" key={k}>
          目标卡片
          <UiSelect value={String(val || '')} onChange={(e) => save(e.target.value)}>
            <option value="">选择卡片</option>
            {page.widgets
              .filter((c) => c.id !== w.id)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title} · {c.id}
                </option>
              ))}
          </UiSelect>
        </label>
      );
    const options = k === 'component_id' ? componentIds : def.enum;
    return (
      <label key={k} className="prop">
        {labels[k] || k}
        {options ? (
          <Select
            value={val}
            options={options}
            change={save}
            translate={['layout', 'input_type', 'fit', 'action'].includes(k)}
          />
        ) : def.type === 'boolean' ? (
          <Checkbox wrapLabel={false} checked={Boolean(val)} onChange={(e) => save(e.target.checked)} />
        ) : k.endsWith('_field') ? (
          <Select options={cols} value={val} change={save} />
        ) : (
          <Text
            value={val}
            save={save}
            min={def.minimum}
            max={def.maximum}
            number={['integer', 'number'].includes(def.type || '')}
            json={['object', 'array'].includes(def.type || '') || k === 'fold_group'}
            multiline={['markdown', 'text', 'html'].includes(k)}
          />
        )}
      </label>
    );
  }
  function mapping(k: string) {
    const arr = (w[k] as Record<string, unknown>[]) || [];
    const series = k.includes('series');
    const id = k === 'steps' ? 'value_field' : 'field';
    const name = k === 'steps' ? 'title' : series || k === 'value_fields' ? 'name' : 'label';
    const add = (f: string) => {
      if (f) change(k, [...arr, { [id]: f, [name]: f }]);
    };
    return (
      <div
        key={k}
        className="prop"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          if (dragged && e.target === e.currentTarget) add(dragged);
          drag('');
        }}
      >
        {labels[k]}
        {arr.map((item, i) => {
          function update(key: string, value: unknown) {
            change(
              k,
              arr.map((v, n) => (n === i ? { ...v, [key]: value } : v)),
            );
          }
          return (
            <div className="prop-group" key={i}>
              <div className="st-inline">
                <Select options={cols} value={item[id]} change={(v) => update(id, v)} />
                <button
                  title="移除字段"
                  onClick={() =>
                    change(
                      k,
                      arr.filter((_, n) => n !== i),
                    )
                  }
                >
                  ×
                </button>
              </div>
              <label>
                {labels[name]}
                <Text value={item[name]} save={(v) => update(name, v)} />
              </label>
              {series && (
                <>
                  <label>
                    图形
                    <Select
                      options={['bar', 'line']}
                      value={item.chart_type || (k === 'left_series' ? 'bar' : 'line')}
                      change={(v) => update('chart_type', v)}
                    />
                  </label>
                  <label>
                    色板序号
                    <Text number min={0} value={item.color_idx} save={(v) => update('color_idx', v)} />
                  </label>
                </>
              )}
              {['items', 'columns', 'steps'].includes(k) && (
                <label>
                  格式
                  <Select
                    options={
                      k === 'columns'
                        ? ['text', 'number', 'currency', 'percent', 'date', 'badge']
                        : ['currency', 'number', 'percent', 'integer', 'decimal']
                    }
                    value={item.format}
                    change={(v) => update('format', v)}
                  />
                </label>
              )}
            </div>
          );
        })}
        <Select value="" options={cols} placeholder="＋ 映射结果字段" change={add} />
      </div>
    );
  }
  async function convert(kind: string) {
    if (!kind || kind === w.type || !(await confirmAction('切换类型将重置图表专属属性，保留数据查询和位置。'))) return;
    const { minimal_example: sample } = await request<SchemaResult>(`/api/schemas/${kind}`);
    if (pid !== useCanvas.getState().pid) return;
    const converted: WidgetSpec = {
      ...emptyWidget(kind, sample, componentIds[0]),
      id: w.id,
      parent_id: w.parent_id,
      style: w.style,
      section: w.section,
      section_title: w.section_title,
      title: w.title,
      span: w.span,
      query: q,
      fold_group: w.fold_group,
      subhead: w.subhead,
    };
    if (w.rows && !q) converted.rows = w.rows;
    await saveWidget(w, converted, true, rev);
  }
  const contentKeys = [
    'text',
    'html',
    'src',
    'alt',
    'fit',
    'action',
    'target_widget_id',
    'input_type',
    'filter_id',
    'options',
    'placeholder',
  ];
  const box = {
    margin: '外边距',
    padding: '内边距',
    gap: w.hero_card ? '标题与日期间距' : '子项间距',
    radius: '圆角',
    min_height: '最小高度',
    max_width: '最大宽度',
    ...(!w.hero_card && { mobile_span: '窄屏列数' }),
  };
  const skip = [
    ...contentKeys,
    'parent_id',
    'style',
    'layout',
    'show_title',
    'default_open',
    'hide_header',
    'fold_group',
    'reference_lines',
    'id',
    'title',
    'type',
    'subtitle',
    'caliber_badge',
    'query',
    'section',
    'section_title',
    'span',
    'height',
    'download_filename',
    'controls',
    'rows',
  ];
  return (
    <div className="inspector">
      <div className="st-inline">
        <b>{w.title}</b>
        <button className="cdx-btn" onClick={() => reference(w)}>
          引用卡片
        </button>
      </div>
      <code>{w.id}</code>
      {w.hero_card ? (
        <p>固定页首 · 标题和副标题与看板信息同步。</p>
      ) : (
        <div className="st-segment">
          {['数据', '样式', '交互', '布局'].map((t) => (
            <button key={t} aria-pressed={t === tab} onClick={() => choose(t)}>
              {t}
            </button>
          ))}
        </div>
      )}
      <div className="prop-scroll" key={tab}>
        {tab === '数据' && (
          <>
            <label className="prop">
              组件类型
              <UiSelect value={w.type} onChange={(e) => void convert(e.target.value).catch(failure)}>
                {Object.entries(names).map(([k, n]) => (
                  <option key={k} value={k} disabled={k === 'custom_component' && !componentIds.length}>
                    {n}
                  </option>
                ))}
              </UiSelect>
            </label>
            {contentKeys.filter((k) => schema[k]).map(field)}
            {![
              'card',
              'layout',
              'text',
              'badge',
              'divider',
              'image',
              'button',
              'input',
              'echarts_custom',
              'control_bar',
              'reconcile_diff_card',
              'lineage_graph',
            ].includes(w.type) && (
              <QueryEditor
                q={q}
                relations={relations}
                results={cols}
                fields={fields}
                update={(v) => change('query', v)}
              />
            )}
            {cols.length > 0 && (
              <>
                <h4>结果字段 · 拖到下方映射</h4>
                <div className="st-fields">
                  {cols.map((c) => (
                    <span
                      key={c}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/plain', c);
                        drag(c);
                      }}
                      onDragEnd={() => drag('')}
                    >
                      {c}
                    </span>
                  ))}
                </div>
              </>
            )}
            {Object.keys(schema)
              .filter((k) => k.endsWith('_field'))
              .map(field)}
            {listKeys.filter((k) => schema[k]?.type === 'array').map(mapping)}
            {['rows', 'props', 'component_id', 'option', 'markdown']
              .filter((k) => schema[k] && (!q || k !== 'rows'))
              .map(field)}
            {result && (
              <details>
                <summary>查看结果 · {result.row_count ?? result.rows?.length ?? 0} 行</summary>
                <pre>{JSON.stringify(result.rows?.slice(0, 10), null, 2)}</pre>
                <pre>{result.compiled_sql}</pre>
              </details>
            )}
            <details>
              <summary>高级配置 · JSON</summary>
              <Text json value={w} save={(v) => void saveWidget(w, v, true, rev)} />
            </details>
          </>
        )}
        {tab === '样式' && (
          <>
            {(w.hero_card
              ? ['title', 'subtitle', 'org_badge', 'data_range', 'caliber_note']
              : ['title', 'subtitle', 'caliber_badge']
            ).map(field)}
            {Object.entries(box).map(([k, label]) => (
              <label key={k} className="prop">
                {label}
                <Text
                  number
                  min={
                    k === 'padding' && hasMinimumPadding(w)
                      ? 8
                      : ['mobile_span', 'max_width'].includes(k)
                        ? 1
                        : 0
                  }
                  max={k === 'mobile_span' ? 12 : undefined}
                  value={w.style?.[k as keyof typeof box]}
                  save={(v) =>
                    change('style', {
                      [k]:
                        k === 'padding' && hasMinimumPadding(w) && v != null
                          ? Math.max(8, Number(v))
                          : v,
                    })
                  }
                />
              </label>
            ))}
            {(['background', 'border'] as const).map((k) => (
              <label key={k} className="prop">
                {k === 'background' ? '背景色' : '边框色'} · #RRGGBB
                <Text value={w.style?.[k]} save={(v) => change('style', { [k]: v || null })} />
              </label>
            ))}
            <label className="prop">
              阴影
              <Select
                translate
                options={['none', 'soft', 'raised']}
                value={w.style?.shadow}
                change={(v) => change('style', { shadow: v || null })}
              />
            </label>
            <label className="prop">
              对齐
              <Select
                translate
                options={w.hero_card ? ['start', 'center', 'end'] : ['start', 'center', 'end', 'stretch']}
                value={w.style?.align}
                change={(v) => change('style', { align: v || null })}
              />
            </label>
            {schema.reference_lines && (
              <LineEditor lines={(w.reference_lines || []) as Line[]} save={(v) => change('reference_lines', v)} />
            )}
            {Object.keys(schema)
              .filter(
                (k) =>
                  !skip.includes(k) &&
                  !k.endsWith('_field') &&
                  !(listKeys.includes(k) && schema[k]?.type === 'array') &&
                  !['props', 'component_id', 'option', 'markdown'].includes(k),
              )
              .map(field)}
          </>
        )}
        {tab === '交互' && (
          <>
            {w.type === 'control_bar' && (
              <ControlEditor
                controls={(w.controls as GlobalFilterSpec[]) || []}
                save={(items) => change('controls', items)}
              />
            )}
            {schema.download_filename && field('download_filename')}
            {q && (
              <>
                <h4>筛选绑定</h4>
                {controls.map((c) => (
                  <label className="prop" key={c.id}>
                    {c.label}
                    <Select
                      value={q.ignore_filters?.includes(c.id) ? '忽略' : q.filter_bindings?.[c.id] || ''}
                      options={['忽略', ...fields]}
                      placeholder="自动匹配同名列"
                      change={(f) => {
                        const bind = { [c.id]: f && f !== '忽略' ? f : null };
                        change('query', {
                          filter_bindings: bind,
                          ignore_filters: [
                            ...(q.ignore_filters || []).filter((id) => id !== c.id),
                            ...(f === '忽略' ? [c.id] : []),
                          ],
                        });
                      }}
                    />
                  </label>
                ))}
              </>
            )}
            {!controls.length && <p>当前看板尚未配置筛选条件。</p>}
          </>
        )}
        {tab === '布局' && (
          <>
            <label className="prop">
              所属容器
              <UiSelect value={w.parent_id || ''} onChange={(e) => void editTree(w, 'move', e.target.value || null)}>
                <option value="">顶层</option>
                {page.widgets
                  .filter((c) => isContainer(c) && !cardPath(c, useCanvas.getState().byId).includes(w))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title} · {c.id}
                    </option>
                  ))}
              </UiSelect>
            </label>
            {[
              'layout',
              ...(w.layout === 'fold' ? ['default_open'] : ['show_title']),
              ...(w.section_card ? ['hide_header'] : []),
            ]
              .filter((k) => schema[k])
              .map(field)}
            {(w.parent_id ? ['span', 'height'] : ['section', 'section_title', 'span', 'height', 'fold_group']).map(
              field,
            )}
            <p>拖到卡片边缘调整顺序，拖到容器中央放入子项。拖动右下角调整网格宽度。</p>
          </>
        )}
      </div>
    </div>
  );
}
