export type BuiltinThemeId =
  | "exec_brief"
  | "ops_monitor"
  | "dark_cockpit"
  | "audit_sheet";
export type ThemeId = BuiltinThemeId | (string & {});
export type TemplateId =
  | "explore"
  | "reconcile"
  | "monitor"
  | "deepdive"
  | (string & {});
export type ProjectPhase =
  | "phase_1_discovery"
  | "phase_1_gate_pending"
  | "phase_2_modeling";

export interface MeasureSpec {
  alias: string;
  op:
    | "sum"
    | "avg"
    | "min"
    | "max"
    | "count"
    | "count_distinct"
    | "ratio"
    | "expr";
  column?: string | null;
  where?: string | null;
  numerator?: string | null;
  denominator?: string | null;
  scale?: number;
  expr?: string | null;
  round?: number | null;
}

export interface StaticFilterSpec {
  column: string;
  op: string;
  value?: unknown;
}

export interface SortSpec {
  field: string;
  direction: "asc" | "desc";
}

export interface QuerySpec {
  view: string;
  dimensions?: string[];
  measures?: MeasureSpec[];
  columns?: string[];
  filters?: StaticFilterSpec[];
  filter_bindings?: Record<string, string>;
  ignore_filters?: string[];
  sort?: SortSpec[];
  limit?: number | null;
  sql_query?: string | null;
  extra_views?: string[];
  date_filter_id?: string | null;
  default_date_start?: string | null;
  default_date_end?: string | null;
  filter_defaults?: Record<string, unknown>;
}

export interface GlobalFilterSpec {
  id: string;
  label: string;
  type: "date_range" | "select" | "multi_select" | "toggle";
  column?: string | null;
  default?: unknown;
  options?: Array<{ label: string; value: unknown }>;
  presets?: Array<{ label: string; value: unknown }>;
  display?: "auto" | "dropdown" | "pills";
  sync_from?: string | null;
  anchor_before_widget_id?: string | null;
}

export interface WidgetSubheadSpec {
  no: string;
  title: string;
  note?: string | null;
}

export interface WidgetFoldGroupSpec {
  id: string;
  summary: string;
  default_open?: boolean;
}

export interface CardStyle {
  margin?: number;
  padding?: number;
  gap?: number;
  background?: string;
  border?: string;
  radius?: number;
  shadow?: "none" | "soft" | "raised";
  align?: "start" | "center" | "end" | "stretch";
  min_height?: number;
  max_width?: number;
  mobile_span?: number;
}
export interface WidgetSpec {
  parent_id?: string | null;
  style?: CardStyle;
  layout?: "stack" | "grid" | "flex" | "tabs" | "fold";
  fit?: "contain" | "cover" | "fill";
  id: string;
  type: string;
  title: string;
  subtitle?: string | null;
  hero_card?: boolean;
  org_badge?: string | null;
  data_range?: string | null;
  caliber_note?: string | null;
  section?: string;
  section_card?: boolean;
  hide_header?: boolean;
  section_title?: string | null;
  caliber_badge?: string | null;
  span?: number;
  height?: number | null;
  query?: QuerySpec | null;
  subhead?: WidgetSubheadSpec | null;
  fold_group?: WidgetFoldGroupSpec | null;
  [key: string]: unknown;
}

export interface NavGroupSpec {
  no: string;
  items: string[];
}

export interface NavLinkSpec {
  label: string;
  url: string;
  target?: "_blank" | "_self";
  tone?: "amber" | "default";
}

export interface JumpCardSpec {
  title: string;
  link_label: string;
  url: string;
  target?: "_blank" | "_self";
  desc: string;
}

export interface SectionMetaSpec {
  subtitle?: string;
  chips?: Array<{ text: string; warn?: boolean }>;
  download_widget_id?: string;
  download_filename?: string;
  jump_cards?: JumpCardSpec[];
}

export interface MetricTreeSection {
  id: string;
  title: string;
  desc: string;
  note: string;
  count: number;
}

