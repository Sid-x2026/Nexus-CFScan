// Nexus-CFScan v2 优选池（主界面）
// 一张表：IP、机房、延迟、速度、抖动、丢包率、综合评级；每行只有勾选框，裂变、删除、机房定位走工具栏批量做（机房定位只对勾选的未知行）。

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Trash2, Split, Plus, ChevronDown, ChevronUp, Pencil, X, Zap, Copy, MapPin,
  Pause, Play, Square, Eraser, Timer, Ban,
} from 'lucide-react';
import {
  MAIN_POOL_NAME, groupPoolByCountry, filterPool,
  poolKey, type PoolItem,
} from '../utils/pool';
import { ratingGrade, ratingGradeLabel, ratingColor } from '../utils/rating';
import type { ToastFn } from './Discover';

interface PoolTableProps {
  items: PoolItem[];
  libraryName: string;
  libraryNames: string[];
  onLibraryChange: (name: string) => void;
  onCreateLibrary: (name: string) => void;
  onRenameLibrary: (oldName: string, newName: string) => void;
  onDeleteLibrary: (name: string) => void;
  checked: Map<string, PoolItem>;
  onToggleCheck: (item: PoolItem) => void;
  onToggleCheckAll: (items: PoolItem[], checked: boolean) => void;
  onDeleteItems: (items: PoolItem[]) => void;
  /** 加入自定义黑名单：勾选的 IP 进自定义黑名单（扫描直接过滤），同时从池子删掉（SHU 2026-12-05） */
  onAddToCustomBlacklist: (items: PoolItem[]) => void;
  /** 清除实测数据：勾选 IP 的延迟/抖动/丢包/速度/评级清掉，回到未测状态 */
  onClearMeasuredData: (items: PoolItem[]) => void;
  onSaveToLibrary: (items: PoolItem[], libName: string) => void;
  onFission: () => void;
  /** 延迟测试：按轮数连跑，每轮把勾选的 IP 从头测一遍（SHU 2026-12-05：单轮延迟 + 3 轮延迟测试合并，轮数可填） */
  onSingleLatency: () => void;
  singleTesting: boolean;
  singleProgress: { done: number; total: number; round: number; rounds: number } | null;
  singlePaused: boolean;
  onSinglePauseToggle: () => void;
  onSingleStop: () => void;
  /** 延迟测试轮数：1–5 轮，默认 3 */
  latencyRounds: number;
  onLatencyRoundsChange: (n: number) => void;
  /** 探针域名（SNI）：扫描、定位、延迟、测速握手都用它（SHU 2026-12-05：自定义探针不要了，改放域名） */
  probeHost: string;
  onProbeHostChange: (host: string) => void;
  onBatchSpeedTest: () => void;
  speedProgress: { done: number; total: number } | null;
  speedPaused: boolean;
  onSpeedPauseToggle: () => void;
  onSpeedStop: () => void;
  /** 机房定位：对机房未知的行逐个调 /probe 重拿机房（手动，无重试） */
  onReidentifyColo: (items: PoolItem[]) => void;
  reidentifying: boolean;
  reidentifyProgress: { done: number; total: number } | null;
  reidentifyPaused: boolean;
  onReidentifyPauseToggle: () => void;
  onReidentifyStop: () => void;
  reidentifyLogs: string[];
  singleLogs: string[];
  speedLogs: string[];
  scanRunning: boolean;
  agentOnline: boolean;
  speedPending: Set<string>;
  toast: ToastFn;
}

type TableSortKey = 'ip' | 'port' | 'colo' | 'latency' | 'rating' | 'speed' | 'jitter' | 'loss';
type SortDir = 'asc' | 'desc';

// 日志行颜色（SHU 2026-12-03：日志框美化）：失败/限流红，完成/结束绿，间隔/停止黄，其余灰
function logLineClass(line: string): string {
  if (line.includes('失败') || line.includes('限流')) return 'text-red-300';
  if (line.includes('完成') || line.includes('结束')) return 'text-emerald-300';
  if (line.includes('间隔') || line.includes('停止')) return 'text-amber-300';
  return 'text-gray-200';
}

// 评级筛选档位（SHU 2026-12-03：点哪个等级只显示那个等级的 IP，不是 ≥；
// S ≥95，A 85–94，B 75–84，C 1–74（有评级）；0 = 未评级，不计入任何档）
const RATING_FILTERS: { label: string; min: number | undefined; max: number | undefined }[] = [
  { label: '不限', min: undefined, max: undefined },
  { label: 'S', min: 95, max: undefined },
  { label: 'A', min: 85, max: 95 },
  { label: 'B', min: 75, max: 85 },
  { label: 'C', min: 1, max: 75 },
];

// 手动排序用的比较器（SHU 2026-12-05：点表头时对当前视图排一次，排好就固定住）。
// 缺失值（没测过速、抖动/丢包率为空）无论升序降序都排最后面。
function comparePoolItems(a: PoolItem, b: PoolItem, key: TableSortKey, dir: SortDir): number {
  const d = dir === 'asc' ? 1 : -1;
  const cmpMissingLast = (x: number | undefined, y: number | undefined) => {
    if (x === undefined && y === undefined) return 0;
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    return (x - y) * d;
  };
  const cmpIp = (x: string, y: string) => {
    const px = x.split('.').map((v) => parseInt(v, 10) || 0);
    const py = y.split('.').map((v) => parseInt(v, 10) || 0);
    for (let i = 0; i < Math.max(px.length, py.length); i++) {
      const diff = (px[i] ?? 0) - (py[i] ?? 0);
      if (diff !== 0) return diff;
    }
    return 0;
  };
  switch (key) {
    case 'ip': {
      const diff = cmpIp(a.ip, b.ip);
      return diff !== 0 ? diff * d : (a.port - b.port) * d;
    }
    case 'colo':
      return (a.colo || '').localeCompare(b.colo || '') * d;
    case 'port':
      return (a.port - b.port) * d;
    case 'latency':
      return cmpMissingLast(a.latencyMs, b.latencyMs);
    case 'rating':
      return cmpMissingLast(a.rating, b.rating);
    case 'speed':
      return cmpMissingLast(a.speedMbps, b.speedMbps);
    case 'jitter':
      return cmpMissingLast(a.jitterMs, b.jitterMs);
    case 'loss':
      return cmpMissingLast(a.lossPct, b.lossPct);
    default:
      return 0;
  }
}

