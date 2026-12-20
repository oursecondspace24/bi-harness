import { useId } from 'react';

// Decorative, deliberately unlabelled curves. They never represent project data.
export function WelcomeHeading() {
  const id = useId();
  const line = 'M0 90 C51 89 65 76 95 76 S138 38 180 48 S222 75 259 59 S307 13 341 28 S385 69 460 51';
  const back = 'M0 76 C54 76 63 39 110 54 S168 88 206 63 S254 25 293 52 S363 91 400 75 L460 62';
  return (
    <div className="hs-welcome">
      <svg aria-hidden="true" viewBox="0 0 460 114" fill="none">
        <defs>
          <linearGradient id={id + 'area'} x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".32" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={id + 'fade'}>
            <stop stopColor="white" stopOpacity="0" />
            <stop offset=".28" stopColor="white" />
            <stop offset=".72" stopColor="white" />
            <stop offset="1" stopColor="white" stopOpacity="0" />
          </linearGradient>
          <mask id={id + 'edge'}>
            <rect width="460" height="114" fill={`url(#${id}fade)`} />
          </mask>
          <pattern id={id + 'grid'} width="14" height="14" patternUnits="userSpaceOnUse">
            <circle cx="4" cy="4" r="1" fill="currentColor" opacity=".19" />
          </pattern>
        </defs>
        <g mask={`url(#${id}edge)`}>
          <rect x="12" y="9" width="436" height="89" fill={`url(#${id}grid)`} />
          <g color="var(--hs-ocean)">
            <path d={back + 'V108H0Z'} fill={`url(#${id}area)`} opacity=".55" />
            <path d={back} stroke="currentColor" opacity=".6" strokeWidth="1.5" />
          </g>
          <path d={line + 'V111H0Z'} fill={`url(#${id}area)`} />
          <path d={line} stroke="currentColor" strokeWidth="2.6" />
          {[
            [95, 76],
            [180, 48],
            [259, 59],
            [341, 28],
          ].map(([x, y]) => (
            <g key={x}>
              <path d={`M${x} ${y}V99`} stroke="currentColor" strokeDasharray="2 4" opacity=".46" />
              <circle cx={x} cy={y} r="4" fill="var(--surface)" stroke="currentColor" strokeWidth="2" />
            </g>
          ))}
          <circle cx="341" cy="28" r="11" fill="currentColor" opacity=".13" />
          <path d="M148 12Q149 23 159 24Q149 25 148 36Q147 25 137 24Q147 23 148 12Z" fill="currentColor" />
          <path d="M165 7Q166 13 171 14Q166 15 165 21Q164 15 159 14Q164 13 165 7Z" fill="var(--hs-ocean)" />
        </g>
      </svg>
      <h2>今天想完成什么？</h2>
    </div>
  );
}

const tasks = [
  {
    command: 'gap',
    label: '对比差异',
    hint: '找出指标变化的原因',
    icon: <path d="M3 19h18M6 15V9m6 6V4m6 11V7" strokeWidth="2.3" />,
  },
  {
    command: 'dashboard',
    label: '看板草图',
    hint: '用数据生成可视化看板',
    icon: <path d="M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM3 10h18m-11 0v10" />,
  },
  {
    command: 'grill-me',
    label: '梳理口径',
    hint: '逐步明确指标和规则',
    icon: <path d="M5 3h14v18H5zM8 9l1 1 2-3m2 2h3m-8 6 1 1 2-3m2 2h3" />,
  },
];

export function TaskStarters({ skills, choose }: { skills: { name: string }[]; choose: (cmd: string) => void }) {
  return (
    <div className="hs-starters" role="group" aria-label="快捷任务">
      {tasks
        .filter(({ command }) => command === 'grill-me' || skills.some((s) => s.name === command))
        .map(({ command, label, hint, icon }) => (
          <button key={command} type="button" data-task={command} onClick={() => choose(command)} aria-label={label}>
            <span className="hs-task-icon">
              <svg
                aria-hidden="true"
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {icon}
              </svg>
            </span>
            <span>
              <strong>{label}</strong>
              <small>{hint}</small>
            </span>
            <svg className="hs-task-arrow" aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path
                d="M4 12L12 4M4 4h8v8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        ))}
    </div>
  );
}