export interface MetricTreeGroup {
  id: string;
  name: string;
  color: string;
  families: Array<{ name: string; ids: string[] }>;
}

export interface MetricTreeMetric {
  id: string;
  legacy?: string;
  name: string;
  type?: string;
  typeLabel?: string;
  status?: string;
  aggregation?: string;
  grain?: string;
  timeField?: string;
  timeGrains?: string;
  unit?: string;
  aliases?: string[];
  definition?: string;
  formula?: string;
  dimensions?: { allowed?: string[]; forbidden?: string[] };
  defaultFilters?: string[];
  sections?: string[];
  caveats?: string;
  owner?: string;
  version?: string;
  clarify?: boolean;
  nonAdditive?: boolean;
  group?: string;
  group_id?: string;
  family?: string;
}

export interface MetricTreeData {
  meta: {
    title: string;
    kicker?: string;
    headline?: string;
    subtitle?: string;
    data_date?: string;
    data_month?: string;
    version?: string;
    root_label?: string;
    status_headline?: string;
    status_sub?: string;
    tree_sub?: string;
    source_note?: string;
    footer_title?: string;
    footer_note?: string;
    total: number;
    mappings: number;
    non_additive: number;
    clarify: number;
    diagnoses?: Array<{
      tag: string;
      tone: "good" | "info" | "warn" | "alert";
      title: string;
      body: string;
    }>;
  };
  sections: MetricTreeSection[];
  groups: MetricTreeGroup[];
  metrics: Record<string, MetricTreeMetric>;
}

export interface LLMModelOption {
  id: string;
  label: string;
  description?: string;
  efforts?: string[];
  vision?: boolean;
  context_window?: number;
}

export interface PublicLLMStatus {
  configured: boolean;
  active_source: string | null;
  mode: "manual";
  protocol: "anthropic" | "openai";
  model: string;
  manual: {
    base_url: string;
    has_api_key: boolean;
    key_hint: string;
    protocol: "anthropic" | "openai";
    model: string;
    custom_models: string[];
  };
}

export interface HeaderLinkSpec {
  label: string;
  url: string;
  badge?: string | null;
  target?: "_blank" | "_self";
}

export interface PageSpec {
  version: number;
  project_id: string;
  template: TemplateId;
  theme: ThemeId;
  title: string;
  subtitle?: string;
  org_badge?: string;
  data_date?: string | null;
  data_range?: string | null;
  caliber_note?: string | null;
  header_links?: HeaderLinkSpec[];
  nav_links?: NavLinkSpec[];
  global_filters: GlobalFilterSpec[];
  nav_groups?: NavGroupSpec[];
  section_meta?: Record<string, SectionMetaSpec>;
  section_controls?: Record<string, GlobalFilterSpec[]>;
  widgets: WidgetSpec[];
  insights: Record<string, string>;
  updated_at?: string;
}

export interface LineageNode {
  id: string;
  label: string;
  kind: "raw_table" | "stg_view" | "int_view" | "mart_view" | "view";
  row_count?: number;
  grain?: string[];
  description?: string;
  sql_file?: string;
}

export interface LineageEdge {
  id: string;
  source: string;
  target: string;
  kind: "discovered_relation" | "derivation";
  label?: string;
  join_key?: string;
  cardinality?: string;
  left_match_rate?: number;
  right_match_rate?: number;
  fan_out_ratio?: number;
  requires_pre_aggregation?: boolean;
}

export interface LineageGraphData {
  nodes: LineageNode[];
  edges: LineageEdge[];
}

export interface WidgetQueryResult {
  widget_id: string;
  kind?: "query" | "lineage" | "markdown" | "static" | "missing";
  view?: string;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  row_count?: number;
  compiled_sql?: string;
  referenced_views?: string[];
  applied_filters?: Record<string, unknown>;
  sparklines?: Record<string, Array<Record<string, unknown>>>;
  lineage?: LineageGraphData;
  markdown?: string;
  error?: string;
}

