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
import { probeLocalAgent, speedSingle, latencySingle, probeSingle, AGENT_BUSY_ERROR } from './utils/localAgent';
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

  // ---- 探本地代理 ----
  const probeAgent = useCallback(async () => {
    const res = await probeLocalAgent();
    if (res.online) {
      setAgentBaseUrl(res.baseUrl);
      setAgentOnline(true);
      setAgentVersion(res.status.version || '');
    } else {
      setAgentBaseUrl(null);
      setAgentOnline(false);
    }
  }, []);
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
        // 队首测完（无论成败都移出），间隔分档（SHU 2026-12-03：每条 3 秒、每 5 条 10 秒、每 20 条 20 秒、每 50 条 1 分钟，防速度测试端限流；50 是 20 和 5 的倍数，先判 50 再判 20 再判 5）
        speedQueueRef.current = speedQueueRef.current.slice(1);
        setSpeedPending((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
        speedDoneRef.current += 1;
        setSpeedProgress({ done: speedDoneRef.current, total: speedTotalRef.current });
        if (speedQueueRef.current.length > 0) {
          const done = speedDoneRef.current;
          const gapMs = done % 50 === 0 ? 60000 : done % 20 === 0 ? 20000 : done % 5 === 0 ? 10000 : 3000;
          if (gapMs > 3000) logLine(`已测 ${done} 个，间隔 ${gapMs / 1000} 秒…`);
          await sleepGap(gapMs, speedPausedRef, speedStopRef, false);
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

  // ---- 精确延迟测试：勾选的 IP 分 3 轮跑，每轮把勾选的从头测一遍（SHU 2026-12-03 定；
  // 轮次跑法：一个 IP 连跑 3 次样本挤在一起没参照意义，改成每轮全测一遍）；
  // 每 100 个停 20 秒；第一轮跑完就显示延迟，抖动/丢包率等 3 轮跑完再算；
  // 每轮结束存一次库；过程日志写 retestLogs，面板里显示。 ----
  const [preciseRetesting, setPreciseRetesting] = useState(false);
  const [retestProgress, setRetestProgress] = useState<{ done: number; total: number; round: number } | null>(null);
  const [retestPaused, setRetestPaused] = useState(false);
  const retestPausedRef = useRef(false);
  const retestStopRef = useRef(false);
  const retestAbortRef = useRef<AbortController | null>(null);
  const [retestLogs, setRetestLogs] = useState<string[]>([]);
  const [speedLogs, setSpeedLogs] = useState<string[]>([]);
  const handlePreciseRetest = async () => {
    if (!agentBaseUrl || preciseRetesting) return;
    // 测勾选的 IP（SHU 2026-12-03：勾了 200 多个，延迟测试只跑前 20 个对不上）：
    // 目标 = 当前库里已勾选的 IP（勾选本身就是范围；表头全选只勾当前筛选，
    // 所以筛日本全选后再点延迟测试，测的就是这批日本 IP）；不再要求必须有延迟，
    // 清过数据的 IP 也能重新测（没延迟的排最后）。
    const targets = [...viewItems]
      .filter((it) => checked.has(poolKey(it.ip, it.port)))
      .sort((a, b) => (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999));
    if (!targets.length) { showToast('先勾选要延迟测试的 IP', 'info'); return; }
    const total = targets.length * 3;
    setPreciseRetesting(true);
    retestStopRef.current = false;
    retestPausedRef.current = false;
    setRetestPaused(false);
    setRetestProgress({ done: 0, total, round: 1 });
    setRetestLogs([]);
    // 日志：每次拨号返回直接记一行（成功记延迟，失败记一轮丢包），面板里显示
    const logLine = (msg: string) => {
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      setRetestLogs((prev) => [...prev, `${time} ${msg}`].slice(-200));
    };
    // 每 IP 各轮的延迟样本（带小数，优先用 agent 的 latencyF）；失败的轮次记丢包
    const samples = new Map<string, number[]>();
    const failedRounds = new Map<string, number>();
    let attempted = 0;
    let stopped = false;
    let stopRound = 1;
    const saveNow = async () => {
      if (currentLibrary === MAIN_POOL_NAME) {
        await saveLibrary(MAIN_POOL_NAME, mainPoolRef.current).catch(() => undefined);
      } else {
        await saveLibrary(currentLibrary, customItemsRef.current).catch(() => undefined);
      }
    };
    try {
      for (let round = 1; round <= 3; round++) {
        stopRound = round;
        setRetestProgress({ done: attempted, total, round });
        for (const item of targets) {
          if (retestStopRef.current) { stopped = true; break; }
          if (scanRunningRef.current) { showToast('扫描进行中，已停止延迟测试', 'info'); stopped = true; break; }
          if (!agentOnlineRef.current) { showToast('本地代理已断开，已停止延迟测试', 'error'); stopped = true; break; }
          if (retestPausedRef.current) {
            if (!(await waitWhilePaused(retestPausedRef, retestStopRef, true))) { stopped = true; break; }
          }
          const key = poolKey(item.ip, item.port);
          const controller = new AbortController();
          retestAbortRef.current = controller;
          try {
            const res = await latencySingle(agentBaseUrl, {
              host: item.ip, ip: item.ip, port: item.port, rounds: 1, timeoutMs: 3000,
            }, controller.signal);
            if (res.ok && (res.latencyF !== undefined || res.latency !== undefined)) {
              const sample = res.latencyF !== undefined ? res.latencyF : (res.latency as number);
              const arr = samples.get(key) ?? [];
              arr.push(sample);
              samples.set(key, arr);
              const best = Math.min(...arr);
              const isLastRound = round === 3;
              // 前两轮只更新延迟（最好一次）；最后一轮才算抖动/丢包率
              const patch: Partial<PoolItem> = {
                latencyMs: Math.round(best),
                latencies: arr,
              };
              if (isLastRound) {
                const fails = failedRounds.get(key) ?? 0;
                patch.jitterMs = arr.length >= 2
                  ? Math.round((Math.max(...arr) - Math.min(...arr)) * 10) / 10
                  : 0;
                patch.lossPct = (fails / 3) * 100;
              }
              const apply = (prev: PoolItem[]) => prev.map((it) =>
                poolKey(it.ip, it.port) === key ? toPoolItem({ ...it, ...patch }) : it,
              );
              if (currentLibrary === MAIN_POOL_NAME) {
                setMainPool(apply);
              } else {
                setCustomItems(apply);
              }
              logLine(
                isLastRound
                  ? `${item.ip}:${item.port} 第${round}轮 ${sample.toFixed(1)}ms，抖动 ${patch.jitterMs ?? 0}ms，丢包 ${Math.round((patch.lossPct ?? 0) * 10) / 10}%`
                  : `${item.ip}:${item.port} 第${round}轮 ${sample.toFixed(1)}ms`,
              );
            } else {
              // 本轮没拿到延迟（ok=false），记一轮丢包
              failedRounds.set(key, (failedRounds.get(key) ?? 0) + 1);
              logLine(`${item.ip}:${item.port} 第${round}轮 失败（记一轮丢包）`);
            }
          } catch (e) {
            // 点了停止：中断后直接退出；后端关了（连不上）：也直接停，别把剩下的一直跑完
            if (retestStopRef.current) { stopped = true; break; }
            if (e instanceof TypeError) { showToast('本地代理连接失败，已停止延迟测试', 'error'); stopped = true; break; }
            // 单个失败记一轮丢包（AGENT_BUSY、超时等），继续下一个
            failedRounds.set(key, (failedRounds.get(key) ?? 0) + 1);
            logLine(`${item.ip}:${item.port} 第${round}轮 失败（记一轮丢包）`);
          } finally {
            retestAbortRef.current = null;
          }
          if (retestStopRef.current) { stopped = true; break; }
          attempted++;
          setRetestProgress({ done: attempted, total, round });
          // 每 100 个停 20 秒（SHU 2026-12-03）：给 CF 喘口气；最后一条不用等；
          // 间隔里点了停止/扫描开始/代理断开，下一轮循环头的检查会接住并停下
          if (attempted % 100 === 0 && attempted < total) {
            logLine(`已测 ${attempted} 个，间隔 20 秒…`);
            await sleepGap(20000, retestPausedRef, retestStopRef, true);
          }
          await sleep(500);
        }
        if (stopped) break;
        await saveNow();
      }
      await saveNow();
      const done = samples.size;
      logLine(
        stopped ? `已停止延迟测试：${done}/${targets.length} 个已更新（第 ${stopRound} 轮）` : `精确延迟测试完成：${done}/${targets.length} 个已更新（3 轮）`,
      );
      showToast(
        stopped ? `已停止延迟测试：${done}/${targets.length} 个已更新（第 ${stopRound} 轮）` : `精确延迟测试完成：${done}/${targets.length} 个已更新（3 轮）`,
        stopped ? 'info' : 'success',
      );
    } finally {
      setPreciseRetesting(false);
      setRetestProgress(null);
      retestPausedRef.current = false;
      retestStopRef.current = false;
      setRetestPaused(false);
    }
  };

  // 延迟测试暂停 / 停止：停止中断正在跑的 /latency
  const toggleRetestPause = () => {
    if (!preciseRetesting) return;
    const next = !retestPausedRef.current;
    retestPausedRef.current = next;
    setRetestPaused(next);
  };
  const stopRetest = () => {
    if (!preciseRetesting) return;
    retestStopRef.current = true;
    retestPausedRef.current = false;
    setRetestPaused(false);
    retestAbortRef.current?.abort();
  };

  // ---- 单轮测延迟：只跑一轮，快速刷新勾选 IP 的延迟（SHU 2026-12-03：美国节点多，
  // 想快速过掉延迟高的；3 轮的延迟测试太慢）；只更新 latencyMs（显示的延迟），
  // 不碰 latencies/抖动/丢包率（那是 3 轮测试的活，评级门槛也不受影响；评级分会随新延迟重算，
  // 因为 toPoolItem 里 ratingOf 用的是当前 latencyMs）；失败的不改延迟，只记日志。
  // 每条间隔 300ms、每 100 个停 20 秒；过程日志写 singleLogs，面板里显示。 ----
  const [singleTesting, setSingleTesting] = useState(false);
  const [singleProgress, setSingleProgress] = useState<{ done: number; total: number } | null>(null);
  const [singlePaused, setSinglePaused] = useState(false);
  const singlePausedRef = useRef(false);
  const singleStopRef = useRef(false);
  const singleAbortRef = useRef<AbortController | null>(null);
  const [singleLogs, setSingleLogs] = useState<string[]>([]);
  const handleSingleLatency = async () => {
    if (!agentBaseUrl || singleTesting) return;
    // 目标 = 当前库里已勾选的 IP（和延迟测试、速度测试一个范围；按延迟排，没延迟的排最后）
    const targets = [...viewItems]
      .filter((it) => checked.has(poolKey(it.ip, it.port)))
      .sort((a, b) => (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999));
    if (!targets.length) { showToast('先勾选要单轮测延迟的 IP', 'info'); return; }
    const total = targets.length;
    setSingleTesting(true);
    singleStopRef.current = false;
    singlePausedRef.current = false;
    setSinglePaused(false);
    setSingleProgress({ done: 0, total });
    setSingleLogs([]);
    const logLine = (msg: string) => {
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      setSingleLogs((prev) => [...prev, `${time} ${msg}`].slice(-200));
    };
    let attempted = 0;
    let updated = 0;
    let stopped = false;
    const saveNow = async () => {
      if (currentLibrary === MAIN_POOL_NAME) {
        await saveLibrary(MAIN_POOL_NAME, mainPoolRef.current).catch(() => undefined);
      } else {
        await saveLibrary(currentLibrary, customItemsRef.current).catch(() => undefined);
      }
    };
    try {
      for (const item of targets) {
        if (singleStopRef.current) { stopped = true; break; }
        if (scanRunningRef.current) { showToast('扫描进行中，已停止单轮延迟', 'info'); stopped = true; break; }
        if (!agentOnlineRef.current) { showToast('本地代理已断开，已停止单轮延迟', 'error'); stopped = true; break; }
        if (singlePausedRef.current) {
          if (!(await waitWhilePaused(singlePausedRef, singleStopRef, true))) { stopped = true; break; }
        }
        const key = poolKey(item.ip, item.port);
        const controller = new AbortController();
        singleAbortRef.current = controller;
        try {
          const res = await latencySingle(agentBaseUrl, {
            host: item.ip, ip: item.ip, port: item.port, rounds: 1, timeoutMs: 3000,
          }, controller.signal);
          if (res.ok && (res.latencyF !== undefined || res.latency !== undefined)) {
            const sample = res.latencyF !== undefined ? res.latencyF : (res.latency as number);
            const patch: Partial<PoolItem> = { latencyMs: Math.round(sample) };
            const apply = (prev: PoolItem[]) => prev.map((it) =>
              poolKey(it.ip, it.port) === key ? toPoolItem({ ...it, ...patch }) : it,
            );
            if (currentLibrary === MAIN_POOL_NAME) {
              setMainPool(apply);
            } else {
              setCustomItems(apply);
            }
            updated++;
            logLine(`${item.ip}:${item.port} ${sample.toFixed(1)}ms`);
          } else {
            logLine(`${item.ip}:${item.port} 失败（延迟未改）`);
          }
        } catch (e) {
          // 点了停止：中断后直接退出；后端关了（连不上）：也直接停，别把剩下的一直跑完
          if (singleStopRef.current) { stopped = true; break; }
          if (e instanceof TypeError) { showToast('本地代理连接失败，已停止单轮延迟', 'error'); stopped = true; break; }
          logLine(`${item.ip}:${item.port} 失败（延迟未改）`);
        } finally {
          singleAbortRef.current = null;
        }
        if (singleStopRef.current) { stopped = true; break; }
        attempted++;
        setSingleProgress({ done: attempted, total });
        // 每 100 个停 20 秒（和延迟测试一个做法）；最后一条不用等
        if (attempted % 100 === 0 && attempted < total) {
          logLine(`已测 ${attempted} 个，间隔 20 秒…`);
          await sleepGap(20000, singlePausedRef, singleStopRef, true);
        }
        await sleep(300);
      }
      await saveNow();
      logLine(
        stopped ? `已停止单轮延迟：${updated}/${targets.length} 个已更新` : `单轮延迟完成：${updated}/${targets.length} 个已更新`,
      );
      showToast(
        stopped ? `已停止单轮延迟：${updated}/${targets.length} 个已更新` : `单轮延迟完成：${updated}/${targets.length} 个已更新`,
        stopped ? 'info' : 'success',
      );
    } finally {
      setSingleTesting(false);
      setSingleProgress(null);
      singlePausedRef.current = false;
      singleStopRef.current = false;
      setSinglePaused(false);
    }
  };

  // 单轮延迟暂停 / 停止：停止中断正在跑的 /latency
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
    singleAbortRef.current?.abort();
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
  const handleDeleteItems = async (items: PoolItem[]) => {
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
    showToast(`已删除 ${items.length} 个 IP`, 'success');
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
                ? `本地代理已连接（${agentBaseUrl}${agentVersion ? ` · v${agentVersion}` : ''}）`
                : '本地代理未连接：扫描、速度测试需要先启动本地代理（默认端口 13335）'}
            </p>
          </div>
          <button
            type="button"
            className="ios-btn-gray !px-2.5"
            onClick={handleProbeAgent}
            disabled={probing}
            title="重新检测本地代理"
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
            onClearMeasuredData={handleClearMeasuredData}
            onSaveToLibrary={handleSaveToLibrary}
            onFission={() => setFissionOpen(true)}
            onPreciseRetest={handlePreciseRetest}
            preciseRetesting={preciseRetesting}
            retestProgress={retestProgress}
            retestPaused={retestPaused}
            onRetestPauseToggle={toggleRetestPause}
            onRetestStop={stopRetest}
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
            retestLogs={retestLogs}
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
