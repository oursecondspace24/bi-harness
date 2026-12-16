import { apiUrl } from '../platform/bridge';
import './turn-activity.css';

type ChoiceAnswer = {
  selected?: string | string[];
  custom?: string;
  text?: string;
  cancelled?: boolean;
  approved?: boolean;
  note?: string;
};
export type PlanData = {
  title: string;
  summary: string;
  steps: string[];
  affected_files: string[];
  verification_items: string[];
};

export function planFromEvent(ev: Record<string, unknown>): PlanData {
  const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
  return {
    title: String(ev.title || '实施计划'),
    summary: String(ev.summary || ''),
    steps: list(ev.steps),
    affected_files: list(ev.affected_files),
    verification_items: list(ev.verification_items),
  };
}

export function PlanDetails({ plan }: { plan: PlanData }) {
  return (
    <section className="bih-plan-card" aria-label="实施计划">
      {plan.summary && <div>{plan.summary}</div>}
      <ol aria-label="实施步骤">
        {plan.steps.map((step, i) => (
          <li key={i}>{step}</li>
        ))}
      </ol>
      {!!plan.affected_files.length && <small>涉及文件：{plan.affected_files.join('、')}</small>}
      {!!plan.verification_items.length && (
        <>
          <strong>验证项</strong>
          <ul aria-label="验证项">
            {plan.verification_items.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

type Status = 'running' | 'waiting_approval' | 'waiting_user' | 'ok' | 'error';
export type ToolRecord = {
  tool: string;
  status?: Status;
  error?: boolean;
  image_ids?: string[];
  command?: string;
  exit_code?: number | null;
  row_count?: number;
  elapsed_ms?: number;
  output?: string;
  truncated?: boolean;
  message?: string;
  approval_id?: string;
  decision?: string;
  feedback?: string;
  cancelled?: boolean;
  interrupted?: boolean;
  prompt_id?: string;
  question?: string;
  context_note?: string;
  options?: string[];
  plan?: PlanData;
  answer?: ChoiceAnswer;
  preview?: string;
  images?: Array<{ asset_id: string; filename: string; url: string }>;
  tables?: Array<{ title: string; columns: string[]; rows: Array<Record<string, unknown>>; row_count: number }>;
};

// The runner opens one tool at a time. Correlate replies by prompt id as well:
// a plan response is not a reply to the last clarification question.
export function updateTools(tools: ToolRecord[], ev: Record<string, unknown>): ToolRecord[] {
  const tool = String(ev.tool || '');
  const last = tools.at(-1);
  const amend = (fields: Partial<ToolRecord>) => (last ? [...tools.slice(0, -1), { ...last, ...fields }] : tools);
  switch (ev.type) {
    case 'tool_start':
      return [...tools, { tool, status: 'running', command: typeof ev.command === 'string' ? ev.command : undefined }];
    case 'approval_required':
      return amend({ status: 'waiting_approval', approval_id: (ev.approval as { approval_id: string }).approval_id });
    case 'approval_resolved':
      if (last?.approval_id !== ev.approval_id) return tools;
      return amend({
        status: ev.decision === 'allow_once' || ev.decision === 'allow_category_session' ? 'running' : 'error',
        decision: String(ev.decision),
        feedback: String(ev.feedback || ''),
      });
    case 'plan_card':
    case 'plan_approval':
    case 'grill_question': {
      const prompt: ToolRecord =
        ev.type === 'grill_question'
          ? {
              tool: 'ask_user_choice',
              status: 'waiting_user',
              prompt_id: String(ev.prompt_id),
              question: String(ev.question || ''),
              context_note: String(ev.context_note || ''),
              options: Array.isArray(ev.options) ? ev.options.map(String) : [],
            }
          : { tool: 'emit_plan', status: 'waiting_user', prompt_id: String(ev.prompt_id), plan: planFromEvent(ev) };
      return last?.tool === prompt.tool && !last.prompt_id ? amend(prompt) : [...tools, prompt];
    }
    case 'user_prompt_resolved': {
      if (!last?.prompt_id || last.prompt_id !== ev.prompt_id) return tools;
      const answer = ev.answer as ChoiceAnswer;
      return amend({ answer, status: answer?.cancelled ? 'error' : 'ok' });
    }
    case 'tool_result':
      if (!last || last.tool !== tool) return tools;
      return amend({
        status: ev.ok ? 'ok' : 'error',
        error: !ev.ok,
        exit_code: typeof ev.exit_code === 'number' ? ev.exit_code : null,
        row_count: typeof ev.row_count === 'number' ? ev.row_count : undefined,
        elapsed_ms: typeof ev.elapsed_ms === 'number' ? ev.elapsed_ms : undefined,
        output: String(ev.output || ''),
        truncated: Boolean(ev.truncated),
        message: String(ev.message || ''),
        preview: String(ev.preview || ''),
        images: ev.images as ToolRecord['images'],
        tables: ev.tables as ToolRecord['tables'],
      });
    default:
      return tools;
  }
}

export function Reasoning({ text, live = false }: { text: string; live?: boolean }) {
  if (!text.trim()) return null;
  return (
    <details className="bih-reasoning" open={live}>
      <summary data-preview={text.trimStart().slice(0, 120)}>思考摘要</summary>
      <div>{text}</div>
    </details>
  );
}

function state(t: ToolRecord) {
  // Old transcripts saved the broker's automatic timeout as a rejection.
  if (t.decision === 'timeout' ||
    (t.decision === 'reject' && t.feedback === '审批超时（超过 5 分钟未响应），已自动取消执行。')) return '审批超时';
  if (t.decision === 'reject') return '已拒绝';
  if (t.cancelled || t.answer?.cancelled) return '已取消';
  if (t.interrupted) return '已中断';
  if (t.status === 'waiting_approval') return '待审批';
  if (t.status === 'waiting_user') return '等待回答';
  if (t.status === 'running') return '执行中';
  if (t.error || t.status === 'error' || (t.exit_code != null && t.exit_code !== 0)) return '失败';
  if (t.plan && t.answer) return t.answer.approved ? '已批准' : '要求调整';
  if (t.answer) return '已回答';
  if (t.status === 'ok' || t.error === false || t.exit_code === 0) return '成功';
  return '无结果记录';
}

function Answer({ answer }: { answer: ChoiceAnswer }) {
  const selected = Array.isArray(answer.selected) ? answer.selected : [answer.selected];
  const values = [...new Set([...selected, answer.custom, answer.text].filter(Boolean))];
  return values.length ? (
    <div className="bih-answered">
      <span>你的回答</span>
      <div>{values.join(' · ')}</div>
    </div>
  ) : null;
}

const decisions: Record<string, string> = { allow_once: '允许一次', allow_category_session: '本会话同类放行' };
const executions = new Map([
  ['terminal_run', '终端'],
  ['sql_run', 'SQL 查询'],
  ['view_upsert', '更新视图'],
  ['py_run', 'Python 脚本'],
  ['py_run_file', 'Python'],
  ['skill_load', '加载技能'],
  ['skill_run', '运行技能'],
]);

function Step({ step: t }: { step: ToolRecord }) {
  const status = state(t);
  const execution = executions.get(t.tool);
  const question = t.tool === 'ask_user_choice';
  const label = execution || (question ? '需求确认' : t.tool === 'emit_plan' ? '实施计划' : t.tool);
  const timedOut = status === '审批超时';
  const tone = status === '失败' || timedOut ? 'error' : ['成功', '已回答', '已批准'].includes(status) ? 'ok' : 'pending';
  const preview = !timedOut && !question && !execution && !t.plan && t.preview && !['ok', 'success'].includes(t.preview);
  return (
    <div className="bih-activity-row" data-tool={t.tool}>
      <div className="bih-activity-head">
        <strong title={t.tool}>{label}</strong>
        <span data-tone={tone}>{status}</span>
        {execution && t.exit_code != null && <span>退出码 {t.exit_code}</span>}
        {t.row_count != null && <span>{t.truncated ? '仅返回前 ' : '返回 '}{t.row_count} 行</span>}
        {t.elapsed_ms != null && <span>{t.elapsed_ms} ms</span>}
        {t.decision && decisions[t.decision] && <span>{decisions[t.decision]}</span>}
      </div>
      {execution &&
        (t.command ? (
          <pre className="bih-command">
            <code>{t.command}</code>
          </pre>
        ) : (
          <small>{t.tool === 'skill_load' ? '未记录技能名称' : '未记录命令内容'}</small>
        ))}
      {timedOut ? <div>未执行，如需继续请重新发起。</div> : t.feedback && <div>审批意见：{t.feedback}</div>}
      {t.plan && (
        <>
          <details>
            <summary>{t.plan.title}</summary>
            <PlanDetails plan={t.plan} />
          </details>
          {t.answer?.note && <div>计划反馈：{t.answer.note}</div>}
        </>
      )}
      {execution && !timedOut && t.message && t.decision !== 'reject' && <div>{t.message}</div>}
      {execution && t.output && (
        <details className="bih-output" open={tone === 'error'}>
          <summary>{t.truncated ? '命令输出（仅保留末尾）' : '命令输出'}</summary>
          <pre>{t.output}</pre>
        </details>
      )}
      {question && (
        <>
          <div className="bih-question">{t.question || '未记录问题内容'}</div>
          {t.answer && !t.answer.cancelled && <Answer answer={t.answer} />}
          {!!t.options?.length && (
            <details>
              <summary>查看选项</summary>
              {t.context_note && <p>{t.context_note}</p>}
              <ol>
                {t.options.map((opt, i) => (
                  <li key={i}>{opt}</li>
                ))}
              </ol>
            </details>
          )}
        </>
      )}
      {preview && (
        <details open={tone === 'error'}>
          <summary>查看结果</summary>
          <pre>{t.preview}</pre>
        </details>
      )}
      {t.tables?.map((table, idx) => (
        <details key={idx}>
          <summary>
            {table.title === 'sql_run' ? '查看结果表' : `${table.title} · ${table.row_count} 行`}
            {(table.rows.length > 20 || table.row_count > 20) && `（仅显示前 20 / ${Math.max(table.row_count, table.rows.length)} 行）`}
          </summary>
          <div style={{ overflow: 'auto' }}>
            <table>
              <thead>
                <tr>
                  {table.columns.map((c, ci) => (
                    <th key={`${c}:${ci}`}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.slice(0, 20).map((row, i) => (
                  <tr key={i}>
                    {table.columns.map((c, ci) => (
                      <td key={`${c}:${ci}`}>{String(row[c] ?? '—')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ))}
      {t.images?.map((im) => <img key={im.asset_id} src={apiUrl(im.url)} alt={im.filename} />)}
    </div>
  );
}

export function ToolFeed({ tools, live = false }: { tools: ToolRecord[]; live?: boolean }) {
  // The full prompt is already visible in the input area while it is pending.
  const rows = live
    ? tools.filter((t) => !(['ask_user_choice', 'emit_plan'].includes(t.tool) && !t.answer && !t.error))
    : tools;
  if (!rows.length) return null;
  return (
    <div className="bih-activity" aria-label="执行过程">
      {rows.map((step, i) => (
        <Step key={`${step.tool}:${step.prompt_id || step.approval_id || i}`} step={step} />
      ))}
    </div>
  );
}