export interface ProjectSummary {
  project_id: string;
  title: string;
  description: string;
  phase: ProjectPhase;
  enabled_skills: string[];
  view_count: number;
  widget_count: number;
  source_count?: number;
  image_count?: number;
  explore_card_count?: number;
  template: TemplateId | null;
  theme: ThemeId | null;
  has_decisions: boolean;
  has_patch_lock: boolean;
  is_active: boolean;
  updated_at?: string;
}

export interface SourceEntry {
  source_id: string;
  filename: string;
  kind: "excel" | "csv" | "parquet" | "json";
  storage_mode: "copied" | "reference";
  size_bytes: number;
  sheets: string[];
  sheet_summaries?: Record<
    string,
    {
      columns: string[];
      column_count: number;
      row_count: number;
      suggested_table: string;
    }
  >;
  columns?: string[];
  row_count?: number;
  suggested_table: string;
  description?: string;
  added_at: string;
  materialized_tables: Record<string, string>;
}

export interface SourcePreview {
  source_id: string;
  filename: string;
  kind: string;
  sheets: string[];
  active_sheet: string | null;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  total_rows: number;
  offset: number;
  limit: number;
  column_badges: Array<{
    column: string;
    distinct_in_sample: number;
    null_count: number;
    negative_count: number;
    zero_count: number;
    whitespace_dirty_count: number;
    flags: string[];
  }>;
}

export interface ImageAsset {
  asset_id: string;
  filename: string;
  rel_path: string;
  abs_path: string;
  mime_type: string;
  size_bytes: number;
  tag: string;
  tag_label: string;
  caption: string;
  extracted_notes: string;
  uploaded_at: string;
  url: string;
}

export interface ExploreCard {
  card_id: string;
  kind: "table" | "chart" | "caliber_diff" | "note" | "image_ref";
  title: string;
  subtitle?: string;
  source_ref?: string;
  payload: Record<string, unknown>;
  pinned: boolean;
  created_at: string;
  updated_at: string;
}

export interface CaliberEntry {
  caliber_id: string;
  metric: string;
  status: "draft" | "confirmed" | "deprecated";
  confirmed_formula: string;
  candidates: Array<{
    name: string;
    formula?: string;
    value?: unknown;
    delta_pct?: number;
    note?: string;
  }>;
  diff_summary: string;
  source_ref: string;
  updated_at: string;
}

export interface ProjectMemoryData {
  project_id: string;
  memory_md: string;
  manual_notes: string;
  calibers: CaliberEntry[];
  notes: Array<{
    note_id: string;
    title: string;
    path: string;
    content: string;
  }>;
}

export interface MemorySearchHit {
  scope: string;
  project_id: string | null;
  title: string;
  path: string;
  score: number;
  snippet: string;
}

export interface PatchLock {
  lock_id: string;
  mode: "patch_widget";
  status: "active" | "released";
  target_widget_id: string;
  allowed_widgets: string[];
  allowed_views: string[];
  current_widget_spec: WidgetSpec;
  view_schema: {
    view: string;
    columns: Array<{ name: string; type: string }>;
  } | null;
  active_global_filters: Record<string, unknown>;
  user_instruction: string;
  created_at: string;
}

export interface ProposalItem {
  proposal_id: string;
  type: string;
  title: string;
  project_id?: string | null;
  status: "pending" | "approved" | "rejected";
  created_at: string;
  content: string;
  merged_path?: string;
}

export interface CustomThemeSpec {
  id: string;
  name: string;
  description?: string;
  color_scheme: "light" | "dark";
  palette: string[];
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
  scope?: string;
}

export interface CustomTemplateSpec {
  id: string;
  name: string;
  description?: string;
  phase?: string;
  default_theme: string;
  widgets?: WidgetSpec[];
  scope?: string;
}

export interface CustomModuleSpec {
  id: string;
  name: string;
  description?: string;
  kind: "section" | "widget";
  category?: string;
  params?: Array<{ name: string; label?: string; default?: string }>;
  widgets: WidgetSpec[];
  scope?: string;
}

