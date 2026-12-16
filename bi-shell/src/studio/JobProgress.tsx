import { useEffect, useState } from 'react';
import type { ToolRecord } from './TurnActivity';

export type Phase = { label: string; since: number; turn: number };

const actions: Record<string, string> = {
  skill_load: '正在加载技能',
  skill_run: '正在运行技能',
  sql_run: '正在执行 SQL 查询',
  terminal_run: '正在执行终端命令',
  py_run_file: '正在运行 Python',
  py_run: '正在运行 Python',
  dataset_schema: '正在读取数据结构',
  data_preview_path: '正在预览数据',
  data_ingest: '正在导入数据',
  dashboard_draft: '正在生成看板草稿',
  widget_patch: '正在更新卡片',
  view_upsert: '正在更新视图',
  fs_read: '正在读取文件',
  fs_write: '正在写入文件',
};

export function taskLabel(tool: string) {
  return Object.hasOwn(actions, tool) ? actions[tool] : `正在调用 ${tool}`;
}

// Only this small row ticks; do not scroll or re-render the conversation each second.
export function JobProgress({ phase, tools, approval }: { phase: Phase; tools: ToolRecord[]; approval: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, Math.floor((now - phase.since) / 1000));
  const count = tools.filter((tool) => tool.status === 'ok').length;
  return (
    <div className="cdx-live-status" data-approval={approval}>
      <strong role="status">{phase.label}</strong>
      {phase.turn > 0 && <span>第 {phase.turn} 轮</span>}
      {count > 0 && <span>已完成 {count} 项</span>}
      <time aria-label="当前步骤耗时">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</time>
    </div>
  );
}
