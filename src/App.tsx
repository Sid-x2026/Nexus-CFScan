// Nexus-CFScan v2 主界面
// 结构：发现新 IP → 优选池（主）→ 订阅。登录态与旧版一致（JWT_SECRET）。

import { useCallback, useEffect, useRef, useState } from 'react';
import { Moon, Sun, Gauge, RefreshCw } from 'lucide-react';
import { Login } from './components/Login';
import { useToast } from './components/Toast';
import { PoolTable } from './components/PoolTable';
import { Discover } from './components/Discover';
import { FissionPanel } from './components/FissionPanel';
import { SubList } from './components/SubList';
import {
  MAIN_POOL_NAME, loadLibrary, saveLibrary, loadLibraryNames,
  deleteLibrary, mergePool, poolKey, toPoolItem, type PoolItem,
} from './utils/pool';
import { loadSettings, saveSettings, SPEED_URL, type V2Settings } from './utils/settings';
import {
  loadBlacklist, saveBlacklist, type BlacklistMap,
} from './utils/blacklist';
import {
  loadCustomBlacklist, saveCustomBlacklist, addToCustomBlacklist,
  type CustomBlacklistMap,
} from './utils/customBlacklist';
import { probeLocalAgent, probeAgentUrl, speedSingle, latencySingle, probeSingle, AGENT_BUSY_ERROR } from './utils/localAgent';
import type { ScanResult } from './utils/scanner';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export default function App() {
  const { showToast } = useToast();
  const [authed, setAuthed] = useState(() => {
    try { return localStorage.getItem('auth_token') === 'true'; } catch { return false; }
  });
  const [dark, setDark] = useState(() => {
    try { return localStorage.getItem('CFSCAN_THEME') === 'dark'; } catch { return false; }
  });

  // 设置 / 黑名单
  const [settings, setSettings] = useState<V2Settings>(() => loadSettings());
  const [blacklist, setBlacklist] = useState<BlacklistMap>(() => loadBlacklist());
  const [customBlacklist, setCustomBlacklist] = useState<CustomBlacklistMap>(() => loadCustomBlacklist());

  // 本地代理
  const [agentBaseUrl, setAgentBaseUrl] = useState<string | null>(null);
  const [agentOnline, setAgentOnline] = useState(false);
  const [agentVersion, setAgentVersion] = useState('');

  // 池子
  const [mainPool, setMainPool] = useState<PoolItem[]>([]);
  const [poolLoading, setPoolLoading] = useState(true);
  const [libraryNames, setLibraryNames] = useState<string[]>([MAIN_POOL_NAME]);
  const [currentLibrary, setCurrentLibrary] = useState<string>(MAIN_POOL_NAME);
  const [customItems, setCustomItems] = useState<PoolItem[]>([]);
  const [checked, setChecked] = useState<Map<string, PoolItem>>(new Map());
  const [scanRunning, setScanRunning] = useState(false);

  // 裂变 / 订阅
  const [fissionOpen, setFissionOpen] = useState(false);
  const [subRefreshKey, setSubRefreshKey] = useState(0);

  // 手动速度测试队列
  const [speedPending, setSpeedPending] = useState<Set<string>>(new Set());
  // 手动速度测试：暂停/停止（停止清空队列并中断正在跑的 /speed，后端随之停下）
  const speedPausedRef = useRef(false);
  const speedStopRef = useRef(false);
  const speedAbortRef = useRef<AbortController | null>(null);
  const speedTotalRef = useRef(0);
  const speedDoneRef = useRef(0);
  const [speedProgress, setSpeedProgress] = useState<{ done: number; total: number } | null>(null);
  const [speedPaused, setSpeedPaused] = useState(false);
  const speedQueueRef = useRef<PoolItem[]>([]);
  const speedWorkerRef = useRef(false);
  const scanRunningRef = useRef(false);
  const agentBaseUrlRef = useRef<string | null>(null);
  const agentOnlineRef = useRef(false);
  const mainPoolRef = useRef<PoolItem[]>([]);
  const customItemsRef = useRef<PoolItem[]>([]);
  const currentLibraryRef = useRef<string>(MAIN_POOL_NAME);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveCustomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  scanRunningRef.current = scanRunning;
  agentBaseUrlRef.current = agentBaseUrl;
  agentOnlineRef.current = agentOnline;
  mainPoolRef.current = mainPool;
  customItemsRef.current = customItems;
  currentLibraryRef.current = currentLibrary;

  const viewItems = currentLibrary === MAIN_POOL_NAME ? mainPool : customItems;

  // 暂停等待：返回 false 表示该停了（点了停止 / 代理断开；breakOnScan 时扫描开始也停）
  const waitWhilePaused = async (
    pausedRef: { current: boolean },
    stopRef: { current: boolean },
    breakOnScan: boolean,
  ): Promise<boolean> => {
    while (pausedRef.current) {
      if (stopRef.current || !agentOnlineRef.current) return false;
      if (breakOnScan && scanRunningRef.current) return false;
      await sleep(300);
    }
    return true;
  };

  // 分段睡（用于每 100 个停 20 秒的间隔）：每 300ms 检查一次停止/暂停/扫描/代理；
  // 停了、扫描开始或代理断开就提前结束（返回 false），暂停则等在这里；正常睡满返回 true。
  const sleepGap = async (
    ms: number,
    pausedRef: { current: boolean },
    stopRef: { current: boolean },
    breakOnScan: boolean,
  ): Promise<boolean> => {
    const slices = Math.ceil(ms / 300);
    for (let i = 0; i < slices; i++) {
      if (stopRef.current || !agentOnlineRef.current) return false;
      if (breakOnScan && scanRunningRef.current) return false;
      if (pausedRef.current) {
        if (!(await waitWhilePaused(pausedRef, stopRef, breakOnScan))) return false;
      }
      await sleep(300);
    }
    return true;
  };

  // ---- 主题 ----
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    try { localStorage.setItem('CFSCAN_THEME', dark ? 'dark' : 'light'); } catch { /* 忽略 */ }
  }, [dark]);

  // ---- 登录过期自愈 ----
  useEffect(() => {
    const handler = () => setAuthed(false);
    window.addEventListener('auth:expired', handler);
    return () => window.removeEventListener('auth:expired', handler);
  }, []);

  // ---- 探本地代理（SHU 2026-12-05：自定义探针优先，填了就用填的地址；留空才自动探测本机 agent）----
  const probeAgent = useCallback(async () => {
    const custom = (settings.customProbeUrl || '').trim().replace(/\/+$/, '');
    if (custom) {
      const res = await probeAgentUrl(custom);
      if (res.online) {
        setAgentBaseUrl(res.baseUrl);
        setAgentOnline(true);
        setAgentVersion(res.status.version || '');
      } else {
        setAgentBaseUrl(null);
        setAgentOnline(false);
        setAgentVersion('');
      }
      return;
    }
    const res = await probeLocalAgent();
    if (res.online) {
      setAgentBaseUrl(res.baseUrl);
      setAgentOnline(true);
      setAgentVersion(res.status.version || '');
    } else {
      setAgentBaseUrl(null);
      setAgentOnline(false);
      setAgentVersion('');
    }
  }, [settings.customProbeUrl]);
  // 手动刷新：只有点刷新按钮时才转圈，自动 30 秒轮询不触发
  const [probing, setProbing] = useState(false);
  const handleProbeAgent = async () => {
    setProbing(true);
    try { await probeAgent(); } finally { setProbing(false); }
  };
  useEffect(() => {
    if (!authed) return;
    probeAgent();
    const timer = setInterval(probeAgent, 30000);
    return () => clearInterval(timer);
  }, [authed, probeAgent]);

  // ---- 池子加载 ----
  const loadPool = useCallback(async () => {
    setPoolLoading(true);
    try {
      const [names, pool] = await Promise.all([loadLibraryNames(), loadLibrary(MAIN_POOL_NAME)]);
      setLibraryNames(names);
      setMainPool(pool);
    } catch {
      showToast('优选池加载失败', 'error');
    } finally {
      setPoolLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!authed) return;
    loadPool();
  }, [authed, loadPool]);

  // ---- 切库 ----
  const handleLibraryChange = async (name: string) => {
    setCurrentLibrary(name);
    if (name === MAIN_POOL_NAME) return;
    try {
      const items = await loadLibrary(name);
      setCustomItems(items);
    } catch {
      showToast('加载自定库失败', 'error');
      setCustomItems([]);
    }
  };

  // ---- 设置 / 黑名单变更 ----
  const handleSettingsChange = (s: V2Settings) => {
    setSettings(s);
    saveSettings(s);
  };
  const handleBlacklistChange = (m: BlacklistMap) => {
    setBlacklist(m);
    saveBlacklist(m);
  };
  const handleCustomBlacklistChange = (m: CustomBlacklistMap) => {
    setCustomBlacklist(m);
    saveCustomBlacklist(m);
  };

  // ---- 池子勾选的 IP 加入自定义黑名单，并从池子删掉（SHU 2026-12-05：测速不合格、不想要的 IP） ----
  const handleAddPoolToCustomBlacklist = async (items: PoolItem[]) => {
    if (items.length === 0) return;
    const { map: next, added } = addToCustomBlacklist(customBlacklist, items.map((it) => ({
      ip: it.ip, colo: it.colo, country: it.country, source: 'pool' as const,
    })));
    handleCustomBlacklistChange(next);
    await handleDeleteItems(items, true);
    showToast(`已加入自定义黑名单（新增 ${added} 个），并从池子删除 ${items.length} 个`, 'success');
  };

  // ---- 主库保存（防抖，省 KV 写入次数） ----
  const saveMainPoolSoon = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveLibrary(MAIN_POOL_NAME, mainPoolRef.current).catch(() => {
        showToast('优选池保存失败', 'error');
      });
    }, 5000);
  }, [showToast]);

  // ---- 当前自定库保存（防抖，速度测试更新自定库里的 IP 时用） ----
  const saveCustomSoon = useCallback(() => {
    const name = currentLibraryRef.current;
    if (name === MAIN_POOL_NAME) return;
    if (saveCustomTimerRef.current) clearTimeout(saveCustomTimerRef.current);
    saveCustomTimerRef.current = setTimeout(() => {
      saveLibrary(name, customItemsRef.current).catch(() => {
        showToast('自定库保存失败', 'error');
      });
    }, 5000);
  }, [showToast]);

  // ---- 新扫到的合格 IP 进优选池（只进池，不自动测速度，速度测试手动点） ----
  const handleQualified = useCallback((results: ScanResult[], segTag: string) => {
    const incoming = results.map((r) => ({ ...r, segTag: r.segTag || segTag }));
    setMainPool((prev) => mergePool(prev, incoming));
    saveMainPoolSoon();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveMainPoolSoon]);

  // ---- 手动速度测试队列（顺序后台跑，每条间隔 2.5 秒、每 10 条再停 20 秒；扫描进行中时暂停） ----
  function enqueueSpeedTests(items: PoolItem[]) {
    const queue = speedQueueRef.current;
    const queuedKeys = new Set(queue.map((it) => poolKey(it.ip, it.port)));
    const toAdd = items.filter((it) => !queuedKeys.has(poolKey(it.ip, it.port)));
    if (!toAdd.length) return;
    speedQueueRef.current = [...queue, ...toAdd];
    setSpeedPending((prev) => {
      const next = new Set(prev);
      for (const it of toAdd) next.add(poolKey(it.ip, it.port));
      return next;
    });
    runSpeedWorker();
  }

  async function runSpeedWorker() {
    if (speedWorkerRef.current) return;
    speedWorkerRef.current = true;
    let consecutiveFailures = 0;
    // 日志：每条测完记一行，面板里显示
    const logLine = (msg: string) => {
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      setSpeedLogs((prev) => [...prev, `${time} ${msg}`].slice(-200));
    };
    try {
      while (speedQueueRef.current.length > 0) {
        // 点了停止：立刻退出（队列已在 stopSpeed 里清空）
        if (speedStopRef.current) break;
        // 点了暂停：等在这里，停止 / 代理断开可打断；扫描开始不打断，等扫描结束
        if (speedPausedRef.current) {
          if (!(await waitWhilePaused(speedPausedRef, speedStopRef, false))) break;
        }
        // 扫描进行中时暂停，等扫描结束再测（agent 同一时间只跑一个任务）
        if (scanRunningRef.current) {
          await sleep(5000);
          continue;
        }
        const baseUrl = agentBaseUrlRef.current;
        if (!baseUrl) {
          // 后端关了：别再空转，直接清掉队列和进度（否则前面一直显示“测试中”）
          if (!agentOnlineRef.current) {
            showToast('本地代理已断开，已停止速度测试', 'error');
            speedQueueRef.current = [];
            setSpeedPending(new Set());
            setSpeedProgress(null);
            break;
          }
          await sleep(5000);
          continue;
        }
        const item = speedQueueRef.current[0];
        const key = poolKey(item.ip, item.port);
        const controller = new AbortController();
        speedAbortRef.current = controller;
        try {
          const res = await speedSingle(baseUrl, {
            host: item.ip, ip: item.ip, port: item.port, speedUrl: SPEED_URL,
          }, controller.signal);
          consecutiveFailures = 0;
          if (res.ok && res.speedMbps !== undefined) {
            // 主库和自定库都按 key 更新（同一 IP 可能同时在两个库里）
            const applySpeed = (prev: PoolItem[]) => prev.map((it) =>
              poolKey(it.ip, it.port) === key ? toPoolItem({ ...it, speedMbps: res.speedMbps }) : it,
            );
            setMainPool(applySpeed);
            setCustomItems(applySpeed);
            saveMainPoolSoon();
            saveCustomSoon();
            logLine(`${item.ip}:${item.port} ${res.speedMbps.toFixed(1)} MB/s`);
          } else {
            // 失败行带上 agent 的具体原因（SHU 2026-12-03：429 直接显示“测速限流”，一眼分清是不是限流）
            logLine(`${item.ip}:${item.port} 速度测试失败（${res.error ?? '无速度'}）`);
          }
        } catch (e) {
          // 点了停止：中断后直接退出，别再按“连续失败”报一次错
          if (speedStopRef.current) break;
          consecutiveFailures++;
          if (e instanceof Error && e.message === AGENT_BUSY_ERROR) {
            // agent 正忙（在扫），等一会儿再试，不计入失败
            consecutiveFailures = 0;
            logLine(`${item.ip}:${item.port} agent 正忙，5 秒后重试`);
            await sleep(5000);
            continue;
          }
          logLine(`${item.ip}:${item.port} 速度测试失败（${e instanceof Error ? e.message : '未知错误'}）`);
          if (consecutiveFailures >= 3) {
            showToast('速度测试连续失败，已暂停（可能本地代理断开）', 'error');
            speedQueueRef.current = [];
            setSpeedPending(new Set());
            break;
          }
        } finally {
          speedAbortRef.current = null;
        }
        // 队首测完（无论成败都移出），每条间隔 500ms（SHU 2026-12-04：测速改自家 R2 文件后不再限流，分档长停取消，只留 500ms 让连接缓一下）
        speedQueueRef.current = speedQueueRef.current.slice(1);
        setSpeedPending((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
        speedDoneRef.current += 1;
        setSpeedProgress({ done: speedDoneRef.current, total: speedTotalRef.current });
        if (speedQueueRef.current.length > 0) {
          await sleepGap(500, speedPausedRef, speedStopRef, false);
        }
      }
    } finally {
      // 结束记一行：停了还是跑完了，完成数/总数一看就知道
      logLine(
        speedStopRef.current
          ? `已停止速度测试：${speedDoneRef.current}/${speedTotalRef.current} 个`
          : `速度测试结束：${speedDoneRef.current}/${speedTotalRef.current} 个`,
      );
      speedWorkerRef.current = false;
      setSpeedProgress(null);
      speedDoneRef.current = 0;
      speedTotalRef.current = 0;
      // 队列跑空时把库最终状态存一次
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveLibrary(MAIN_POOL_NAME, mainPoolRef.current).catch(() => undefined);
      if (saveCustomTimerRef.current) clearTimeout(saveCustomTimerRef.current);
      const lib = currentLibraryRef.current;
      if (lib !== MAIN_POOL_NAME) {
        saveLibrary(lib, customItemsRef.current).catch(() => undefined);
      }
    }
  }

  const [speedLogs, setSpeedLogs] = useState<string[]>([]);

  // ---- 延迟测试：按钮旁有轮数输入（默认 3 轮，1–5 轮，存设置里）；点一次就按轮数连跑，
// 每轮把勾选的 IP 从头测一遍（SHU 2026-12-05 定：旧的单轮延迟 + 固定的 3 轮延迟测试
// 合并成这一个，轮数可填）。每轮都是一轮单轮延迟（纯 TCP 拨号，不发 HTTP/TLS 请求，
// 不触发 CF 限流），样本攒进 latencies（只留最近 5 个，SHU 2026-12-05 定：不管扫多少次，
// 取最近 2 到 5 次的数据算）；第 2 个样本起算抖动（最大-最小，单个离群慢样本不计入），
// 丢包率按最近 5 次的成败算（失败数/窗口长度，不叠加，失败会随新跑成功清掉）。
// 并发 5、间隔 0（SHU 2026-12-05）；每轮结束存一次库；过程日志写 singleLogs，面板里显示。 ----
const [singleTesting, setSingleTesting] = useState(false);
const [singleProgress, setSingleProgress] = useState<{ done: number; total: number; round: number; rounds: number } | null>(null);
const [singlePaused, setSinglePaused] = useState(false);
const singlePausedRef = useRef(false);
const singleStopRef = useRef(false);
const singleAbortRef = useRef<Set<AbortController>>(new Set());
const [singleLogs, setSingleLogs] = useState<string[]>([]);
// 最近 5 次成败（丢包窗口），按 IP:port 记，会话内有效；丢包率本身存 PoolItem，持久化。
// 刷新后窗口为空时，按池子里现有的 lossPct 补一个 5 次窗口（失败数 + 成功数凑满 5 次），窗口不断档。
const singleOutcomesRef = useRef<Map<string, boolean[]>>(new Map());
const handleSingleLatency = async () => {
  if (!agentBaseUrl || singleTesting) return;
  // 目标 = 当前库里已勾选的 IP（和速度测试一个范围；按延迟排，没延迟的排最后）
  const targets = [...viewItems]
    .filter((it) => checked.has(poolKey(it.ip, it.port)))
    .sort((a, b) => (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999));
  if (!targets.length) { showToast('先勾选要延迟测试的 IP', 'info'); return; }
  const rounds = Math.min(5, Math.max(1, Math.round(settings.latencyRounds || 3)));
  const total = targets.length * rounds;
  setSingleTesting(true);
  singleStopRef.current = false;
  singlePausedRef.current = false;
  setSinglePaused(false);
  setSingleProgress({ done: 0, total, round: 1, rounds });
  setSingleLogs([]);
  const logLine = (msg: string) => {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    setSingleLogs((prev) => [...prev, `${time} ${msg}`].slice(-200));
  };
  let attempted = 0;
  let updated = 0;
  let stopped = false;
  let currentRound = 1;
  // 丢包窗口：刷新后为空时，按池子里现有的 lossPct 补一个 5 次窗口（失败数 + 成功数凑满 5 次），不断档；
  // 没测过的（lossPct 为空）窗口留空，等实测结果进来再算
  targets.forEach((item) => {
    const key = poolKey(item.ip, item.port);
    if (singleOutcomesRef.current.has(key)) return;
    if (item.lossPct === undefined) {
      singleOutcomesRef.current.set(key, []);
      return;
    }
    const failCount = Math.max(0, Math.min(5, Math.round((item.lossPct / 100) * 5)));
    singleOutcomesRef.current.set(key, [
      ...Array(failCount).fill(false),
      ...Array(5 - failCount).fill(true),
    ]);
  });
  // 记一轮成败，返回按最近 5 次算出的丢包率（失败数/窗口长度，1 位小数）
  const recordOutcome = (key: string, ok: boolean): number => {
    const arr = singleOutcomesRef.current.get(key) ?? [];
    arr.push(ok);
    const next = arr.slice(-5);
    singleOutcomesRef.current.set(key, next);
    const fails = next.filter((v) => !v).length;
    return next.length === 0 ? 0 : Math.round((fails / next.length) * 1000) / 10;
  };
  const saveNow = async () => {
    if (currentLibrary === MAIN_POOL_NAME) {
      await saveLibrary(MAIN_POOL_NAME, mainPoolRef.current).catch(() => undefined);
    } else {
      await saveLibrary(currentLibrary, customItemsRef.current).catch(() => undefined);
    }
  };
  const abortAll = () => {
    singleAbortRef.current.forEach((c) => c.abort());
    singleAbortRef.current.clear();
  };
  const applyToPool = (apply: (prev: PoolItem[]) => PoolItem[]) => {
    if (currentLibrary === MAIN_POOL_NAME) {
      setMainPool(apply);
    } else {
      setCustomItems(apply);
    }
  };
  try {
    for (let round = 1; round <= rounds; round++) {
      if (stopped) break;
      currentRound = round;
      setSingleProgress({ done: attempted, total, round, rounds });
      let nextIndex = 0;
      const worker = async () => {
        while (true) {
          if (singleStopRef.current || stopped) return;
          if (scanRunningRef.current) {
            showToast('扫描进行中，已停止延迟测试', 'info');
            stopped = true;
            abortAll();
            return;
          }
          if (!agentOnlineRef.current) {
            showToast('本地代理已断开，已停止延迟测试', 'error');
            stopped = true;
            abortAll();
            return;
          }
          if (singlePausedRef.current) {
            if (!(await waitWhilePaused(singlePausedRef, singleStopRef, true))) { stopped = true; return; }
          }
          const item = targets[nextIndex++];
          if (!item) return;
          const key = poolKey(item.ip, item.port);
          const controller = new AbortController();
          singleAbortRef.current.add(controller);
          try {
            const res = await latencySingle(agentBaseUrl, {
              host: item.ip, ip: item.ip, port: item.port, rounds: 1, timeoutMs: 3000,
            }, controller.signal);
            if (res.ok && (res.latencyF !== undefined || res.latency !== undefined)) {
              const sample = res.latencyF !== undefined ? res.latencyF : (res.latency as number);
              const lossPct = recordOutcome(key, true);
              applyToPool((prev) => prev.map((it) => {
                if (poolKey(it.ip, it.port) !== key) return it;
                const latencies = [...(it.latencies ?? []), sample].slice(-5);
                const patch: Partial<PoolItem> = {
                  latencyMs: Math.round(Math.min(...latencies)),
                  latencies,
                  lossPct,
                };
                if (latencies.length >= 2) {
                  // 抖动 = 最大-最小；但单个极端慢样本（比如某次拨号卡了 2 秒）会把抖动拉到上千，
                  // 不能代表这个 IP 的真实稳定性：3 个以上样本时，最大样本如果比次大样本大 2 倍以上
                  // 且高出 100ms 以上，就按次大样本算（单个离群值不计入抖动）。
                  const sorted = [...latencies].sort((a, b) => a - b);
                  const min = sorted[0];
                  let max = sorted[sorted.length - 1];
                  if (sorted.length >= 3) {
                    const secondMax = sorted[sorted.length - 2];
                    if (max > secondMax * 2 && max - secondMax > 100) max = secondMax;
                  }
                  patch.jitterMs = Math.round((max - min) * 10) / 10;
                }
                return toPoolItem({ ...it, ...patch });
              }));
              updated++;
              logLine(`${item.ip}:${item.port} 第${round}轮 ${sample.toFixed(1)}ms`);
            } else {
              const lossPct = recordOutcome(key, false);
              applyToPool((prev) => prev.map((it) =>
                poolKey(it.ip, it.port) === key ? toPoolItem({ ...it, lossPct }) : it,
              ));
              logLine(`${item.ip}:${item.port} 第${round}轮 失败（记一轮丢包）`);
            }
          } catch (e) {
            // 点了停止：中断后直接退出；后端关了（连不上）：也直接停，别把剩下的一直跑完
            if (singleStopRef.current || stopped) { stopped = true; return; }
            if (e instanceof TypeError) {
              showToast('本地代理连接失败，已停止延迟测试', 'error');
              stopped = true;
              abortAll();
              return;
            }
            // 单个失败记一轮丢包（AGENT_BUSY、超时等），继续下一个
            const lossPct = recordOutcome(key, false);
            applyToPool((prev) => prev.map((it) =>
              poolKey(it.ip, it.port) === key ? toPoolItem({ ...it, lossPct }) : it,
            ));
            logLine(`${item.ip}:${item.port} 第${round}轮 失败（记一轮丢包）`);
          } finally {
            singleAbortRef.current.delete(controller);
          }
          if (singleStopRef.current || stopped) return;
          attempted++;
          setSingleProgress({ done: attempted, total, round, rounds });
        }
      };
      // 并发 5：纯 TCP 拨号，不发 HTTP/TLS 请求，不触发 CF 限流（SHU 2026-12-05）
      await Promise.all(Array.from({ length: Math.min(5, targets.length) }, () => worker()));
      if (stopped) break;
      await saveNow();
    }
    await saveNow();
    logLine(
      stopped ? `已停止延迟测试：${updated}/${total} 个已更新（第 ${currentRound} 轮）` : `延迟测试完成：${updated}/${total} 个已更新（${rounds} 轮）`,
    );
    showToast(
      stopped ? `已停止延迟测试：${updated}/${total} 个已更新` : `延迟测试完成：${updated}/${total} 个已更新（${rounds} 轮）`,
      stopped ? 'info' : 'success',
    );
  } finally {
    setSingleTesting(false);
    setSingleProgress(null);
    singlePausedRef.current = false;
    singleStopRef.current = false;
    setSinglePaused(false);
    singleAbortRef.current.clear();
  }
};

// 延迟测试暂停 / 停止：停止中断正在跑的 /latency
const toggleSinglePause = () => {
  if (!singleTesting) return;
  const next = !singlePausedRef.current;
  singlePausedRef.current = next;
  setSinglePaused(next);
};
const stopSingle = () => {
  if (!singleTesting) return;
  singleStopRef.current = true;
  singlePausedRef.current = false;
  setSinglePaused(false);
  singleAbortRef.current.forEach((c) => c.abort());
  singleAbortRef.current.clear();
};

  // ---- 机房定位：对机房未知的 IP 逐个调 /probe 重拿机房（手动，无重试） ----
  const [reidentifying, setReidentifying] = useState(false);
  const [reidentifyProgress, setReidentifyProgress] = useState<{ done: number; total: number } | null>(null);
  const [reidentifyLogs, setReidentifyLogs] = useState<string[]>([]);
  const [reidentifyPaused, setReidentifyPaused] = useState(false);
  const reidentifyPausedRef = useRef(false);
  const reidentifyStopRef = useRef(false);
  const reidentifyAbortRef = useRef<AbortController | null>(null);
  const handleReidentifyColo = async (items: PoolItem[]) => {
    if (!agentBaseUrl || reidentifying) return;
    if (scanRunningRef.current) { showToast('扫描进行中，请等扫描结束再定位', 'info'); return; }
    const targets = items.filter((it) => !it.colo);
    if (!targets.length) { showToast('没有机房未知的 IP', 'info'); return; }
    setReidentifying(true);
    reidentifyStopRef.current = false;
    reidentifyPausedRef.current = false;
    setReidentifyPaused(false);
    setReidentifyProgress({ done: 0, total: targets.length });
    setReidentifyLogs([]);
    // 日志由前端在每次探针返回时直接记（agent 的 /probe 只在失败时写日志，成功的不写）
    const logLine = (msg: string) => {
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      setReidentifyLogs((prev) => [...prev, `${time} ${msg}`].slice(-200));
    };
    const bumpDone = () => setReidentifyProgress((prev) => (prev ? { ...prev, done: prev.done + 1 } : prev));
    let updated = 0;
    let stillUnknown = 0;
    let failed = 0;
    let stopped = false;
    let doneCount = 0;
    try {
      for (const item of targets) {
        if (reidentifyStopRef.current) { stopped = true; logLine('已停止机房定位'); break; }
        if (scanRunningRef.current) {
          showToast('扫描进行中，已停止机房定位', 'info');
          logLine(`${item.ip}:${item.port} → 扫描开始，已停止机房定位`);
          stopped = true;
          break;
        }
        if (!agentOnlineRef.current) {
          showToast('本地代理已断开，已停止机房定位', 'error');
          logLine('本地代理已断开，已停止机房定位');
          stopped = true;
          break;
        }
        if (reidentifyPausedRef.current) {
          if (!(await waitWhilePaused(reidentifyPausedRef, reidentifyStopRef, true))) { stopped = true; logLine('已停止机房定位'); break; }
        }
        const key = poolKey(item.ip, item.port);
        const controller = new AbortController();
        reidentifyAbortRef.current = controller;
        try {
          const res = await probeSingle(agentBaseUrl, {
            host: item.ip, ip: item.ip, port: item.port, probeHost: settings.probeHost.trim(),
          }, controller.signal);
          if (res.ok && res.colo) {
            // toPoolItem 按新机房重算国家和地区；country 传 undefined 强制重算（别留旧的「未知」）
            const next: PoolItem = toPoolItem({ ...item, colo: res.colo, country: undefined });
            const applyColo = (prev: PoolItem[]) => prev.map((it) =>
              poolKey(it.ip, it.port) === key ? next : it,
            );
            setMainPool(applyColo);
            setCustomItems(applyColo);
            updated++;
            logLine(`${item.ip}:${item.port} → ${res.colo} ${next.country}`);
          } else if (res.ok) {
            // 握手通了但 trace 还是没拿到机房
            stillUnknown++;
            logLine(`${item.ip}:${item.port} → 仍未定位到机房`);
          } else {
            failed++;
            logLine(`${item.ip}:${item.port} → 探针失败`);
          }
        } catch (e) {
          // 点了停止：中断后直接退出；后端关了（连不上）：也直接停，别把剩下的一直跑完
          if (reidentifyStopRef.current) { stopped = true; logLine(`${item.ip}:${item.port} → 已停止机房定位`); break; }
          if (e instanceof Error && e.message === AGENT_BUSY_ERROR) {
            showToast('扫描进行中，请等扫描结束再定位', 'info');
            logLine(`${item.ip}:${item.port} → 扫描进行中，已停止机房定位`);
            stopped = true;
            break;
          }
          if (e instanceof TypeError) {
            showToast('本地代理连接失败，已停止机房定位', 'error');
            logLine('本地代理连接失败，已停止机房定位');
            stopped = true;
            break;
          }
          failed++;
          logLine(`${item.ip}:${item.port} → 探针失败`);
        } finally {
          reidentifyAbortRef.current = null;
        }
        if (reidentifyStopRef.current) { stopped = true; logLine('已停止机房定位'); break; }
        bumpDone();
        doneCount++;
        // 每 50 个停 20 秒（SHU 2026-12-05）：/probe 做 TLS 握手 + trace，跑多了有 429 风险，
        // 停一下让 CF 的限流窗口清掉；走 sleepGap，停顿里暂停/停止/扫描/断线都能马上响应
        if (doneCount % 50 === 0 && doneCount < targets.length) {
          logLine(`已定位 ${doneCount} 个，间隔 20 秒…`);
          if (!(await sleepGap(20000, reidentifyPausedRef, reidentifyStopRef, true))) { stopped = true; break; }
        }
        await sleep(500);
      }
      if (updated > 0) {
        saveMainPoolSoon();
        saveCustomSoon();
      }
      const parts = [`定位到机房 ${updated} 个`];
      if (stillUnknown > 0) parts.push(`${stillUnknown} 个仍未定位到`);
      if (failed > 0) parts.push(`${failed} 个探针失败`);
      showToast(stopped ? `已停止机房定位：${parts.join('，')}` : `机房定位完成：${parts.join('，')}`, stopped ? 'info' : updated > 0 ? 'success' : 'info');
    } finally {
      setReidentifying(false);
      reidentifyPausedRef.current = false;
      reidentifyStopRef.current = false;
      setReidentifyPaused(false);
    }
  };

  // 机房定位暂停 / 停止：停止中断正在跑的 /probe，后端随之停下
  const toggleReidentifyPause = () => {
    if (!reidentifying) return;
    const next = !reidentifyPausedRef.current;
    reidentifyPausedRef.current = next;
    setReidentifyPaused(next);
  };
  const stopReidentify = () => {
    if (!reidentifying) return;
    reidentifyStopRef.current = true;
    reidentifyPausedRef.current = false;
    setReidentifyPaused(false);
    reidentifyAbortRef.current?.abort();
  };

  // ---- 批量速度测试：勾选的 IP 手动测速度，复用速度测试队列顺序跑 ----
  const handleBatchSpeedTest = () => {
    if (!agentBaseUrl) { showToast('本地代理未连接', 'error'); return; }
    if (speedPending.size > 0) return;
    const targets = [...viewItems]
      .filter((it) => checked.has(poolKey(it.ip, it.port)))
      .sort((a, b) => (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999));
    if (!targets.length) { showToast('先勾选要速度测试的 IP', 'info'); return; }
    speedStopRef.current = false;
    speedPausedRef.current = false;
    setSpeedPaused(false);
    speedTotalRef.current = targets.length;
    speedDoneRef.current = 0;
    setSpeedProgress({ done: 0, total: targets.length });
    setSpeedLogs([]);
    enqueueSpeedTests(targets);
    showToast(`已加入速度测试队列：${targets.length} 个`, 'success');
  };

  // 速度测试暂停 / 停止：停止立刻清空队列并中断正在跑的 /speed
  const toggleSpeedPause = () => {
    if (!speedProgress) return;
    const next = !speedPausedRef.current;
    speedPausedRef.current = next;
    setSpeedPaused(next);
  };
  const stopSpeed = () => {
    if (!speedProgress) return;
    speedStopRef.current = true;
    speedPausedRef.current = false;
    setSpeedPaused(false);
    speedAbortRef.current?.abort();
    speedQueueRef.current = [];
    setSpeedPending(new Set());
    setSpeedProgress(null);
    showToast('已停止速度测试', 'info');
  };

  // ---- 勾选 ----
  const handleToggleCheck = (item: PoolItem) => {
    setChecked((prev) => {
      const next = new Map(prev);
      const key = poolKey(item.ip, item.port);
      if (next.has(key)) next.delete(key);
      else next.set(key, item);
      return next;
    });
  };
  const handleToggleCheckAll = (items: PoolItem[], checkedAll: boolean) => {
    setChecked((prev) => {
      if (checkedAll) {
        // 全选 = 只选当前库+当前筛选这批，之前在其它库/筛选里勾的不要带上
        // （隐藏的不算；否则上面「未知 21 个」，这里却显示 45 个）。
        // 单个勾选仍是累加的，跨库裂变靠单个勾选来攒。
        const next = new Map<string, PoolItem>();
        for (const it of items) next.set(poolKey(it.ip, it.port), it);
        return next;
      }
      const next = new Map(prev);
      for (const it of items) next.delete(poolKey(it.ip, it.port));
      return next;
    });
  };

  // ---- 删除 ----
  const handleDeleteItems = async (items: PoolItem[], silent = false) => {
    const keys = new Set(items.map((it) => poolKey(it.ip, it.port)));
    if (currentLibrary === MAIN_POOL_NAME) {
      const next = mainPool.filter((it) => !keys.has(poolKey(it.ip, it.port)));
      setMainPool(next);
      await saveLibrary(MAIN_POOL_NAME, next).catch(() => showToast('保存失败', 'error'));
    } else {
      const next = customItems.filter((it) => !keys.has(poolKey(it.ip, it.port)));
      setCustomItems(next);
      await saveLibrary(currentLibrary, next).catch(() => showToast('保存失败', 'error'));
    }
    setChecked((prev) => {
      const next = new Map(prev);
      for (const k of keys) next.delete(k);
      return next;
    });
    if (!silent) showToast(`已删除 ${items.length} 个 IP`, 'success');
  };

  // ---- 清除实测数据：勾选 IP 的延迟/抖动/丢包/速度/评级清掉，回到未测状态（IP 本身和机房保留，可再延迟测试/速度测试） ----
  const handleClearMeasuredData = async (items: PoolItem[]) => {
    const keys = new Set(items.map((it) => poolKey(it.ip, it.port)));
    const clear = (prev: PoolItem[]) => prev.map((it) =>
      keys.has(poolKey(it.ip, it.port))
        ? toPoolItem({ ...it, latencyMs: undefined, latencies: undefined, jitterMs: undefined, lossPct: undefined, speedMbps: undefined })
        : it,
    );
    if (currentLibrary === MAIN_POOL_NAME) {
      const next = clear(mainPool);
      setMainPool(next);
      await saveLibrary(MAIN_POOL_NAME, next).catch(() => showToast('保存失败', 'error'));
    } else {
      const next = clear(customItems);
      setCustomItems(next);
      await saveLibrary(currentLibrary, next).catch(() => showToast('保存失败', 'error'));
    }
    showToast(`已清除 ${items.length} 个 IP 的延迟、抖动、丢包、速度和评级`, 'success');
  };

  // ---- 保存到自定库（复制，主库里还在） ----
  const handleSaveToLibrary = async (items: PoolItem[], libName: string) => {
    try {
      const existing = await loadLibrary(libName);
      const merged = mergePool(existing, items);
      await saveLibrary(libName, merged);
      if (libName === currentLibrary) setCustomItems(merged);
      showToast(`已保存 ${items.length} 个 IP 到「${libName}」`, 'success');
    } catch {
      showToast('保存到自定库失败', 'error');
    }
  };

  // ---- 库管理 ----
  const handleCreateLibrary = async (name: string) => {
    try {
      await saveLibrary(name, []);
      setLibraryNames((prev) => [...prev, name]);
    } catch {
      showToast('创建自定库失败', 'error');
    }
  };
  const handleRenameLibrary = async (oldName: string, newName: string) => {
    try {
      const items = await loadLibrary(oldName);
      await saveLibrary(newName, items);
      await deleteLibrary(oldName);
      setLibraryNames((prev) => prev.map((n) => (n === oldName ? newName : n)));
      if (currentLibrary === oldName) {
        setCurrentLibrary(newName);
        setCustomItems(items);
      }
      showToast(`已改名「${oldName}」→「${newName}」`, 'success');
    } catch {
      showToast('改名失败', 'error');
    }
  };
  const handleDeleteLibrary = async (name: string) => {
    try {
      await deleteLibrary(name);
      setLibraryNames((prev) => prev.filter((n) => n !== name));
      if (currentLibrary === name) {
        setCurrentLibrary(MAIN_POOL_NAME);
        setCustomItems([]);
      }
      showToast(`已删除自定库「${name}」`, 'success');
    } catch {
      showToast('删除自定库失败', 'error');
    }
  };

  if (!authed) {
    return <Login onLogin={() => setAuthed(true)} />;
  }

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 backdrop-blur bg-ios-gray/80 dark:bg-black/80 border-b border-black/5 dark:border-white/10">
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center gap-3">
          <img src="/img/logo.svg" alt="Nexus-CFScan" className="w-8 h-8" />
          <div className="flex-1 min-w-0">
            <h1 className="font-bold text-base leading-tight">Nexus-CFScan <span className="text-xs font-medium text-gray-400">v2 · 优选池</span></h1>
            <p className="text-xs text-gray-400 truncate">
              {agentOnline
                ? `探针已连接（${agentBaseUrl}${agentVersion ? ` · v${agentVersion}` : ''}）`
                : settings.customProbeUrl.trim()
                  ? `自定义探针未连接：${settings.customProbeUrl.trim()} 连不上，检查该 agent 是否在跑`
                  : '本地代理未连接：扫描、速度测试需要先启动本地代理（默认端口 13335）'}
            </p>
          </div>
          <button
            type="button"
            className="ios-btn-gray !px-2.5"
            onClick={handleProbeAgent}
            disabled={probing}
            title="重新检测探针"
          >
            <RefreshCw className={`w-4 h-4 ${probing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            className="ios-btn-gray"
            onClick={() => setDark(!dark)}
            title={dark ? '切换到浅色' : '切换到深色'}
          >
            {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 py-5 space-y-5">
        <Discover
          agentBaseUrl={agentBaseUrl}
          agentOnline={agentOnline}
          settings={settings}
          onSettingsChange={handleSettingsChange}
          onQualified={handleQualified}
          onScanStateChange={setScanRunning}
          toast={showToast}
          blacklist={blacklist}
          onBlacklistChange={handleBlacklistChange}
          customBlacklist={customBlacklist}
          onCustomBlacklistChange={handleCustomBlacklistChange}
        />

        {poolLoading ? (
          <div className="ios-card p-10 text-center text-sm text-gray-400">
            <Gauge className="w-6 h-6 animate-pulse mx-auto mb-2" />
            正在加载优选池…
          </div>
        ) : (
          <PoolTable
            items={viewItems}
            libraryName={currentLibrary}
            libraryNames={libraryNames}
            onLibraryChange={handleLibraryChange}
            onCreateLibrary={handleCreateLibrary}
            onRenameLibrary={handleRenameLibrary}
            onDeleteLibrary={handleDeleteLibrary}
            checked={checked}
            onToggleCheck={handleToggleCheck}
            onToggleCheckAll={handleToggleCheckAll}
            onDeleteItems={handleDeleteItems}
            onAddToCustomBlacklist={handleAddPoolToCustomBlacklist}
            onClearMeasuredData={handleClearMeasuredData}
            onSaveToLibrary={handleSaveToLibrary}
            onFission={() => setFissionOpen(true)}
            latencyRounds={settings.latencyRounds}
            onLatencyRoundsChange={(n) => handleSettingsChange({ ...settings, latencyRounds: n })}
            probeHost={settings.probeHost}
            onProbeHostChange={(host) => handleSettingsChange({ ...settings, probeHost: host })}
            onSingleLatency={handleSingleLatency}
            singleTesting={singleTesting}
            singleProgress={singleProgress}
            singlePaused={singlePaused}
            onSinglePauseToggle={toggleSinglePause}
            onSingleStop={stopSingle}
            onBatchSpeedTest={handleBatchSpeedTest}
            speedProgress={speedProgress}
            speedPaused={speedPaused}
            onSpeedPauseToggle={toggleSpeedPause}
            onSpeedStop={stopSpeed}
            onReidentifyColo={handleReidentifyColo}
            reidentifying={reidentifying}
            reidentifyProgress={reidentifyProgress}
            reidentifyPaused={reidentifyPaused}
            onReidentifyPauseToggle={toggleReidentifyPause}
            onReidentifyStop={stopReidentify}
            reidentifyLogs={reidentifyLogs}
            singleLogs={singleLogs}
            speedLogs={speedLogs}
            scanRunning={scanRunning}
            agentOnline={agentOnline}
            speedPending={speedPending}
            toast={showToast}
          />
        )}

        <SubList refreshKey={subRefreshKey} toast={showToast} />

        <footer className="text-center text-xs text-gray-400 pt-2 pb-6">
          Nexus-CFScan v2 · 优选池 + 流水线 · 扫描只测本地到 CF 边缘 · 订阅快照存于 KV（单包 500KB 上限）
        </footer>
      </main>

      {fissionOpen && (
        <FissionPanel
          checked={checked}
          onClose={() => setFissionOpen(false)}
          onCreated={() => setSubRefreshKey((k) => k + 1)}
          toast={showToast}
        />
      )}
    </div>
  );
}