export interface ComponentNodeSpec {
  kind:
    | "grid"
    | "stack"
    | "metric"
    | "text"
    | "badge"
    | "progress"
    | "divider"
    | "chart"
    | "table";
  span?: number | null;
  columns?: number | null;
  direction?: "row" | "column";
  gap?: number;
  label?: string | null;
  field?: string | null;
  template?: string | null;
  format?:
    | "currency"
    | "number"
    | "percent"
    | "integer"
    | "decimal"
    | "text"
    | "wan";
  tone?: "neutral" | "accent" | "positive" | "negative" | "warning";
  size?: "sm" | "md" | "lg" | "xl";
  target_value?: number | null;
  option?: Record<string, unknown> | null;
  table_columns?: Array<Record<string, unknown>>;
  children?: ComponentNodeSpec[];
}

export interface CustomComponentSpec {
  id: string;
  name: string;
  description?: string;
  default_span?: number;
  layout: ComponentNodeSpec;
  scope?: string;
}

export interface CatalogData {
  builtin_themes: Array<{
    id: string;
    name: string;
    description?: string;
    color_scheme?: string;
  }>;
  custom_themes: CustomThemeSpec[];
  builtin_templates: Array<{
    id: string;
    name?: string;
    description?: string;
    phase?: string;
  }>;
  custom_templates: CustomTemplateSpec[];
  modules: CustomModuleSpec[];
  components: CustomComponentSpec[];
}

export interface ContextUsage {
  used_tokens: number;
  system_tokens?: number;
  history_tokens?: number;
  max_tokens: number;
  max_tokens_source?: 'override' | 'provider' | 'estimate';
  model_ref?: string | null;
  usage_pct: number;
  auto_compact_threshold: number;
  message_count: number;
  should_auto_compact?: boolean;
}

export interface AgentJobSummary {
  session_id?: string;
  document_id?: string;
  source?: string;
  target_widget_id?: string | null;
  partial?: boolean;
  job_id: string;
  project_id: string;
  project_title: string;
  status:
    | "running"
    | "waiting_approval"
    | "waiting_user"
    | "done"
    | "error"
    | "cancelled";
  command_mode: string;
  user_message: string;
  started_at: string;
  finished_at?: string | null;
  step_index: number;
  max_turns: number | null;
  model?: string;
  event_count: number;
  pending_prompt?: {
    prompt_id: string;
    project_id: string;
    kind: "grill_question" | "plan_approval";
    payload: Record<string, unknown>;
  } | null;
  goal_checklist?: Array<{
    id: string;
    title: string;
    status: "pending" | "in_progress" | "done";
    note?: string;
  }>;
}

export interface UIStateConfig {
  left_panel: "files" | "tables" | "workspaces" | "skills";
  left_open: boolean;
  left_width: number;
  preview_width?: number;
  preview_open?: boolean;
  right_panel:
    | "files"
    | "data"
    | "boards"
    | "agent"
    | "patch"
    | "proposals"
    | "catalog"
    | "properties";
  right_open: boolean;
  right_width: number;
  last_project_id: string;
}

export interface ExportPayload {
  schema_version: number;
  mode: "snapshot" | "wasm";
  wasm_runtime?: "inline" | "cdn" | null;
  exported_at: string;
  project_id: string;
  page: PageSpec;
  custom_theme?: CustomThemeSpec | null;
  custom_components?: Record<string, CustomComponentSpec>;
  default_filters: Record<string, unknown>;
  snapshots: Record<string, WidgetQueryResult>;
  lineage?: LineageGraphData | null;
  metric_tree?: MetricTreeData | null;
  wasm_parquets?: Record<
    string,
    {
      columns: string[];
      schema: Array<{ name: string; type: string }>;
      row_count: number;
      bytes: number;
      parquet_b64: string;
    }
  > | null;
  wasm_assets?: {
    wasm_b64?: string;
    wasm_gzip_b64?: string;
    worker_b64?: string;
    worker_gzip_b64?: string;
    parquet_b64?: string;
    parquet_gzip_b64?: string;
  } | null;
}
