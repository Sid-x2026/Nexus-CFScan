// Nexus-CFScan v2 优选池（主界面）
// 一张表：IP、机房、延迟、速度、抖动、丢包率、综合评级；每 IP 只有裂变、删除两个操作。

import { useEffect, useMemo, useState } from 'react';
import {
  Trash2, Split, Plus, Gauge, ChevronDown, ChevronUp, Pencil, X, Zap, Copy,
} from 'lucide-react';
import {
  MAIN_POOL_NAME, groupPoolByCountry, filterPool,
  poolKey, type PoolItem,
} from '../utils/pool';
import { ratingGradeLabel, ratingColor } from '../utils/rating';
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
  onSaveToLibrary: (items: PoolItem[], libName: string) => void;
  onTransferToLibrary: (items: PoolItem[], libName: string) => void;
  onFission: () => void;
  onPreciseRetest: () => void;
  preciseRetesting: boolean;
  onBatchSpeedTest: () => void;
  scanRunning: boolean;
  agentOnline: boolean;
  speedPending: Set<string>;
  toast: ToastFn;
}

type SortKey = 'rating' | 'latency' | 'speed';

export function PoolTable(props: PoolTableProps) {
  const {
    items, libraryName, libraryNames, onLibraryChange,
    onCreateLibrary, onRenameLibrary, onDeleteLibrary,
    checked, onToggleCheck, onToggleCheckAll, onDeleteItems,
    onSaveToLibrary, onTransferToLibrary, onFission, onPreciseRetest, preciseRetesting,
    onBatchSpeedTest,
    scanRunning, agentOnline, speedPending, toast,
  } = props;

  const [country, setCountry] = useState('');
  const [maxLatency, setMaxLatency] = useState('');
  const [minRating, setMinRating] = useState<number | undefined>(undefined);
  const [minSpeed, setMinSpeed] = useState<number | undefined>(undefined);
  const [sortKey, setSortKey] = useState<SortKey>('rating');
  const [managingLibs, setManagingLibs] = useState(false);
  const [newLibName, setNewLibName] = useState('');
  const [saveTargetLib, setSaveTargetLib] = useState('');
  const [transferTargetLib, setTransferTargetLib] = useState('');
  const [renamingLib, setRenamingLib] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 25;

  const customLibs = libraryNames.filter((n) => n !== MAIN_POOL_NAME);
  // 转移目标：只列自定库，排除当前库
  const transferLibs = customLibs.filter((n) => n !== libraryName);
  const countryGroups = useMemo(() => groupPoolByCountry(items), [items]);

  const filtered = useMemo(() => {
    const f = filterPool(items, {
      country: country || undefined,
      maxLatency: maxLatency ? parseInt(maxLatency, 10) : undefined,
      minRating,
      minSpeedMbps: minSpeed,
    });
    const sorted = [...f];
    if (sortKey === 'rating') sorted.sort((a, b) => b.rating - a.rating);
    if (sortKey === 'latency') sorted.sort((a, b) => (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999));
    if (sortKey === 'speed') sorted.sort((a, b) => (b.speedMbps ?? -1) - (a.speedMbps ?? -1));
    return sorted;
  }, [items, country, maxLatency, minRating, minSpeed, sortKey]);

  const checkedInView = filtered.filter((it) => checked.has(poolKey(it.ip, it.port)));
  const allChecked = filtered.length > 0 && checkedInView.length === filtered.length;

  // 分页：筛选条件或切换库时回到第 1 页
  useEffect(() => {
    setPage(1);
  }, [country, maxLatency, minRating, minSpeed, sortKey, libraryName]);
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const fmt = (v: number | undefined, suffix: string) =>
    v === undefined ? '—' : `${v}${suffix}`;
  const fmtMs = (v: number | undefined) =>
    v === undefined ? '—' : v < 10 ? v.toFixed(1) : String(Math.round(v));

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

  // 转移到自定库（移动）：只对当前筛选后可见的已勾选 IP 操作
  const handleTransfer = () => {
    if (transferLibs.length === 0) { toast('请先新建一个自定库', 'info'); return; }
    if (!checkedInView.length) { toast('请先勾选要转移的 IP', 'info'); return; }
    if (!transferTargetLib) { toast('请先选择目标自定库', 'info'); return; }
    if (!window.confirm(`确定把这 ${checkedInView.length} 个 IP 转移到「${transferTargetLib}」吗？目标库里相同 IP 会被覆盖，源库里会删除。`)) return;
    onTransferToLibrary(checkedInView, transferTargetLib);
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

  return (
    <section className="ios-card overflow-hidden">
      {/* 库切换 */}
      <div className="px-4 pt-4 pb-3">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex gap-2 overflow-x-auto flex-1 min-w-0">
            {libraryNames.map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => onLibraryChange(n)}
                className={`rounded-full px-3.5 py-1.5 text-sm font-medium whitespace-nowrap transition-colors ${
                  n === libraryName
                    ? 'bg-ios-blue text-white'
                    : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
                }`}
              >
                {n === MAIN_POOL_NAME ? '优选池' : n}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ios-btn-text"
            onClick={() => setManagingLibs(!managingLibs)}
          >
            {managingLibs ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            管理库
          </button>
        </div>
        <p className="text-xs text-gray-400 mt-2">
          {libraryName === MAIN_POOL_NAME
            ? '主库，固定不变（库名不能改、不能删），只能对里面的 IP 做裂变、删除。'
            : '自定库：好 IP 单独保存（复制，主库里还在）。可改名、可删。'}
          {speedPending.size > 0 && (
            <span className="text-ios-blue"> · 测速进行中（{speedPending.size} 个待测）</span>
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

      {/* 国家筛选 */}
      <div className="px-4 pb-3 border-t border-black/5 dark:border-white/10 pt-3">
        <div className="flex gap-2 overflow-x-auto">
          <button
            type="button"
            onClick={() => setCountry('')}
            className={`rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap ${
              !country ? 'bg-ios-blue text-white' : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
            }`}
          >
            全部（{items.length}）
          </button>
          {countryGroups.map((g) => (
            <button
              key={g.country}
              type="button"
              onClick={() => setCountry(g.country === country ? '' : g.country)}
              className={`rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap ${
                country === g.country ? 'bg-ios-blue text-white' : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
              }`}
            >
              {g.country}（{g.count}）
            </button>
          ))}
        </div>
      </div>

      {/* 筛选 + 排序 */}
      <div className="px-4 pb-3 flex flex-wrap items-center gap-2">
        <label className="text-xs text-gray-500 flex items-center gap-1">
          延迟 ≤
          <input
            type="number" min={1} value={maxLatency}
            onChange={(e) => setMaxLatency(e.target.value)}
            placeholder="不限"
            className="ios-input-sm w-20 text-center"
          />
          ms
        </label>
        <span className="text-xs text-gray-500">评级 ≥</span>
        <div className="ios-segmented">
          {[
            { label: '不限', v: undefined },
            { label: '40', v: 40 },
            { label: '60', v: 60 },
            { label: '80', v: 80 },
          ].map((o) => (
            <button
              key={o.label} type="button"
              aria-pressed={minRating === o.v}
              onClick={() => setMinRating(o.v)}
            >
              {o.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-gray-500">速度 ≥</span>
        <div className="ios-segmented">
          {[
            { label: '不限', v: undefined },
            { label: '1', v: 1 },
            { label: '5', v: 5 },
            { label: '10', v: 10 },
            { label: '20', v: 20 },
          ].map((o) => (
            <button
              key={o.label} type="button"
              aria-pressed={minSpeed === o.v}
              onClick={() => setMinSpeed(o.v)}
            >
              {o.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-gray-500 ml-auto">排序</span>
        <div className="ios-segmented">
          {([
            { label: '评级', v: 'rating' },
            { label: '延迟', v: 'latency' },
            { label: '速度', v: 'speed' },
          ] as { label: string; v: SortKey }[]).map((o) => (
            <button key={o.v} type="button" aria-pressed={sortKey === o.v} onClick={() => setSortKey(o.v)}>
              {o.label}
            </button>
          ))}
        </div>
      </div>

      {/* 工具栏 */}
      <div className="px-4 pb-3 flex flex-wrap items-center gap-2 border-t border-black/5 dark:border-white/10 pt-3">
        <label className="flex items-center gap-1.5 text-sm cursor-pointer select-none">
          <input
            type="checkbox"
            checked={allChecked}
            onChange={(e) => onToggleCheckAll(filtered, e.target.checked)}
            className="w-4 h-4 accent-[#007AFF]"
          />
          全选
        </label>
        <span className="text-xs text-gray-400">已选 {checked.size} 个（跨库）</span>
        <div className="flex gap-2 ml-auto flex-wrap">
          <button
            type="button" className="ios-btn-primary !py-1.5 !px-3.5"
            onClick={onFission}
            disabled={checked.size === 0}
          >
            <Split className="w-4 h-4" /> 裂变
          </button>
          <button
            type="button" className="ios-btn-gray"
            onClick={onPreciseRetest}
            disabled={preciseRetesting || scanRunning || !agentOnline}
            title="对池子顶部 20 个（按延迟）跑 3 轮延迟复测，补抖动、丢包率，评级更准"
          >
            <Gauge className="w-4 h-4" /> {preciseRetesting ? '复测中…' : '延迟复测'}
          </button>
          <button
            type="button" className="ios-btn-gray"
            onClick={onBatchSpeedTest}
            disabled={speedPending.size > 0 || scanRunning || !agentOnline}
            title="对池子顶部 20 个（按延迟）批量测速（下载速度），顺序跑"
          >
            <Zap className="w-4 h-4" /> {speedPending.size > 0 ? '测速中…' : '测速'}
          </button>
          <button
            type="button" className="ios-btn-gray"
            onClick={handleCopySelected}
            disabled={checkedInView.length === 0}
            title="复制当前筛选后已勾选的 IP，每行一个 IP:port"
          >
            <Copy className="w-4 h-4" /> 复制
          </button>
          <button type="button" className="ios-btn-danger" onClick={handleDeleteSelected} disabled={checked.size === 0}>
            <Trash2 className="w-4 h-4" /> 删除
          </button>
        </div>
      </div>

      {/* 保存到自定库 */}
      {customLibs.length > 0 && (
        <div className="px-4 pb-3 flex items-center gap-2">
          <span className="text-xs text-gray-500">保存到自定库：</span>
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
        </div>
      )}

      {/* 转移到自定库（移动：目标库同 IP 覆盖，源库删除） */}
      <div className="px-4 pb-3 flex items-center gap-2">
        <span className="text-xs text-gray-500">转移到自定库：</span>
        <select
          value={transferTargetLib}
          onChange={(e) => setTransferTargetLib(e.target.value)}
          className="ios-input-sm"
        >
          <option value="">选择自定库</option>
          {transferLibs.map((n) => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
        <button type="button" className="ios-btn-gray" onClick={handleTransfer}>
          转移已选
        </button>
        <span className="text-xs text-gray-400">移动：目标库同 IP 覆盖，源库删除</span>
      </div>

      {/* 表格 */}
      <div className="overflow-x-auto border-t border-black/5 dark:border-white/10">
        {filtered.length === 0 ? (
          <div className="px-4 py-10 text-center text-sm text-gray-400">
            {items.length === 0
              ? '池子还是空的。去上面「发现新 IP」扫一段，合格的会自动进来。'
              : '没有符合筛选条件的 IP。'}
          </div>
        ) : (
          <table className="w-full text-sm min-w-[720px]">
            <thead>
              <tr className="text-left text-xs text-gray-400 border-b border-black/5 dark:border-white/10">
                <th className="pl-4 py-2.5 w-10"></th>
                <th className="py-2.5">IP</th>
                <th className="py-2.5">机房</th>
                <th className="py-2.5 text-right">延迟</th>
                <th className="py-2.5 text-right">速度</th>
                <th className="py-2.5 text-right">抖动</th>
                <th className="py-2.5 text-right">丢包率</th>
                <th className="py-2.5 text-right">评级</th>
                <th className="py-2.5 pr-4 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.map((it) => {
                const key = poolKey(it.ip, it.port);
                const isChecked = checked.has(key);
                const pending = speedPending.has(key);
                return (
                  <tr key={key} className="border-b border-black/5 dark:border-white/5 hover:bg-black/[0.02] dark:hover:bg-white/[0.03]">
                    <td className="pl-4 py-2.5">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => onToggleCheck(it)}
                        className="w-4 h-4 accent-[#007AFF]"
                      />
                    </td>
                    <td className="py-2.5 font-mono text-[13px]">
                      {it.ip}
                      <span className="text-gray-400">:{it.port}</span>
                      {it.segTag && (
                        <span className="block text-[11px] text-gray-400 font-sans">{it.segTag}</span>
                      )}
                    </td>
                    <td className="py-2.5">
                      <span className="font-medium">{it.colo || '—'}</span>
                      <span className="block text-xs text-gray-400">{it.country}</span>
                    </td>
                    <td className="py-2.5 text-right">{fmtMs(it.latencyMs)}<span className="text-gray-400 text-xs"> ms</span></td>
                    <td className="py-2.5 text-right">
                      {it.speedMbps !== undefined
                        ? <>{it.speedMbps.toFixed(1)}<span className="text-gray-400 text-xs"> MB/s</span></>
                        : pending
                          ? <span className="text-ios-blue text-xs inline-flex items-center gap-1"><Zap className="w-3 h-3" />测速中…</span>
                          : '—'}
                    </td>
                    <td className="py-2.5 text-right">{fmt(it.jitterMs, ' ms')}</td>
                    <td className="py-2.5 text-right">{fmt(it.lossPct, '%')}</td>
                    <td className="py-2.5 text-right">
                      <span className={`ios-pill ${ratingColor(it.rating)}`} title={ratingGradeLabel(it.rating)}>
                        {it.rating}
                      </span>
                    </td>
                    <td className="py-2.5 pr-4 text-right whitespace-nowrap">
                      <button
                        type="button" className="ios-btn-text"
                        onClick={() => { if (!isChecked) onToggleCheck(it); onFission(); }}
                        title="勾选该 IP 并打开裂变"
                      >
                        裂变
                      </button>
                      <button
                        type="button" className="ios-btn-text text-ios-red"
                        onClick={() => {
                          if (window.confirm(`确定从「${libraryName}」删除 ${it.ip}:${it.port} 吗？`)) {
                            onDeleteItems([it]);
                          }
                        }}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {/* 分页：一页 25 个 */}
      {totalPages > 1 && (
        <div className="px-4 py-2.5 flex items-center justify-center gap-2 border-t border-black/5 dark:border-white/10">
          <button
            type="button" className="ios-btn-gray !py-1 !px-3"
            disabled={safePage <= 1}
            onClick={() => setPage(safePage - 1)}
          >
            上一页
          </button>
          <span className="text-xs text-gray-500">第 {safePage} / 共 {totalPages} 页</span>
          <button
            type="button" className="ios-btn-gray !py-1 !px-3"
            disabled={safePage >= totalPages}
            onClick={() => setPage(safePage + 1)}
          >
            下一页
          </button>
        </div>
      )}
      <div className="px-4 py-2.5 text-xs text-gray-400 border-t border-black/5 dark:border-white/10">
        共 {items.length} 个 IP{filtered.length !== items.length && `，筛选后 ${filtered.length} 个`} · 评级 = 延迟 40% + 速度 30% + 抖动 20% + 丢包 10%，越高越好
      </div>
    </section>
  );
}