export function PoolTable(props: PoolTableProps) {
  const {
    items, libraryName, libraryNames, onLibraryChange,
    onCreateLibrary, onRenameLibrary, onDeleteLibrary,
    checked, onToggleCheck, onToggleCheckAll, onDeleteItems, onAddToCustomBlacklist, onClearMeasuredData,
    onSaveToLibrary, onFission,
    onSingleLatency, singleTesting, singleProgress, singlePaused, onSinglePauseToggle, onSingleStop,
    latencyRounds, onLatencyRoundsChange,
    probeHost, onProbeHostChange,
    onBatchSpeedTest, speedProgress, speedPaused, onSpeedPauseToggle, onSpeedStop,
    onReidentifyColo, reidentifying,
    reidentifyProgress, reidentifyPaused, onReidentifyPauseToggle, onReidentifyStop,
    reidentifyLogs, singleLogs, speedLogs,
    scanRunning, agentOnline, speedPending, toast,
  } = props;

  const [countries, setCountries] = useState<string[]>([]);
  const [sortKey, setSortKey] = useState<TableSortKey | null>(null);
  const [sortDir, setSortDir] = useState<SortDir | null>(null);
  // 手动排序（SHU 2026-12-05）：只在点表头时排一次，排好的顺序记在这里固定住，
  // 之后数据更新（延迟/测速/机房定位）不重排；新进池的 IP（不在这个顺序里）排最前，
  // 扫描进池排最前（mergePool）不受影响。null = 自然顺序（池内顺序）。
  const [sortedKeys, setSortedKeys] = useState<string[] | null>(null);

  // 机房定位日志面板：新一轮开始自动打开，用户点了 × 就隐藏，直到下一轮开始
  const [reidentifyLogOpen, setReidentifyLogOpen] = useState(true);
  useEffect(() => { if (reidentifying) setReidentifyLogOpen(true); }, [reidentifying]);
  const reidentifyLogBoxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = reidentifyLogBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [reidentifyLogs, reidentifyLogOpen]);
  // 速度测试日志面板：和机房定位日志同一个做法
  const [speedLogOpen, setSpeedLogOpen] = useState(true);
  useEffect(() => { if (speedProgress) setSpeedLogOpen(true); }, [speedProgress]);
  const speedLogBoxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = speedLogBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [speedLogs, speedLogOpen]);
  // 延迟测试日志面板：和机房定位日志同一个做法
  const [singleLogOpen, setSingleLogOpen] = useState(true);
  useEffect(() => { if (singleTesting) setSingleLogOpen(true); }, [singleTesting]);
  const singleLogBoxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = singleLogBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [singleLogs, singleLogOpen]);
  // 延迟测试轮数输入框的本地文本（输空/非法时不提交，失焦恢复成当前轮数）
  const [roundsInput, setRoundsInput] = useState(String(latencyRounds));
  useEffect(() => { setRoundsInput(String(latencyRounds)); }, [latencyRounds]);
  const [managingLibs, setManagingLibs] = useState(false);
  const [newLibName, setNewLibName] = useState('');
  const [saveTargetLib, setSaveTargetLib] = useState('');
  const [renamingLib, setRenamingLib] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const customLibs = libraryNames.filter((n) => n !== MAIN_POOL_NAME);
  const countryGroups = useMemo(() => groupPoolByCountry(items), [items]);

  // 地区多选是显式勾选：勾上的才显示，全不勾就不显示。
  // 首次加载默认全选；之后新出现的地区自动勾上；切库时已勾的同名地区保持勾选。
  const prevCountryNamesRef = useRef<string[]>([]);
  const countriesInitRef = useRef(false);
  useEffect(() => {
    const names = countryGroups.map((g) => g.country);
    const prevNames = prevCountryNamesRef.current;
    prevCountryNamesRef.current = names;
    if (!countriesInitRef.current) {
      if (names.length > 0) {
        countriesInitRef.current = true;
        setCountries((prev) => (prev.length === 0 ? names : prev));
      }
      return;
    }
    setCountries((prev) => {
      const kept = prev.filter((n) => names.includes(n));
      const added = prev.length === 0 ? [] : names.filter((n) => !prevNames.includes(n));
      if (added.length === 0 && kept.length === prev.length) return prev;
      return [...kept, ...added];
    });
  }, [countryGroups]);
  // 初始化完成前先按全部显示，避免刚加载出来闪一下“未勾选任何地区”
  // （init 翻转总伴随一次 setCountries 触发重渲染，memo 依赖这两项就够了）
  const displayCountries = useMemo(
    () => (countriesInitRef.current ? countries : countryGroups.map((g) => g.country)),
    [countries, countryGroups],
  );

  // 表格上方筛选行（SHU 2026-12-03：加回来，含丢包率；评级按 S/A/B/C 分档）：
  // 延迟、速度、丢包率填数字，评级点档位（颜色与表内评级徽章一致）。
  const [maxLatency, setMaxLatency] = useState<number | undefined>(undefined);
  const [minSpeed, setMinSpeed] = useState<number | undefined>(undefined);
  const [maxLoss, setMaxLoss] = useState<number | undefined>(undefined);
  const [minRating, setMinRating] = useState<number | undefined>(undefined);
  const [maxRating, setMaxRating] = useState<number | undefined>(undefined);
  // 按序号范围勾选（SHU 2026-12-03：序号是当前视图内的行号，从 1 开始）
  const [rangeFrom, setRangeFrom] = useState<number | undefined>(undefined);
  const [rangeTo, setRangeTo] = useState<number | undefined>(undefined);
  const filtered = useMemo(() => filterPool(items, {
    countries: displayCountries,
    maxLatency,
    minRating,
    maxRating,
    minSpeedMbps: minSpeed,
    maxLossPct: maxLoss,
  }), [items, displayCountries, maxLatency, minRating, maxRating, minSpeed, maxLoss]);

  // 表头排序：只对筛选后的 filtered 做一份拷贝再排，不改动 filtered 本身。
  // 缺失值（没测过速、抖动/丢包率为空）无论升序降序都排最后面。
  // 手动排序（SHU 2026-12-05）：只在点表头时排一次，排好的顺序存在 sortedKeys 里固定住，
  // 之后数据更新不重排；新进池的 IP（不在 sortedKeys 里）排最前，扫描进池排最前不受影响。
  const sortedItems = useMemo(() => {
    if (!sortedKeys) return filtered;
    const order = new Map(sortedKeys.map((k, i) => [k, i]));
    const fresh = filtered.filter((it) => !order.has(poolKey(it.ip, it.port)));
    const placed = filtered.filter((it) => order.has(poolKey(it.ip, it.port)));
    placed.sort((a, b) => (order.get(poolKey(a.ip, a.port)) ?? 0) - (order.get(poolKey(b.ip, b.port)) ?? 0));
    return [...fresh, ...placed];
  }, [filtered, sortedKeys]);

  const checkedInView = filtered.filter((it) => checked.has(poolKey(it.ip, it.port)));
  const allChecked = filtered.length > 0 && checkedInView.length === filtered.length;

  // 当前视图里机房未知的行（机房定位只针对其中勾选的，SHU 2026-12-03：不显示未知总数，勾几个定位几个）
  const checkedUnknownColoItems = checkedInView.filter((it) => !it.colo);

  // 批量机房定位：只定位勾选的机房未知 IP，逐个调 /probe，扫描进行中或代理离线时禁用
  const handleReidentifyUnknown = () => {
    if (!checkedUnknownColoItems.length) { toast('请先勾选要定位的机房未知 IP', 'info'); return; }
    onReidentifyColo(checkedUnknownColoItems);
  };

  const fmt = (v: number | undefined, suffix: string) =>
    v === undefined ? '—' : `${v}${suffix}`;
  const fmtMs = (v: number | undefined) =>
    v === undefined ? '—' : v < 10 ? v.toFixed(1) : String(Math.round(v));

  // 表头排序：点一下升序，再点降序，第三下取消（恢复筛选后的原始顺序）
  const handleSortClick = (key: TableSortKey) => {
    // 手动排序（SHU 2026-12-05）：点表头排一次，同列 asc → desc → 取消；
    // 排好就把顺序记在 sortedKeys 里固定住，之后数据更新不重排，点表头再排。
    let nextKey: TableSortKey | null = key;
    let nextDir: SortDir | null = 'asc';
    if (sortKey === key && sortDir === 'asc') nextDir = 'desc';
    else if (sortKey === key && sortDir === 'desc') {
      nextKey = null;
      nextDir = null;
    }
    setSortKey(nextKey);
    setSortDir(nextDir);
    if (!nextKey || !nextDir) {
      setSortedKeys(null);
      return;
    }
    const arr = [...sortedItems];
    arr.sort((a, b) => comparePoolItems(a, b, nextKey, nextDir));
    setSortedKeys(arr.map((it) => poolKey(it.ip, it.port)));
  };

  // 切换库时排序状态重置（回到无排序）
  const handleLibraryChange = (n: string) => {
    setSortKey(null);
    setSortDir(null);
    setSortedKeys(null);
    onLibraryChange(n);
  };

  // 「自定库」tab：已在看某个自定库就保持；否则切到第一个自定库；一个都没有就提示
  const handleCustomLibTab = () => {
    if (libraryName !== MAIN_POOL_NAME) return;
    if (customLibs.length === 0) { toast('暂无自定库，去「管理库」新建', 'info'); return; }
    handleLibraryChange(customLibs[0]);
  };

  // 地区多选：点一下勾选/取消；全不勾 = 一个都不显示
  const toggleCountry = (c: string) => {
    setCountries((prev) => {
      const base = countriesInitRef.current ? prev : countryGroups.map((g) => g.country);
      return base.includes(c) ? base.filter((x) => x !== c) : [...base, c];
    });
  };

  // 地区「全部」：一键勾选/取消全部地区（SHU 2026-12-03 19:34：美国、日本这些地区 IP 库上面加一个全选；
  // 平时作用不大——首次默认全勾、新地区自动勾——主要给全取消后一键恢复用）
  const allRegionNames = countryGroups.map((g) => g.country);
  const allRegionsChecked = countryGroups.length > 0
    && displayCountries.length === countryGroups.length
    && countryGroups.every((g) => displayCountries.includes(g.country));
  const handleSelectAllRegions = () => {
    if (allRegionsChecked) {
      setCountries([]);
    } else {
      setCountries(allRegionNames);
    }
  };

  const handleCreateLib = () => {
    const name = newLibName.trim();
    if (!name) { toast('请输入库名', 'error'); return; }
    if (name === MAIN_POOL_NAME) { toast('「优选池」是主库名，不能用', 'error'); return; }
    if (libraryNames.includes(name)) { toast('已有同名库', 'error'); return; }
    onCreateLibrary(name);
    setNewLibName('');
    toast(`已创建自定库「${name}」`, 'success');
  };

  const handleSaveToLib = () => {
    if (checked.size === 0) { toast('请先勾选要保存的 IP（可跨库）', 'info'); return; }
    if (!saveTargetLib) { toast('请先选择目标自定库', 'info'); return; }
    const toSave = Array.from(checked.values());
    onSaveToLibrary(toSave, saveTargetLib);
    toast(`已保存 ${toSave.length} 个 IP 到「${saveTargetLib}」（复制，主库里还在）`, 'success');
  };

  const handleDeleteSelected = () => {
    if (!checkedInView.length) { toast('请先勾选本库要删除的 IP', 'info'); return; }
    if (!window.confirm(`确定从「${libraryName}」删除这 ${checkedInView.length} 个 IP 吗？`)) return;
    onDeleteItems(checkedInView);
  };

  // 加入自定义黑名单：勾选的 IP 进自定义黑名单（之后扫描直接过滤），同时从池子删掉
  const handleAddToCustomBlacklist = () => {
    if (!checkedInView.length) { toast('请先勾选要加入黑名单的 IP', 'info'); return; }
    if (!window.confirm(`确定把这 ${checkedInView.length} 个 IP 加入自定义黑名单并从「${libraryName}」删除吗？之后扫描会直接过滤掉它们。`)) return;
    onAddToCustomBlacklist(checkedInView);
  };

  // 清除实测数据：只清勾选 IP 的延迟/抖动/丢包率/速度/评级，IP 本身和机房保留，回到未测状态（可再延迟测试/速度测试）
  const handleClearMeasuredData = () => {
    if (!checkedInView.length) { toast('请先勾选要清除数据的 IP', 'info'); return; }
    if (!window.confirm(`确定清除这 ${checkedInView.length} 个 IP 的延迟、抖动、丢包率、速度和评级吗？清除后回到未测状态，需要重新延迟测试/速度测试才能恢复。`)) return;
    onClearMeasuredData(checkedInView);
  };

  // 一键复制勾选 IP：只复制当前筛选后可见的已勾选 IP，每行一个 IP:port
  const handleCopySelected = async () => {
    if (!checkedInView.length) { toast('请先勾选要复制的 IP', 'info'); return; }
    const text = checkedInView.map((it) => poolKey(it.ip, it.port)).join('\n');
    const done = () => toast(`已复制 ${checkedInView.length} 个 IP`, 'success');
    try {
      await navigator.clipboard.writeText(text);
      done();
    } catch {
      // 兜底：textarea + execCommand
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        toast('复制失败，请手动复制', 'error');
      }
      document.body.removeChild(ta);
    }
  };

  // 按序号范围勾选（SHU 2026-12-03：从第几行到第几行，一键勾选；累加进已选，不清掉之前勾的——跟单个勾选一个规矩，跨库裂变靠累加攒；onToggleCheckAll(true) 是换成给定的这批，传并集就等于累加）
  const handleRangeSelect = () => {
    if (rangeFrom === undefined || rangeTo === undefined || sortedItems.length === 0) return;
    const lo = Math.max(1, Math.min(rangeFrom, rangeTo));
    const hi = Math.min(sortedItems.length, Math.max(rangeFrom, rangeTo));
    if (lo > hi) return;
    const next = new Map(checked);
    for (const it of sortedItems.slice(lo - 1, hi)) next.set(poolKey(it.ip, it.port), it);
    onToggleCheckAll([...next.values()], true);
    toast(`已勾选序号 ${lo}–${hi} 的 ${hi - lo + 1} 个 IP`, 'success');
  };

  // 地区 pills（直显，不用下拉）：前面一个「全部」一键勾选/取消全部地区，后面各地区 checkbox pill，勾上的才显示
  const regionPills = (
    <div className="flex flex-wrap items-center gap-2">
      {countryGroups.length === 0 && <span className="text-xs text-gray-400">暂无地区</span>}
      {countryGroups.length > 0 && (
        <button
          type="button"
          onClick={handleSelectAllRegions}
          title={allRegionsChecked ? '取消勾选全部地区' : '勾选全部地区'}
          className={`rounded-full px-3 py-1 text-sm font-medium whitespace-nowrap transition-colors ${
            allRegionsChecked
              ? 'bg-ios-blue text-white'
              : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
          }`}
        >
          全部（{countryGroups.length}）
        </button>
      )}
      {countryGroups.map((g) => (
        <label
          key={g.country}
          className="flex items-center gap-1.5 rounded-full border border-gray-200 dark:border-[#3A3A3C] bg-white dark:bg-[#2C2C2E] px-3 py-1 text-sm cursor-pointer select-none"
        >
          <input
            type="checkbox"
            checked={displayCountries.includes(g.country)}
            onChange={() => toggleCountry(g.country)}
            className="w-4 h-4 accent-[#007AFF]"
          />
          <span>{g.country}（{g.count}）</span>
        </label>
      ))}
    </div>
  );

  // 进行中的池子任务（机房定位 / 延迟测试 / 速度测试）：进度条 + 暂停/停止
  const activeTasks: {
    key: string; label: string; progress: { done: number; total: number };
    paused: boolean; onPause: () => void; onStop: () => void;
  }[] = [];
  if (reidentifying && reidentifyProgress) {
    activeTasks.push({
      key: 'reidentify', label: '机房定位', progress: reidentifyProgress,
      paused: reidentifyPaused, onPause: onReidentifyPauseToggle, onStop: onReidentifyStop,
    });
  }
  if (singleTesting && singleProgress) {
    activeTasks.push({
      key: 'single', label: `延迟测试（第 ${singleProgress.round}/${singleProgress.rounds} 轮）`, progress: singleProgress,
      paused: singlePaused, onPause: onSinglePauseToggle, onStop: onSingleStop,
    });
  }
  if (speedProgress && speedPending.size > 0) {
    activeTasks.push({
      key: 'speed', label: '速度测试', progress: speedProgress,
      paused: speedPaused, onPause: onSpeedPauseToggle, onStop: onSpeedStop,
    });
  }

  return (
    <section className="ios-card overflow-hidden">
      {/* 库切换 */}
      <div className="px-4 pt-4 pb-3">
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => handleLibraryChange(MAIN_POOL_NAME)}
            className={`rounded-full px-3.5 py-1.5 text-sm font-medium whitespace-nowrap transition-colors ${
              libraryName === MAIN_POOL_NAME
                ? 'bg-ios-blue text-white'
                : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
            }`}
          >
            优选池
          </button>
          <button
            type="button"
            onClick={handleCustomLibTab}
            className={`rounded-full px-3.5 py-1.5 text-sm font-medium whitespace-nowrap transition-colors ${
              libraryName !== MAIN_POOL_NAME
                ? 'bg-ios-blue text-white'
                : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
            }`}
          >
            {libraryName !== MAIN_POOL_NAME ? libraryName : '自定库'}
          </button>
          <button
            type="button"
            className="ios-btn-text"
            onClick={() => setManagingLibs(!managingLibs)}
          >
            {managingLibs ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            管理库
          </button>
        </div>
        {/* 直显区（不用下拉）：自定库先选库（上面）、再筛地区（下面）；
            主库没有库 pills，直接就是地区 pills */}
        <div className="mt-3 space-y-2">
          {libraryName === MAIN_POOL_NAME ? (
            regionPills
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {customLibs.length === 0 ? (
                  <span className="text-xs text-gray-400">暂无自定库，去「管理库」新建</span>
                ) : (
                  customLibs.map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => handleLibraryChange(n)}
                      className={`rounded-full px-3 py-1 text-sm font-medium whitespace-nowrap transition-colors ${
                        n === libraryName
                          ? 'bg-ios-blue text-white'
                          : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
                      }`}
                    >
                      {n}
                    </button>
                  ))
                )}
              </div>
              {regionPills}
            </>
          )}
        </div>
        <p className="text-xs text-gray-400 mt-2">
          {libraryName === MAIN_POOL_NAME
            ? '主库，固定不变（库名不能改、不能删），只能对里面的 IP 做裂变、删除。'
            : '自定库：好 IP 单独保存（复制，主库里还在）。可改名、可删。'}
          {speedPending.size > 0 && (
            <span className="text-ios-blue"> · 速度测试进行中（{speedPending.size} 个待测）</span>
          )}
        </p>
      </div>

      {/* 库管理 */}
      {managingLibs && (
        <div className="px-4 pb-4 space-y-3 border-t border-black/5 dark:border-white/10 pt-3">
          <div className="flex gap-2">
            <input
              value={newLibName}
              onChange={(e) => setNewLibName(e.target.value)}
              placeholder="新建自定库名称"
              className="ios-input-sm flex-1"
            />
            <button type="button" className="ios-btn-gray" onClick={handleCreateLib}>
              <Plus className="w-4 h-4" /> 新建
            </button>
          </div>
          {customLibs.length === 0 && (
            <p className="text-xs text-gray-400">还没有自定库。池子里勾 IP →「保存到自定库」可把好 IP 单独存一份。</p>
          )}
          {customLibs.map((n) => (
            <div key={n} className="flex items-center gap-2">
              {renamingLib === n ? (
                <>
                  <input
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    className="ios-input-sm flex-1"
                    autoFocus
                  />
                  <button
                    type="button" className="ios-btn-gray"
                    onClick={() => {
                      const v = renameValue.trim();
                      if (!v || v === n) { setRenamingLib(null); return; }
                      if (libraryNames.includes(v)) { toast('已有同名库', 'error'); return; }
                      onRenameLibrary(n, v);
                      setRenamingLib(null);
                    }}
                  >
                    保存
                  </button>
                  <button type="button" className="ios-btn-text" onClick={() => setRenamingLib(null)}>
                    <X className="w-4 h-4" />
                  </button>
                </>
              ) : (
                <>
                  <span className="text-sm flex-1">{n}</span>
                  <button
                    type="button" className="ios-btn-text"
                    onClick={() => { setRenamingLib(n); setRenameValue(n); }}
                  >
                    <Pencil className="w-3.5 h-3.5" /> 改名
                  </button>
                  <button
                    type="button" className="ios-btn-text text-ios-red"
                    onClick={() => {
                      if (window.confirm(`确定删除自定库「${n}」吗？里面的 IP 都会删掉（主库不受影响）。`)) {
                        onDeleteLibrary(n);
                      }
                    }}
                  >
                    <Trash2 className="w-3.5 h-3.5" /> 删除
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 工具栏（SHU 2026-12-03：左侧靠边放删除、清除数据、复制；右侧放延迟测试、速度测试、机房定位；已选计数在表头 IP 旁边，裂变、保存到自定库在池子右下角） */}
      <div className="px-4 pb-2 flex flex-wrap items-center gap-2 border-t border-black/5 dark:border-white/10 pt-3">
        <div className="flex gap-2 flex-wrap">
          <button type="button" className="ios-btn-danger" onClick={handleDeleteSelected} disabled={checked.size === 0}>
            <Trash2 className="w-4 h-4" /> 删除
          </button>
          <button
            type="button" className="ios-btn-gray"
            onClick={handleClearMeasuredData}
            disabled={checkedInView.length === 0}
            title="清除勾选 IP 的延迟、抖动、丢包率、速度和评级，回到未测状态；IP 本身和机房保留"
          >
            <Eraser className="w-4 h-4" /> 清除数据
          </button>
          <button
            type="button" className="ios-btn-gray"
            onClick={handleCopySelected}
            disabled={checkedInView.length === 0}
            title="复制当前筛选后已勾选的 IP，每行一个 IP:port"
          >
            <Copy className="w-4 h-4" /> 复制
          </button>
          <button
            type="button" className="ios-btn-gray"
            onClick={handleAddToCustomBlacklist}
            disabled={checked.size === 0}
            title="把勾选的 IP 加入自定义黑名单，之后扫描直接过滤；同时从池子删掉"
          >
            <Ban className="w-4 h-4" /> 加入黑名单
          </button>
        </div>
        <div className="flex gap-2 ml-auto flex-wrap items-center">
          <button
            type="button" className="ios-btn-gray"
            onClick={onSingleLatency}
            disabled={singleTesting || speedPending.size > 0 || scanRunning || !agentOnline}
            title="按轮数连跑，每轮把勾选的 IP 从头测一遍；第 2 个样本起算抖动，丢包率按最近 5 次的成败算；速度测试进行中时不可用（两边不同时跑，防 CF 限流）"
          >
            <Timer className="w-4 h-4" /> {singleTesting ? '测试中…' : '延迟测试'}
          </button>
          <span className="flex items-center gap-1 text-sm text-gray-500">
            <input
              type="number" min={1} max={5} step={1}
              value={roundsInput}
              disabled={singleTesting || speedPending.size > 0 || scanRunning || !agentOnline}
              onChange={(e) => {
                const v = e.target.value;
                setRoundsInput(v);
                const n = parseInt(v, 10);
                if (Number.isFinite(n)) onLatencyRoundsChange(Math.min(5, Math.max(1, n)));
              }}
              onBlur={() => setRoundsInput(String(latencyRounds))}
              className="ios-input-sm w-12 text-center"
              title="延迟测试轮数：1–5 轮，每轮把勾选的 IP 从头测一遍"
            />
            轮
          </span>
          <button
            type="button" className="ios-btn-gray"
            onClick={onBatchSpeedTest}
            disabled={speedPending.size > 0 || singleTesting || scanRunning || !agentOnline}
            title="对勾选的 IP 批量测下载速度，顺序跑；延迟测试进行中时不可用（两边不同时跑，防 CF 限流）"
          >
            <Zap className="w-4 h-4" /> {speedPending.size > 0 ? '测试中…' : '速度测试'}
          </button>
          <button
            type="button" className="ios-btn-gray"
            onClick={handleReidentifyUnknown}
            disabled={checkedUnknownColoItems.length === 0 || reidentifying || scanRunning || !agentOnline}
            title="对勾选的机房未知 IP 逐个重新探一次机房（手动，不自动、不重试）"
          >
            <MapPin className="w-4 h-4" /> {reidentifying && reidentifyProgress ? `定位中 ${reidentifyProgress.done}/${reidentifyProgress.total}` : reidentifying ? '定位中…' : '机房定位'}
          </button>
          <span className="flex items-center gap-2 shrink-0 ml-2 text-sm" title="探针域名：握手用的 SNI 域名，定位、延迟、测速都用它握手。换节点、换域名时改这里">
            探针域名
            <input
              type="text" value={probeHost}
              onChange={(e) => onProbeHostChange(e.target.value)}
              placeholder="如 jpagxr.sidns.xyz"
              className="ios-input-sm w-40 shrink-0"
              title="探针域名：握手用的 SNI 域名，定位、延迟、测速都用它握手。换节点、换域名时改这里"
            />
          </span>
        </div>
      </div>

      {/* 任务进度条：机房定位 / 延迟测试 / 速度测试进行中时显示，和扫描进度条一样，带暂停/停止 */}
      {activeTasks.length > 0 && (
        <div className="px-4 pb-3 space-y-2 border-t border-black/5 dark:border-white/10 pt-3">
          {activeTasks.map((t) => {
            const pct = t.progress.total > 0
              ? Math.round((t.progress.done / t.progress.total) * 100)
              : 0;
            return (
              <div key={t.key} className="flex items-center gap-2">
                <span className="text-xs text-gray-500 whitespace-nowrap shrink-0">{t.label}</span>
                <div className="flex-1 h-2 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                  <div className="h-full bg-ios-blue transition-all" style={{ width: `${pct}%` }} />
                </div>
                <span className="text-xs text-gray-400 whitespace-nowrap">
                  已完成 {t.progress.done}/{t.progress.total} 个（{pct}%）
                </span>
                <button
                  type="button" className="ios-btn-gray !py-1 !px-2.5"
                  onClick={t.onPause} title={t.paused ? '继续' : '暂停（当前这条跑完后停住）'}
                >
                  {t.paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                  {t.paused ? '继续' : '暂停'}
                </button>
                <button
                  type="button" className="ios-btn-gray !py-1 !px-2.5"
                  onClick={t.onStop} title="停止（正在跑的这条也会立刻中断，后端随之停下）"
                >
                  <Square className="w-3.5 h-3.5" /> 停止
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* 机房定位日志：有日志或正在定位时显示，× 关闭后下一轮开始再自动打开 */}
      {(reidentifyLogs.length > 0 || reidentifying) && reidentifyLogOpen && (
        <div className="border-t border-black/5 dark:border-white/10">
          <div className="px-4 py-2 flex items-center gap-2">
            <span className="font-semibold text-sm flex-1">机房定位日志</span>
            {reidentifyProgress && (
              <span className="text-xs text-gray-400">{reidentifyProgress.done}/{reidentifyProgress.total}</span>
            )}
            <button type="button" className="ios-btn-text" onClick={() => setReidentifyLogOpen(false)} title="关闭日志">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div ref={reidentifyLogBoxRef} className="mx-4 mb-3 h-[264px] overflow-y-auto rounded-lg border border-black/10 dark:border-white/10 px-4 py-3 bg-[#1C1C1E] font-mono text-xs leading-5">
            {reidentifyLogs.length === 0 ? (
              <div className="text-gray-500">正在定位…</div>
            ) : (
              reidentifyLogs.map((line, i) => (
                <div key={i} className={`whitespace-pre-wrap break-words ${logLineClass(line)}`}>{line}</div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 延迟测试日志：有日志或正在测试时显示，× 关闭后下一轮开始再自动打开 */}
      {(singleLogs.length > 0 || singleTesting) && singleLogOpen && (
        <div className="border-t border-black/5 dark:border-white/10">
          <div className="px-4 py-2 flex items-center gap-2">
            <span className="font-semibold text-sm flex-1">延迟测试日志</span>
            {singleProgress && (
              <span className="text-xs text-gray-400">第 {singleProgress.round}/{singleProgress.rounds} 轮 · {singleProgress.done}/{singleProgress.total}</span>
            )}
            <button type="button" className="ios-btn-text" onClick={() => setSingleLogOpen(false)} title="关闭日志">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div ref={singleLogBoxRef} className="mx-4 mb-3 h-[264px] overflow-y-auto rounded-lg border border-black/10 dark:border-white/10 px-4 py-3 bg-[#1C1C1E] font-mono text-xs leading-5">
            {singleLogs.length === 0 ? (
              <div className="text-gray-500">正在单轮测延迟…</div>
            ) : (
              singleLogs.map((line, i) => (
                <div key={i} className={`whitespace-pre-wrap break-words ${logLineClass(line)}`}>{line}</div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 速度测试日志：有日志或正在测试时显示，× 关闭后下一轮开始再自动打开 */}
      {(speedLogs.length > 0 || speedProgress) && speedLogOpen && (
        <div className="border-t border-black/5 dark:border-white/10">
          <div className="px-4 py-2 flex items-center gap-2">
            <span className="font-semibold text-sm flex-1">速度测试日志</span>
            {speedProgress && (
              <span className="text-xs text-gray-400">{speedProgress.done}/{speedProgress.total}</span>
            )}
            <button type="button" className="ios-btn-text" onClick={() => setSpeedLogOpen(false)} title="关闭日志">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div ref={speedLogBoxRef} className="mx-4 mb-3 h-[264px] overflow-y-auto rounded-lg border border-black/10 dark:border-white/10 px-4 py-3 bg-[#1C1C1E] font-mono text-xs leading-5">
            {speedLogs.length === 0 ? (
              <div className="text-gray-500">正在速度测试…</div>
            ) : (
              speedLogs.map((line, i) => (
                <div key={i} className={`whitespace-pre-wrap break-words ${logLineClass(line)}`}>{line}</div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 表格上方筛选行（SHU 2026-12-03：延迟、速度、丢包率填数字，评级点 S/A/B/C；颜色与表内评级徽章一致；筛选同时影响表头全选的范围；左侧是按序号范围勾选，序号是当前视图内的行号） */}
      <div className="pool-filter px-4 py-2.5 flex flex-wrap items-center justify-end gap-x-4 gap-y-2 border-t border-black/5 dark:border-white/10 text-xs">
        <span className="mr-auto flex items-center gap-1.5 text-gray-500">
          序号 从
          <input
            type="number" min={1} value={rangeFrom ?? ''}
            onChange={(e) => { const v = parseInt(e.target.value, 10); setRangeFrom(Number.isFinite(v) && v > 0 ? v : undefined); }}
            className="ios-input-sm w-20"
          />
          到
          <input
            type="number" min={1} value={rangeTo ?? ''}
            onChange={(e) => { const v = parseInt(e.target.value, 10); setRangeTo(Number.isFinite(v) && v > 0 ? v : undefined); }}
            className="ios-input-sm w-20"
          />
          <button
            type="button" className="ios-btn-gray"
            onClick={handleRangeSelect}
            disabled={rangeFrom === undefined || rangeTo === undefined}
            title="勾选当前视图里这个序号范围的 IP；累加进已选，不清掉之前勾的"
          >
            勾选
          </button>
        </span>
        <label className="flex items-center gap-1.5 text-gray-500">
          延迟 ≤
          <input
            type="number" min={0} placeholder="不限" value={maxLatency ?? ''}
            onChange={(e) => { const v = parseInt(e.target.value, 10); setMaxLatency(Number.isFinite(v) ? v : undefined); }}
            className="ios-input-sm w-20"
          />
          ms
        </label>
        <label className="flex items-center gap-1.5 text-gray-500">
          速度 ≥
          <input
            type="number" min={0} placeholder="不限" value={minSpeed ?? ''}
            onChange={(e) => { const v = parseFloat(e.target.value); setMinSpeed(Number.isFinite(v) ? v : undefined); }}
            className="ios-input-sm w-20"
          />
          MB/s
        </label>
        <label className="flex items-center gap-1.5 text-gray-500">
          丢包率 ≤
          <input
            type="number" min={0} max={100} placeholder="不限" value={maxLoss ?? ''}
            onChange={(e) => { const v = parseFloat(e.target.value); setMaxLoss(Number.isFinite(v) ? v : undefined); }}
            className="ios-input-sm w-20"
          />
          %
        </label>
        <span className="flex items-center gap-1.5 text-gray-500">
          评级
          <span className="flex gap-1">
            {RATING_FILTERS.map((o) => (
              <button
                key={o.label} type="button" aria-pressed={minRating === o.min} onClick={() => { setMinRating(o.min); setMaxRating(o.max); }}
                className={minRating === o.min
                  ? `ios-pill ${o.min === undefined ? 'bg-black/10 text-gray-600 dark:bg-white/15 dark:text-gray-200' : ratingColor(o.min)}`
                  : 'ios-pill bg-black/[0.03] text-gray-400 dark:bg-white/[0.05] dark:text-gray-500'}
              >
                {o.label}
              </button>
            ))}
          </span>
        </span>
      </div>

      {/* 表格：固定高度滚动区，约 10 行 + 表头，表头滚动时固定 */}
      <div className="overflow-auto border-t border-black/5 dark:border-white/10 h-[490px]">
        {filtered.length === 0 ? (
          <div className="px-4 py-10 text-center text-sm text-gray-400">
            {items.length === 0
              ? '池子还是空的。去上面「发现新 IP」扫一段，合格的会自动进来。'
              : displayCountries.length === 0
                ? '未勾选任何地区，勾选上面的地区查看。'
                : '没有符合筛选条件的 IP。'}
          </div>
        ) : (
          // 表格撑满卡片宽度 + 参考对方扫描结果表美化（SHU 2026-12-03）：列宽全部定死（序号 56、勾选 44、IP 240、端口 70、机房 80、国家 70、延迟 110、速度 120、抖动 110、丢包率 90、评级 90；机房/国家/端口窄一点，延迟/速度/抖动按数字长度放宽）；数字列（端口/延迟/速度/抖动/丢包率/评级）居中显示；小屏仍有 720px 底线，可横向滚动；行高加大、隔行浅底、IP 蓝、延迟绿、表头浅灰底；机房/国家分两列；端口单独一列（可排序）
          <table className="text-sm min-w-[720px] w-full table-fixed">
            <colgroup>
              <col className="w-[56px]" />
              <col className="w-[44px]" />
              <col className="w-[240px]" />
              <col className="w-[70px]" />
              <col className="w-[80px]" />
              <col className="w-[70px]" />
              <col className="w-[110px]" />
              <col className="w-[120px]" />
              <col className="w-[110px]" />
              <col className="w-[90px]" />
              <col className="w-[90px]" />
            </colgroup>
            <thead className="sticky top-0 z-10 bg-[#F5F7FA] dark:bg-[#2C2C2E]">
              <tr className="text-left text-sm text-gray-400 border-b border-black/5 dark:border-white/10">
                <th className="pl-4 py-2 text-center">序号</th>
                <th className="py-2 text-center">
                  {/* 全选：表头第一列，行内勾选框正上方；勾的是当前筛选后的全部 IP（SHU 2026-12-03 19:38） */}
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={(e) => onToggleCheckAll(filtered, e.target.checked)}
                    className="w-4 h-4 accent-[#007AFF]"
                    title="全选当前筛选后的 IP"
                  />
                </th>
                <th className="py-2 cursor-pointer select-none hover:text-gray-600 dark:hover:text-gray-200" onClick={() => handleSortClick('ip')} title="点击按 IP 排序">
                  IP{sortKey === 'ip' && (sortDir === 'asc' ? ' ▲' : ' ▼')}
                  {checked.size > 0 && <span className="ml-2 text-xs font-normal text-gray-400">已选 {checked.size} 个</span>}
                </th>
                <th className="py-2 text-center cursor-pointer select-none hover:text-gray-600 dark:hover:text-gray-200" onClick={() => handleSortClick('port')} title="点击按端口排序">
                  <span className="inline-block w-3.5 text-center">{sortKey === 'port' ? (sortDir === 'asc' ? '▲' : '▼') : ''}</span>端口<span className="inline-block w-3.5" />
                </th>
                <th className="py-2 cursor-pointer select-none hover:text-gray-600 dark:hover:text-gray-200" onClick={() => handleSortClick('colo')} title="点击按机房排序">
                  机房{sortKey === 'colo' && (sortDir === 'asc' ? ' ▲' : ' ▼')}
                </th>
                <th className="py-2">国家</th>
                {/* 居中列的排序箭头左右各留一个等宽空位（SHU 2026-12-03）：箭头只占一边会把居中的标题顶偏，点排序就错位；两边对称，标题永远居中不动；左对齐列（IP/机房）箭头在后，标题贴左不动 */}
                <th className="py-2 text-center cursor-pointer select-none hover:text-gray-600 dark:hover:text-gray-200" onClick={() => handleSortClick('latency')} title="点击按延迟排序">
                  <span className="inline-block w-3.5 text-center">{sortKey === 'latency' ? (sortDir === 'asc' ? '▲' : '▼') : ''}</span>延迟<span className="inline-block w-3.5" />
                </th>
                <th className="py-2 text-center cursor-pointer select-none hover:text-gray-600 dark:hover:text-gray-200" onClick={() => handleSortClick('speed')} title="点击按速度排序">
                  <span className="inline-block w-3.5 text-center">{sortKey === 'speed' ? (sortDir === 'asc' ? '▲' : '▼') : ''}</span>速度<span className="inline-block w-3.5" />
                </th>
                <th className="py-2 text-center cursor-pointer select-none hover:text-gray-600 dark:hover:text-gray-200" onClick={() => handleSortClick('jitter')} title="点击按抖动排序">
                  <span className="inline-block w-3.5 text-center">{sortKey === 'jitter' ? (sortDir === 'asc' ? '▲' : '▼') : ''}</span>抖动<span className="inline-block w-3.5" />
                </th>
                <th className="py-2 text-center cursor-pointer select-none hover:text-gray-600 dark:hover:text-gray-200" onClick={() => handleSortClick('loss')} title="点击按丢包率排序">
                  <span className="inline-block w-3.5 text-center">{sortKey === 'loss' ? (sortDir === 'asc' ? '▲' : '▼') : ''}</span>丢包率<span className="inline-block w-3.5" />
                </th>
                <th className="py-2 text-center cursor-pointer select-none hover:text-gray-600 dark:hover:text-gray-200" onClick={() => handleSortClick('rating')} title="点击按评级排序">
                  <span className="inline-block w-3.5 text-center">{sortKey === 'rating' ? (sortDir === 'asc' ? '▲' : '▼') : ''}</span>评级<span className="inline-block w-3.5" />
                </th>
              </tr>
            </thead>
            <tbody>
              {sortedItems.map((it, idx) => {
                const key = poolKey(it.ip, it.port);
                const isChecked = checked.has(key);
                const pending = speedPending.has(key);
                return (
                  <tr key={key} className={`border-b border-black/5 dark:border-white/5 hover:bg-black/[0.02] dark:hover:bg-white/[0.03] ${idx % 2 === 1 ? 'bg-[#F5F7FA] dark:bg-white/[0.02]' : ''}`}>
                    <td className="pl-4 py-2.5 text-center text-gray-400">{idx + 1}</td>
                    <td className="py-2.5 text-center">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => onToggleCheck(it)}
                        className="w-4 h-4 accent-[#007AFF]"
                      />
                    </td>
                    <td className="py-2.5 font-mono text-[13px] text-ios-blue">
                      {it.ip}
                    </td>
                    <td className="py-2.5 font-mono text-[13px] text-center">{it.port}</td>
                    <td className="py-2.5">
                      <span className="font-medium">{it.colo || '—'}</span>
                    </td>
                    <td className="py-2.5">{it.country}</td>
                    <td className="py-2.5 text-center">{it.latencyMs === undefined ? <span className="text-gray-400">—</span> : <span className="text-[#1f9d43]">{fmtMs(it.latencyMs)}ms</span>}</td>
                    <td className="py-2.5 text-center">
                      {it.speedMbps !== undefined
                        ? <>{it.speedMbps.toFixed(1)}<span className="text-gray-400"> MB/s</span></>
                        : pending
                          ? <span className="text-ios-blue text-xs inline-flex items-center gap-1"><Zap className="w-3 h-3" />测试中…</span>
                          : '—'}
                    </td>
                    <td className="py-2.5 text-center">{fmt(it.jitterMs, ' ms')}</td>
                    <td className="py-2.5 text-center">{it.lossPct === undefined ? '—' : `${Math.round(it.lossPct * 10) / 10}%`}</td>
                    <td className="py-2.5 text-center">
                      {it.rating === 0 ? (
                        <span className="text-gray-400" title="未测任何数据（已清除或未测），延迟测试/速度测试后恢复">—</span>
                      ) : (
                        <span className={`ios-pill ${ratingColor(it.rating)}`} title={ratingGradeLabel(it.rating)}>
                          {ratingGrade(it.rating)} {it.rating}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="px-4 py-2.5 text-xs text-gray-400 border-t border-black/5 dark:border-white/10">
        共 {items.length} 个 IP{filtered.length !== items.length && `，筛选后 ${filtered.length} 个`} · 评级 = 延迟 45% + 速度 30% + 抖动 15% + 丢包 10%，越高越好
      </div>
      {/* 池子右下角：裂变、保存到自定库（SHU 2026-12-03：从工具栏挪下来；已选计数不在这里显示，改放表头 IP 旁边） */}
      <div className="px-4 pt-2 pb-3 flex flex-wrap items-center justify-end gap-2 border-t border-black/5 dark:border-white/10">
        <button
          type="button" className="ios-btn-primary !py-1.5 !px-3.5"
          onClick={onFission}
          disabled={checked.size === 0}
        >
          <Split className="w-4 h-4" /> 裂变
        </button>
        {customLibs.length > 0 && (
          <>
            <select
              value={saveTargetLib}
              onChange={(e) => setSaveTargetLib(e.target.value)}
              className="ios-input-sm"
            >
              <option value="">选择自定库</option>
              {customLibs.map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
            <button type="button" className="ios-btn-gray" onClick={handleSaveToLib}>
              保存已选
            </button>
          </>
        )}
      </div>
    </section>
  );
}
