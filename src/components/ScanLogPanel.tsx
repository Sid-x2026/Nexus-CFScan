// Nexus-CFScan v2 扫描实时日志面板
// 轮询 agent 的 GET /logs（1.5 秒一次），错误标红；
// agent 未更新（无 /logs）时显示友好提示，不报错。

import { useEffect, useRef, useState } from 'react';
import { Terminal, AlertCircle } from 'lucide-react';
import { fetchAgentLogs, type AgentLogLine } from '../utils/localAgent';

interface ScanLogPanelProps {
  agentBaseUrl: string | null;
  /** 扫描进行中时保持轮询 */
  active: boolean;
  /** 嵌在主卡片里时不套 ios-card，避免卡片套卡片 */
  embedded?: boolean;
}

export function ScanLogPanel({ agentBaseUrl, active, embedded }: ScanLogPanelProps) {
  const [lines, setLines] = useState<AgentLogLine[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [open, setOpen] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    if (!agentBaseUrl || !open) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    let stopped = false;
    const poll = async () => {
      const data = await fetchAgentLogs(agentBaseUrl);
      if (stopped) return;
      if (data === null) {
        setUnavailable(true);
        return;
      }
      setUnavailable(false);
      setLines(data);
    };
    poll();
    // 扫描进行中或面板打开时都轮询（1.5 秒）
    timer = setInterval(poll, 1500);
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [agentBaseUrl, open, active]);

  // 新日志进来时，若用户在底部则自动跟到底部
  useEffect(() => {
    const el = boxRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const onScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  const levelColor = (level: AgentLogLine['level']) => {
    if (level === 'error') return 'text-ios-red';
    if (level === 'warn') return 'text-ios-orange';
    return 'text-gray-300';
  };

  return (
    <div className={embedded ? 'mt-4 rounded-ios-sm border border-black/5 dark:border-white/10 overflow-hidden' : 'ios-card overflow-hidden'}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="ios-row w-full text-left"
      >
        <Terminal className="w-4 h-4 text-gray-500 shrink-0" />
        <span className="font-semibold text-sm flex-1">扫描日志</span>
        {lines.length > 0 && (
          <span className="text-xs text-gray-400">{lines.length} 条</span>
        )}
        <span className="text-gray-400 text-xs">{open ? '收起' : '展开'}</span>
      </button>
      {open && (
        <div className="border-t border-black/5 dark:border-white/10">
          {!agentBaseUrl ? (
            <div className="px-4 py-4 text-sm text-gray-500 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>本地代理未连接，扫描日志需要先启动本地代理。</span>
            </div>
          ) : unavailable ? (
            <div className="px-4 py-4 text-sm text-gray-500 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>日志接口不可用：本地代理版本较旧，更新到支持 /logs 的版本后即可查看实时日志。扫描本身不受影响。</span>
            </div>
          ) : lines.length === 0 ? (
            <div className="px-4 py-4 text-sm text-gray-400">暂无日志，开始扫描后这里会实时显示进度。</div>
          ) : (
            <div
              ref={boxRef}
              onScroll={onScroll}
              // 日志框美化（SHU 2026-12-03：全局同类日志框统一——圆角悬浮框，与池子三个任务日志同款）
              className="mx-4 mb-3 h-[400px] overflow-y-auto rounded-lg border border-black/10 dark:border-white/10 px-4 py-3 bg-[#1C1C1E] font-mono text-xs leading-5"
            >
              {lines.map((l, i) => (
                <div key={i} className="flex gap-2 whitespace-pre-wrap break-words">
                  <span className="text-gray-500 shrink-0">{l.time}</span>
                  <span className={levelColor(l.level)}>{l.msg}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
