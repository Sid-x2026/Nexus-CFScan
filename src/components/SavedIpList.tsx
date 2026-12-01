import { useState, useEffect, useMemo, useRef } from 'react';
import { getScenes, getSceneResults, saveResults, deleteScene } from '../api';
import { getLatencyColor, ScanResult, SOURCE_LABELS } from '../utils/scanner';
import {
    probeLocalAgent, probeSingle, speedSingle, latencySingle, DEFAULT_AGENT_PORT, AGENT_BUSY_ERROR,
    type SingleProbeResult, type SingleSpeedResult, type SingleLatencyResult,
} from '../utils/localAgent';
import { getColoName } from '../utils/colo';
import { useToast } from './Toast';
import { useConfirm } from './ConfirmDialog'; // Import Trash2 and RotateCw
import { ListChecks, Trash2, RotateCw, FileText, File, Copy, ChevronDown, ChevronUp, MoveRight } from 'lucide-react';
import { RegionDisplay } from './RegionDisplay';

/** 与 ScannerConfig 的扫描参数共用同一个 localStorage 键：测延迟沿用其中的轮次/超时/方式 */
const SCAN_PARAMS_KEY = 'CF_SCAN_PARAMS';

/** 与 ScannerConfig 的探针域名输入框共用同一个 localStorage 键 */
const PROBE_HOST_KEY = 'CF_PROBE_HOST';

// Type for data stored in KV, which does not include `isAvailable`
interface SavedIpData {
    ip: string;
    port: number;
    latency: number;
    colo?: string;
    domain?: boolean; // 是否为域名源
    latencies?: number[];
    lossPct?: number;
    jitterMs?: number;
    speedMbps?: number;
    source?: 'cf' | 'cm' | 'domain' | 'third';
    /** 域名源解析出的实际连接 IP（保存时随结果一起存入） */
    resolvedIp?: string;
}
interface FlatIpItem extends SavedIpData {
    sceneName: string;
}

export function SavedIpList() {
    const [items, setItems] = useState<FlatIpItem[]>([]);
    const [loading, setLoading] = useState(false);
    /** IP仓库：下拉单选，一次只看一个库；'all' 为全部库（默认，和原来全选一致），值记在浏览器里 */
    const [selectedScene, setSelectedScene] = useState<string>(() => {
        try { return localStorage.getItem('CF_SAVED_SCENE') || 'all'; } catch { return 'all'; }
    });
    const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set());
    /** 探针域名：节点域名（如 jpagxr.sidns.xyz），下面测试时后端用它当 SNI 做
     *  连通性探针；留空用 speed.cloudflare.com。值记在浏览器里，和扫描页共用。 */
    const [probeHost, setProbeHost] = useState<string>(
        () => { try { return localStorage.getItem(PROBE_HOST_KEY) || ''; } catch { return ''; } }
    );
    useEffect(() => {
        try { localStorage.setItem(PROBE_HOST_KEY, probeHost.trim()); } catch { /* 忽略 */ }
    }, [probeHost]);
    /** 场景管理面板是否展开：列出每个场景的名字和个数，可直接删除场景 */
    const [showSceneManage, setShowSceneManage] = useState(false);
    /** 另存为：把勾选的 IP 另存成一个新场景名，点了按钮弹出框输入名字 */
    const [saveAsName, setSaveAsName] = useState('');
    const [isSavingAs, setIsSavingAs] = useState(false);
    const [showSaveAsModal, setShowSaveAsModal] = useState(false);
    /** 转移：把勾选的 IP 移到一个新场景名，原场景里不再保留这些 IP */
    const [moveName, setMoveName] = useState('');
    const [isMoving, setIsMoving] = useState(false);
    const [showMoveModal, setShowMoveModal] = useState(false);
    /** 地区筛选：下拉选一个机房代码（NRT/HKG/ICN…），只看该地区的 IP；'all' 为全部 */
    const [selectedRegion, setSelectedRegion] = useState<string>('all');
    /** 表头排序：点一下按该列升序，再点一下降序；默认按延迟升序（和原来一致） */
    type SortKey = 'ip' | 'port' | 'latency' | 'lossPct' | 'jitterMs' | 'speedMbps' | 'colo' | 'scene' | 'probe';
    const [sortKey, setSortKey] = useState<SortKey>('latency');
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
    const toggleSort = (key: SortKey) => {
        if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
        else {
            setSortKey(key);
            setSortDir('asc');
        }
    };
    const sortArrow = (key: SortKey) => (sortKey === key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '');
    /** 延迟上限筛选：只显示延迟 ≤ 该值的 IP（高于该值的不显示）；留空为不过滤，值记在浏览器里 */
    const [latencyMax, setLatencyMax] = useState<string>(() => {
        try { return localStorage.getItem('CF_SAVED_LATENCY_MAX') || ''; } catch { return ''; }
    });
    /** 下载速度下限筛选：只显示速度 ≥ 该值的 IP；没测过速度的不算达标，也隐藏；值记在浏览器里 */
    const [speedMin, setSpeedMin] = useState<string>(() => {
        try { return localStorage.getItem('CF_SAVED_SPEED_MIN') || ''; } catch { return ''; }
    });
    /** 抖动上限筛选：只显示抖动 ≤ 该值的 IP；没测过抖动的不算达标，也隐藏；值记在浏览器里 */
    const [jitterMax, setJitterMax] = useState<string>(() => {
        try { return localStorage.getItem('CF_SAVED_JITTER_MAX') || ''; } catch { return ''; }
    });
    // 已保存列表平时不常翻，支持收起；状态记在浏览器里，默认展开
    const [collapsed, setCollapsed] = useState(() => {
        try { return localStorage.getItem('CF_SAVED_LIST_COLLAPSED') === '1'; } catch { return false; }
    });
    const { showToast } = useToast();
    const { confirm } = useConfirm();

    // ---------- 批量按需测试（勾选 + 右上角探针测延迟 / 测抖动 / 一键测下载速度） ----------
    interface RowTest {
        probe?: SingleProbeResult;
        speed?: SingleSpeedResult;
        latency?: SingleLatencyResult;
        testing?: 'probe' | 'speed' | 'latency';
    }
    const [rowTests, setRowTests] = useState<Record<string, RowTest>>({});
    /** 正在跑的批量测试：种类 + 进度（已完成 / 总数） */
    const [batchKind, setBatchKind] = useState<'probe' | 'latency' | 'speed' | 'jitter' | null>(null);
    const [batchDone, setBatchDone] = useState(0);
    const [batchTotal, setBatchTotal] = useState(0);
    /** 测延迟当前是第几遍 / 共几遍（3 遍拉开时间测，抖动才准）；探针/测速不用 */
    const [batchPass, setBatchPass] = useState(0);
    const [batchRounds, setBatchRounds] = useState(0);
    /** 取消批量测试：点取消后不再测新的，正在测的测完就停，已测完的照常写回 */
    const cancelRef = useRef(false);
    const [cancelling, setCancelling] = useState(false);
    const handleCancelBatch = () => {
        if (batchKind === null) return;
        cancelRef.current = true;
        setCancelling(true);
    };
    /** 本批测延迟攒下的新延迟：整批跑完一次性写回已保存数据，避免 4 并发各写各的互相覆盖 */
    const latencyUpdates = useRef<Record<string, { latency: number; latencies?: number[]; lossPct?: number; jitterMs?: number }>>({});
    /** 本批测下载速度攒下的新速度：整批跑完一次性写回已保存数据（和测延迟同一套路，失败的行不更新） */
    const speedUpdates = useRef<Record<string, { speedMbps: number }>>({});
    // 本地后端地址：首次测试时用 probeLocalAgent 自行探测并记住，
    // 与 ScannerConfig / ScannerResults 共用同一后端（默认 13335）。
    const [agentBase, setAgentBase] = useState<string | null>(null);

    const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

    const itemKey = (item: FlatIpItem) => `${item.ip}:${item.port}#${item.sceneName}`;

    const getAgentBase = async (): Promise<string | null> => {
        if (agentBase) return agentBase;
        const port = Number(localStorage.getItem('LOCAL_AGENT_PORT') || '') || DEFAULT_AGENT_PORT;
        const r = await probeLocalAgent(port);
        if (!r.online) {
            showToast('本地后端未连接，请先启动本地后端', 'error');
            return null;
        }
        setAgentBase(r.baseUrl);
        return r.baseUrl;
    };

    /** 整轮扫描进行中时不测：先查 /status，收到后端 409 也一样处理 */
    const checkBusy = async (base: string): Promise<boolean> => {
        try {
            const res = await fetch(`${base}/status`);
            const s = await res.json() as { running?: boolean };
            if (s?.running) {
                showToast('请等扫描结束再测', 'warning');
                return true;
            }
        } catch {
            // 查不到就交给后端 409 判断
        }
        return false;
    };

    /** 旧版本地后端没有 /latency、/speed、/probe 接口：先用一个空请求探一下，
     *  404 就直接提示重编重启，别让整批几十个全报失败还看不出原因。
     *  接口存在时空请求只会回 400（缺 IP/端口），不算失败。 */
    const checkEndpoint = async (base: string, path: '/latency' | '/speed' | '/probe'): Promise<boolean> => {
        try {
            const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            if (res.status === 404) {
                showToast('本地后端太旧，没有这个接口：请先覆盖 main.go、跑 build.bat 重编、再重启 exe', 'error');
                return false;
            }
            return true;
        } catch {
            return true;
        }
    };

    const readProbeHost = (): string => {
        try { return (localStorage.getItem(PROBE_HOST_KEY) || '').trim(); } catch { return ''; }
    };

    /** 测延迟固定 3 轮、超时 3000ms：下面精选要 3 遍拉开时间测抖动，
     *  不再沿用扫描页的参数（扫描已是 1 轮粗筛）。方式仍读扫描页的设置。 */
    const readLatencyParams = (): { rounds: number; timeoutMs: number; scanMode: 'tcping' | 'httping' } => {
        let scanMode: 'tcping' | 'httping' = 'tcping';
        try {
            const raw = localStorage.getItem(SCAN_PARAMS_KEY);
            if (raw) {
                const p = JSON.parse(raw);
                if (p.scanMode === 'httping') scanMode = 'httping';
            }
        } catch { /* 忽略 */ }
        return { rounds: 3, timeoutMs: 3000, scanMode };
    };

    /**
     * 本批测延迟攒下的新延迟一次性写回：更新列表里的延迟/丢包/抖动并按新延迟重排，
     * 再把涉及的场景整场景覆盖保存。失败的行不更新，留着旧值。
     */
    const persistLatencyUpdates = async (): Promise<number> => {
        const updates = latencyUpdates.current;
        const keys = Object.keys(updates);
        if (keys.length === 0) return 0;
        latencyUpdates.current = {};
        const nextItems = items.map(it => {
            const u = updates[itemKey(it)];
            // 只写更新里有的字段：测延迟单轮只给延迟和采样，丢包/抖动缺省时保留旧值
            return u ? { ...it, latency: u.latency, latencies: u.latencies, lossPct: u.lossPct ?? it.lossPct, jitterMs: u.jitterMs ?? it.jitterMs } : it;
        });
        setItems(nextItems);
        const scenes = new Set(nextItems.filter(it => updates[itemKey(it)]).map(it => it.sceneName));
        for (const scene of scenes) {
            const sceneItems = nextItems.filter(i => i.sceneName === scene).map(({ sceneName, ...rest }) => rest);
            await saveResults(scene, sceneItems as ScanResult[], 'overwrite');
        }
        return keys.length;
    };

    /**
     * 本批测下载速度攒下的新速度一次性写回：更新列表里的速度，
     * 再把涉及的场景整场景覆盖保存。失败的行不更新，留着旧值。
     */
    const persistSpeedUpdates = async (): Promise<number> => {
        const updates = speedUpdates.current;
        const keys = Object.keys(updates);
        if (keys.length === 0) return 0;
        speedUpdates.current = {};
        const nextItems = items.map(it => {
            const u = updates[itemKey(it)];
            return u ? { ...it, speedMbps: u.speedMbps } : it;
        });
        setItems(nextItems);
        const scenes = new Set(nextItems.filter(it => updates[itemKey(it)]).map(it => it.sceneName));
        for (const scene of scenes) {
            const sceneItems = nextItems.filter(i => i.sceneName === scene).map(({ sceneName, ...rest }) => rest);
            await saveResults(scene, sceneItems as ScanResult[], 'overwrite');
        }
        return keys.length;
    };

    /**
     * 测其中一行（不触发整轮扫描；探针/测速只显示结果不改数据。
     * 批量测探针走 runProbeBatch（只探针 1 轮）、测延迟走 runLatencyBatch（单轮）、测抖动走 runJitterBatch（3 遍），
     * 这里 latency 分支只作保留，成功后仍把新延迟攒起来供 persistLatencyUpdates 写回）。
     * 返回 false 表示后端正忙（409），调用方应停止整批；其它单条失败
     * 只记为不通 / 测速失败 / 测延迟失败，不中断整批。
     */
    const runSingleTest = async (item: FlatIpItem, kind: 'probe' | 'speed' | 'latency', base: string): Promise<boolean> => {
        const key = itemKey(item);
        setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: kind } }));
        const latencyParams = kind === 'latency' ? readLatencyParams() : null;
        const req = {
            host: item.ip,
            ip: item.resolvedIp || item.ip,
            port: item.port,
            probeHost: readProbeHost(),
            speedUrl: 'auto',
            timeoutMs: latencyParams ? latencyParams.timeoutMs : 5000,
            ...(latencyParams ? { scanMode: latencyParams.scanMode, rounds: latencyParams.rounds } : {}),
        };
        try {
            if (kind === 'probe') {
                const res = await probeSingle(base, req);
                setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined, probe: res } }));
            } else if (kind === 'latency') {
                const res = await latencySingle(base, req);
                setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined, latency: res } }));
                if (res.ok && res.latency !== undefined) {
                    latencyUpdates.current[key] = { latency: res.latency, latencies: res.latencies, lossPct: res.lossPct, jitterMs: res.jitterMs };
                }
            } else {
                const res = await speedSingle(base, req);
                setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined, speed: res } }));
                if (res.ok && res.speedMbps !== undefined) {
                    speedUpdates.current[key] = { speedMbps: res.speedMbps };
                    // 测完一个显示一个：不用等整批跑完，速度列立刻刷新
                    setItems((prev) => prev.map((it) => itemKey(it) === key ? { ...it, speedMbps: res.speedMbps } : it));
                } else {
                    // 测速失败按速度 0 算，写回后排序按最慢，不影响排序；429 不重试，直接显示测速限流
                    speedUpdates.current[key] = { speedMbps: 0 };
                    setItems((prev) => prev.map((it) => itemKey(it) === key ? { ...it, speedMbps: 0 } : it));
                }
            }
            return true;
        } catch (e) {
            if (e instanceof Error && e.message === AGENT_BUSY_ERROR) {
                setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined } }));
                return false;
            }
            setRowTests(prev => ({
                ...prev,
                [key]: {
                    ...prev[key],
                    testing: undefined,
                    ...(kind === 'probe'
                        ? { probe: { ok: false, error: e instanceof Error ? e.message : '未知错误' } }
                        : kind === 'latency'
                            ? { latency: { ok: false, error: e instanceof Error ? e.message : '未知错误' } }
                            : { speed: { ok: false, error: e instanceof Error ? e.message : '未知错误' } }),
                },
            }));
            if (kind === 'speed') speedUpdates.current[key] = { speedMbps: 0 };
            return true;
        }
    };

    /**
     * 一键测延迟（3 遍拉开时间测）：每遍把所有已勾选 IP 各测 1 次（rounds=1），
     * 3 遍跑完再一起算、一起更新。连着测同一个 IP 3 次，抖动容易偏小（常测出 0），
     * 拉开时间的 3 遍算出的抖动（最大减最小）才有参考价值。
     * 延迟列从第一轮起就只更新延迟（取目前测到的最低值），让用户看到在动；
     * 丢包和抖动要等 3 遍全测完才能算，结束时和延迟一起刷新、一起写回。
     * 丢包/抖动即使是 0 也明确写 0，不再用 undefined 盖掉旧值。
     */
    /**
     * 探针测延迟（一轮）：整批 IP 各跑一遍，每 IP 探针和延迟一起测，
     * 一轮跑完两个数据都有了；丢包和抖动不动（那是测抖动的活，写回时保留旧值）。
     */
    /** 测探针（只探针 1 轮）：整批 IP 各探一次，探完即显示；不测延迟 */
    const runProbeBatch = async (targets: FlatIpItem[], base: string) => {
        const { timeoutMs } = readLatencyParams();
        setBatchKind('probe');
        setBatchDone(0);
        setBatchTotal(targets.length);
        setBatchPass(0);
        setBatchRounds(0);
        cancelRef.current = false;
        setCancelling(false);
        const targetKeys = new Set(targets.map((it) => itemKey(it)));
        setRowTests((prev) => {
            const next = { ...prev };
            for (const k of targetKeys) if (next[k]) next[k] = { ...next[k], probe: undefined };
            return next;
        });
        const busy = { value: false };
        let okCount = 0;
        const runProbeOne = async (item: FlatIpItem): Promise<boolean> => {
            const key = itemKey(item);
            setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: 'probe' } }));
            try {
                const probeRes = await probeSingle(base, {
                    host: item.ip,
                    ip: item.resolvedIp || item.ip,
                    port: item.port,
                    probeHost: readProbeHost(),
                    speedUrl: 'auto',
                    timeoutMs,
                });
                if (probeRes.ok) okCount++;
                setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined, probe: probeRes } }));
            } catch (e) {
                if (e instanceof Error && e.message === AGENT_BUSY_ERROR) {
                    setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined } }));
                    return false;
                }
                setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined, probe: { ok: false, error: e instanceof Error ? e.message : '未知错误' } } }));
            }
            setBatchDone(d => d + 1);
            return true;
        };
        try {
            // 一个一个测，不并发，每 IP 之间隔 0.5 秒：握手不扎堆，不容易触发边缘限流
            for (let i = 0; i < targets.length && !busy.value && !cancelRef.current; i++) {
                const ok = await runProbeOne(targets[i]);
                if (!ok) {
                    busy.value = true;
                    break;
                }
                if (i + 1 < targets.length && !busy.value && !cancelRef.current) {
                    await sleep(500);
                }
            }
        } finally {
            setBatchKind(null);
            setBatchPass(0);
            setBatchRounds(0);
            setCancelling(false);
        }
        if (busy.value) {
            showToast('请等扫描结束再测', 'warning');
            return;
        }
        const cancelled = cancelRef.current;
        showToast(cancelled ? `已取消：共 ${targets.length} 个，已探完 ${okCount} 个通` : `探针完成：共 ${targets.length} 个，通 ${okCount} 个`, okCount > 0 ? 'success' : 'warning');
    };

    /** 测延迟（单轮，只更新延迟列，丢包/抖动不动）：整批 IP 各测 1 次 */
    const runLatencyBatch = async (targets: FlatIpItem[], base: string) => {
        const { timeoutMs, scanMode } = readLatencyParams();
        const acc: Record<string, { latencies: number[]; lastError?: string }> = {};
        for (const item of targets) acc[itemKey(item)] = { latencies: [] };
        latencyUpdates.current = {};
        speedUpdates.current = {};
        setBatchKind('latency');
        setBatchDone(0);
        setBatchTotal(targets.length);
        setBatchPass(0);
        setBatchRounds(0);
        cancelRef.current = false;
        setCancelling(false);
        // 只清延迟：探针、抖动和丢包不动
        const targetKeysLatency = new Set(targets.map((it) => itemKey(it)));
        setItems((prev) => prev.map((it) => targetKeysLatency.has(itemKey(it)) ? { ...it, latency: 0, latencies: [] } : it));
        const busy = { value: false };
        const runLatencyOne = async (item: FlatIpItem): Promise<boolean> => {
            const key = itemKey(item);
            setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: 'latency' } }));
            try {
                const res = await latencySingle(base, {
                    host: item.ip,
                    ip: item.resolvedIp || item.ip,
                    port: item.port,
                    probeHost: readProbeHost(),
                    speedUrl: 'auto',
                    timeoutMs,
                    scanMode,
                    rounds: 1,
                });
                if (res.ok && res.latency !== undefined) {
                    const latency = res.latency;
                    acc[key].latencies.push(latency);
                    setItems(prev => prev.map(it => itemKey(it) === key ? { ...it, latency } : it));
                } else {
                    acc[key].lastError = res.error || '测延迟失败';
                }
            } catch (e) {
                if (e instanceof Error && e.message === AGENT_BUSY_ERROR) {
                    setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined } }));
                    return false;
                }
                acc[key].lastError = e instanceof Error ? e.message : '未知错误';
            }
            setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined } }));
            setBatchDone(d => d + 1);
            return true;
        };
        try {
            // 一个一个测，不并发，每 IP 之间隔 0.5 秒
            for (let i = 0; i < targets.length && !busy.value && !cancelRef.current; i++) {
                const ok = await runLatencyOne(targets[i]);
                if (!ok) {
                    busy.value = true;
                    break;
                }
                if (i + 1 < targets.length && !busy.value && !cancelRef.current) {
                    await sleep(500);
                }
            }
        } finally {
            setBatchKind(null);
            setBatchPass(0);
            setBatchRounds(0);
            setCancelling(false);
        }
        if (busy.value) {
            showToast('请等扫描结束再测', 'warning');
            return;
        }
        const latencyCancelled = cancelRef.current;
        for (const item of targets) {
            const key = itemKey(item);
            const a = acc[key];
            if (a.latencies.length > 0) {
                // 只写延迟和采样；丢包/抖动缺省，写回时保留旧值
                latencyUpdates.current[key] = {
                    latency: a.latencies[0],
                    latencies: [...a.latencies],
                };
            } else {
                setRowTests(prev => ({
                    ...prev,
                    [key]: { ...prev[key], testing: undefined, latency: { ok: false, error: a.lastError || '测延迟失败' } },
                }));
            }
        }
        const updated = await persistLatencyUpdates();
        showToast(latencyCancelled ? `已取消：共 ${targets.length} 个，已测完 ${updated} 条延迟已保存` : (updated > 0 ? `测延迟完成：共 ${targets.length} 个，已更新 ${updated} 条延迟` : `测延迟完成：共 ${targets.length} 个，没有可更新的延迟`), updated > 0 ? 'success' : 'warning');
    };

    /**
     * 测抖动（3 轮）：每轮把所有 IP 各测 1 次（rounds=1），
     * 3 轮跑完再一起算抖动（最大减最小）和丢包。不是一个 IP 连着测 3 次，
     * 是所有 IP 跑完一轮、再从头跑下一轮，拉开时间的 3 遍抖动才有参考价值。
     * 延迟取 3 次里最低。
     */
    const runJitterBatch = async (targets: FlatIpItem[], base: string) => {
        const { rounds, timeoutMs, scanMode } = readLatencyParams();
        const acc: Record<string, { latencies: number[]; failures: number; lastError?: string }> = {};
        for (const item of targets) acc[itemKey(item)] = { latencies: [], failures: 0 };
        latencyUpdates.current = {};
        speedUpdates.current = {};
        setBatchKind('jitter');
        setBatchDone(0);
        setBatchTotal(targets.length * rounds);
        setBatchPass(0);
        setBatchRounds(rounds);
        cancelRef.current = false;
        setCancelling(false);
        // 抖动要重算延迟、丢包、抖动，全清掉再填
        const targetKeysLatency = new Set(targets.map((it) => itemKey(it)));
        setItems((prev) => prev.map((it) => targetKeysLatency.has(itemKey(it)) ? { ...it, latency: 0, latencies: [], lossPct: 0, jitterMs: 0 } : it));
        setRowTests((prev) => {
            const next = { ...prev };
            for (const k of targetKeysLatency) if (next[k]) next[k] = { ...next[k], latency: undefined };
            return next;
        });
        const busy = { value: false };
        // 延迟每轮测 1 次（rounds=1），成功就把延迟列刷新为目前最低值
        const runLatencyOne = async (item: FlatIpItem): Promise<boolean> => {
            const key = itemKey(item);
            setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: 'latency' } }));
            try {
                const res = await latencySingle(base, {
                    host: item.ip,
                    ip: item.resolvedIp || item.ip,
                    port: item.port,
                    probeHost: readProbeHost(),
                    speedUrl: 'auto',
                    timeoutMs,
                    scanMode,
                    rounds: 1,
                });
                if (res.ok && res.latency !== undefined) {
                    acc[key].latencies.push(res.latency);
                    const bestSoFar = Math.min(...acc[key].latencies);
                    setItems(prev => prev.map(it => itemKey(it) === key ? { ...it, latency: bestSoFar } : it));
                } else {
                    acc[key].failures++;
                    acc[key].lastError = res.error || '测延迟失败';
                }
            } catch (e) {
                if (e instanceof Error && e.message === AGENT_BUSY_ERROR) {
                    setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined } }));
                    return false;
                }
                acc[key].failures++;
                acc[key].lastError = e instanceof Error ? e.message : '未知错误';
            }
            setRowTests(prev => ({ ...prev, [key]: { ...prev[key], testing: undefined } }));
            setBatchDone(d => d + 1);
            return true;
        };
        try {
            // 每轮把所有 IP 各测 1 次，3 轮跑完再一起算；
            // 不是一个 IP 连着测 3 次，是所有 IP 跑完一轮、再从头跑下一轮
            for (let pass = 0; pass < rounds && !busy.value && !cancelRef.current; pass++) {
                setBatchPass(pass + 1);
                // 一个一个测，不并发，每 IP 之间隔 0.5 秒
                for (let i = 0; i < targets.length && !busy.value && !cancelRef.current; i++) {
                    const ok = await runLatencyOne(targets[i]);
                    if (!ok) {
                        busy.value = true;
                        break;
                    }
                    if (i + 1 < targets.length && !busy.value && !cancelRef.current) {
                        await sleep(500);
                    }
                }
            }
        } finally {
            setBatchKind(null);
            setBatchPass(0);
            setBatchRounds(0);
            setCancelling(false);
        }
        if (busy.value) {
            showToast('请等扫描结束再测', 'warning');
            return;
        }
        const latencyCancelled = cancelRef.current;
        for (const item of targets) {
            const key = itemKey(item);
            const a = acc[key];
            if (a.latencies.length > 0) {
                const best = Math.min(...a.latencies);
                const worst = Math.max(...a.latencies);
                latencyUpdates.current[key] = {
                    latency: best,
                    latencies: [...a.latencies],
                    lossPct: (a.failures / rounds) * 100,
                    jitterMs: a.latencies.length >= 2 ? worst - best : 0,
                };
            } else {
                setRowTests(prev => ({
                    ...prev,
                    [key]: { ...prev[key], testing: undefined, latency: { ok: false, error: a.lastError || '测延迟失败：全部轮次不通' } },
                }));
            }
        }
        const updated = await persistLatencyUpdates();
        showToast(latencyCancelled ? `已取消：共 ${targets.length} 个，已测完 ${updated} 条延迟已保存` : (updated > 0 ? `测抖动完成：共 ${targets.length} 个，已更新 ${updated} 条延迟` : `测抖动完成：共 ${targets.length} 个，没有可更新的延迟`), updated > 0 ? 'success' : 'warning');
    };

    /** 一键批量测试：只测已勾选且当前可见的行；测探针走 runProbeBatch（只探针 1 轮），测延迟走 runLatencyBatch（单轮），测抖动走 runJitterBatch（3 轮），测速走下面通用流程（1 并发） */
    const runBatch = async (kind: 'probe' | 'latency' | 'speed' | 'jitter', targets: FlatIpItem[]) => {
        if (batchKind) return;
        if (targets.length === 0) {
            showToast('请先勾选要测试的 IP', 'warning');
            return;
        }
        const base = await getAgentBase();
        if (!base) return;
        if (await checkBusy(base)) return;
        if (kind === 'probe') {
            if (!(await checkEndpoint(base, '/probe'))) return;
            await runProbeBatch(targets, base);
            return;
        }
        if (kind === 'latency') {
            if (!(await checkEndpoint(base, '/latency'))) return;
            await runLatencyBatch(targets, base);
            return;
        }
        if (kind === 'jitter') {
            if (!(await checkEndpoint(base, '/latency'))) return;
            await runJitterBatch(targets, base);
            return;
        }
        if (!(await checkEndpoint(base, '/speed'))) return;
        latencyUpdates.current = {};
        speedUpdates.current = {};
        setBatchKind(kind);
        setBatchDone(0);
        setBatchTotal(targets.length);
        cancelRef.current = false;
        setCancelling(false);
        // 原数据先清零：测速先把速度清成 0.0，新结果出来再填
        const targetKeys = new Set(targets.map((it) => itemKey(it)));
        setItems((prev) => prev.map((it) => targetKeys.has(itemKey(it)) ? { ...it, speedMbps: 0 } : it));
        setRowTests((prev) => {
            const next = { ...prev };
            for (const k of targetKeys) if (next[k]) next[k] = { ...next[k], speed: undefined };
            return next;
        });
        const busy = { value: false };
        let idx = 0;
        // 测速 1 并发、每次开测间隔 2000ms：一次几十个下载同时打过去，测速端会回 429 限流
        const concurrency = 1;
        const worker = async () => {
            while (idx < targets.length && !busy.value && !cancelRef.current) {
                const item = targets[idx++];
                await sleep(2000);
                const ok = await runSingleTest(item, kind, base);
                if (!ok) {
                    busy.value = true;
                    break;
                }
                setBatchDone(d => d + 1);
            }
        };
        try {
            await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
        } finally {
            setBatchKind(null);
            setCancelling(false);
        }
        if (busy.value) {
            showToast('请等扫描结束再测', 'warning');
            return;
        }
        const batchCancelled = cancelRef.current;
        const updated = await persistSpeedUpdates();
        showToast(batchCancelled ? `已取消：测速共 ${targets.length} 个，已测完 ${updated} 条速度已保存` : (updated > 0 ? `测速完成：共 ${targets.length} 个，已更新 ${updated} 条速度` : `测速完成：共 ${targets.length} 个，没有可更新的速度`), updated > 0 ? 'success' : 'warning');
    };

    const loadData = async () => {
        setLoading(true);
        setItems([]); // Clear items before loading to avoid confusion
        setRowTests({});
        setBatchKind(null);
        setBatchDone(0);
        setBatchTotal(0);
        setBatchPass(0);
        setBatchRounds(0);
        try {
            // 1. 获取所有场景名
            const scenes = await getScenes();
            
            // 2. 并行获取所有场景的详细数据
            const promises = scenes.map(async (scene) => {
                try {
                    const results = await getSceneResults(scene.name);
                    return results.map(r => ({ ...r, sceneName: scene.name }));
                } catch (e) {
                    console.error(`Failed to load scene ${scene.name}`, e);
                    return [];
                }
            });

            const resultsArray = await Promise.all(promises);
            // 3. 扁平化数组
            const allItems = resultsArray.flat();
            setItems(allItems);
            // 当前选的库被删空了就回到全部
            setSelectedScene((prev) => {
                if (prev === 'all') return prev;
                return allItems.some((i) => i.sceneName === prev) ? prev : 'all';
            });
        } catch (e) {
            console.error('Failed to load saved IPs', e);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        loadData();
    }, []);

    const uniqueScenes = Array.from(new Set(items.map(i => i.sceneName))).sort();
    /** 地区下拉的选项：只列出已保存数据里实际有的机房，按个数从多到少排 */
    const regionOptions = useMemo(() => {
        const counts = new Map<string, number>();
        for (const item of items) {
            if (!item.colo) continue;
            counts.set(item.colo, (counts.get(item.colo) ?? 0) + 1);
        }
        return [...counts.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([colo, count]) => ({ colo, count }));
    }, [items]);
    // 选中的地区已被删空时自动回到全部
    const effectiveRegion = regionOptions.some(r => r.colo === selectedRegion) ? selectedRegion : 'all';
    const latencyMaxNum = /^\d+$/.test(latencyMax.trim()) ? parseInt(latencyMax.trim(), 10) : null;
    const speedMinNum = /^\d+(\.\d+)?$/.test(speedMin.trim()) ? parseFloat(speedMin.trim()) : null;
    const jitterMaxNum = /^\d+$/.test(jitterMax.trim()) ? parseInt(jitterMax.trim(), 10) : null;
    const filteredBySceneRegion = items.filter(i =>
        (selectedScene === 'all' || i.sceneName === selectedScene) &&
        (effectiveRegion === 'all' || i.colo === effectiveRegion)
    );
    /** 延迟上限：只留延迟 ≤ 上限的；延迟 -1（无数据）的不算达标，也隐藏 */
    const filteredByLatency = latencyMaxNum === null
        ? filteredBySceneRegion
        : filteredBySceneRegion.filter(i => i.latency >= 0 && i.latency <= latencyMaxNum);
    const latencyHiddenCount = filteredBySceneRegion.length - filteredByLatency.length;
    /** 下载速度下限：没测过速度的按 0 算，速度 ≥ 下限才留；下限 > 0 时没测过的自然被隐藏 */
    const filteredBySpeed = speedMinNum === null
        ? filteredByLatency
        : filteredByLatency.filter(i => (i.speedMbps ?? 0) >= speedMinNum);
    const speedHiddenCount = filteredByLatency.length - filteredBySpeed.length;
    /** 抖动上限：只留抖动 ≤ 上限的；没测过抖动的不算达标，也隐藏 */
    const filteredItems = jitterMaxNum === null
        ? filteredBySpeed
        : filteredBySpeed.filter(i => i.jitterMs !== undefined && i.jitterMs <= jitterMaxNum);
    const jitterHiddenCount = filteredBySpeed.length - filteredItems.length;
    /** 丢包显示取一位小数：33.33333333333333% → 33.3%，整数保持原样 */
    const lossText = (v?: number) => v === undefined ? '' : (Number.isInteger(v) ? String(v) : v.toFixed(1));
    /** 表头排序：没数据的（丢包/抖动留空）永远排最后，不参与方向翻转；下载速度没测过的按 0 算，当最慢的 */
    const cmpOptNum = (a?: number, b?: number) => {
        if (a === undefined && b === undefined) return 0;
        if (a === undefined) return 1;
        if (b === undefined) return -1;
        return a - b;
    };
    const filteredItemsSorted = [...filteredItems].sort((a, b) => {
        const dir = sortDir === 'asc' ? 1 : -1;
        switch (sortKey) {
            case 'ip': return dir * a.ip.localeCompare(b.ip);
            case 'port': return dir * (a.port - b.port);
            case 'latency': return dir * (a.latency - b.latency);
            case 'lossPct': return dir * cmpOptNum(a.lossPct, b.lossPct);
            case 'jitterMs': return dir * cmpOptNum(a.jitterMs, b.jitterMs);
            case 'speedMbps': return dir * ((a.speedMbps ?? 0) - (b.speedMbps ?? 0));
            case 'colo': return dir * (a.colo || '').localeCompare(b.colo || '');
            case 'scene': return dir * a.sceneName.localeCompare(b.sceneName);
            case 'probe': {
                // 探针排序：通的在前、不通的其次、没测过的最后；同档内按探针延迟排（快的在前），再按延迟排
                const pa = rowTests[itemKey(a)]?.probe;
                const pb = rowTests[itemKey(b)]?.probe;
                const rank = (p?: { ok: boolean }): number => (p === undefined ? 2 : p.ok ? 0 : 1);
                const ra = rank(pa);
                const rb = rank(pb);
                if (ra !== rb) return dir * (ra - rb);
                const la = pa?.latencyMs ?? Number.MAX_SAFE_INTEGER;
                const lb = pb?.latencyMs ?? Number.MAX_SAFE_INTEGER;
                if (la !== lb) return dir * (la - lb);
                return dir * (a.latency - b.latency);
            }
            default: return 0;
        }
    });
    /** 顶部 IP/域名数：当前选中库里的去重总数，同一个 IP 在多个库里只算一次 */
    const dedupCountInScope = useMemo(() => {
        const seen = new Set<string>();
        for (const item of items) {
            if (selectedScene !== 'all' && item.sceneName !== selectedScene) continue;
            seen.add(item.ip);
        }
        return seen.size;
    }, [items, selectedScene]);
    /** 已勾选数：只算当前选中库里打了勾的，切库后别的库的勾不算进来 */
    const selectedInScopeCount = useMemo(() => {
        let n = 0;
        for (const item of items) {
            if (selectedScene !== 'all' && item.sceneName !== selectedScene) continue;
            if (selectedItems.has(itemKey(item))) n++;
        }
        return n;
    }, [items, selectedItems, selectedScene]);
    /** 当前选中库里已勾选的 key 集合：删除、另存为只对这个库的勾选动手 */
    const selectedInScopeKeys = useMemo(() => {
        const keys = new Set<string>();
        for (const item of items) {
            if (selectedScene !== 'all' && item.sceneName !== selectedScene) continue;
            const key = itemKey(item);
            if (selectedItems.has(key)) keys.add(key);
        }
        return keys;
    }, [items, selectedItems, selectedScene]);

    /** 手动清零：把已勾选行的全部测试数据清掉（延迟、丢包、抖动、速度、探针），写回保存，测之前点一下 */
    const handleClearAll = async () => {
        const targets = filteredItemsSorted.filter(item => selectedItems.has(itemKey(item)));
        if (targets.length === 0) {
            showToast('请先勾选要清零的 IP', 'warning');
            return;
        }
        const keys = new Set(targets.map((it) => itemKey(it)));
        setRowTests((prev) => {
            const next = { ...prev };
            for (const k of keys) if (next[k]) next[k] = { ...next[k], probe: undefined, latency: undefined, speed: undefined };
            return next;
        });
        // 一次写回：延迟和速度一起清、一起存。之前是先存延迟再存速度，
        // 两次都读的同一份旧列表，第二次会把第一次清掉的延迟又写回去，所以延迟会恢复。
        const nextItems = items.map((it) => keys.has(itemKey(it)) ? { ...it, latency: 0, latencies: [], lossPct: 0, jitterMs: 0, speedMbps: 0 } : it);
        setItems(nextItems);
        latencyUpdates.current = {};
        speedUpdates.current = {};
        const scenes = new Set(targets.map((it) => it.sceneName));
        for (const scene of scenes) {
            const sceneItems = nextItems.filter((i) => i.sceneName === scene).map(({ sceneName, ...rest }) => rest);
            await saveResults(scene, sceneItems as ScanResult[], 'overwrite');
        }
        showToast(`已清零：共 ${targets.length} 个`, 'success');
    };

    /** 批量测试的入口：从当前可见行里取已勾选的 */
    const handleBatchClick = (kind: 'speed' | 'probe' | 'latency' | 'jitter') => {
        const targets = filteredItemsSorted.filter(item => selectedItems.has(itemKey(item)));
        if (targets.length === 0) {
            showToast('请先勾选要测试的 IP', 'warning');
            return;
        }
        void runBatch(kind, targets);
    };

    const handleCheckboxChange = (id: string, checked: boolean) => {
        const newSet = new Set(selectedItems);
        if (checked) newSet.add(id);
        else newSet.delete(id);
        setSelectedItems(newSet);
    };

    /** 行全选/反选：对当前可见行勾选取反——全勾了就全取消，没全勾就全勾上（以前是切场景显隐，不对） */
    const handleToggleAllItems = () => {
        const visibleIds = filteredItems.map((item) => itemKey(item));
        const allChecked = visibleIds.length > 0 && visibleIds.every((id) => selectedItems.has(id));
        setSelectedItems((prev) => {
            const next = new Set(prev);
            if (allChecked) {
                for (const id of visibleIds) next.delete(id);
            } else {
                for (const id of visibleIds) next.add(id);
            }
            return next;
        });
    };

    const handleSelectAll = (checked: boolean) => {
        const newSet = new Set(selectedItems);
        filteredItems.forEach(item => {
            const id = `${item.ip}:${item.port}#${item.sceneName}`;
            if (checked) newSet.add(id);
            else newSet.delete(id);
        });
        setSelectedItems(newSet);
    };

    const handleDeleteSelected = async () => {
        if (selectedInScopeCount === 0) return;
        const isConfirmed = await confirm(`确定要删除选中的 ${selectedInScopeCount} 个IP/域名吗？`, {
            confirmText: '确定删除',
        });
        if (!isConfirmed) return;

        setLoading(true);
        try {
            const scenesToUpdate = new Set<string>();
            items.forEach(item => {
                if (selectedInScopeKeys.has(`${item.ip}:${item.port}#${item.sceneName}`)) {
                    scenesToUpdate.add(item.sceneName);
                }
            });

            for (const scene of scenesToUpdate) {
                const sceneItems = items.filter(i => i.sceneName === scene);
                const keepItems = sceneItems.filter(item => !selectedInScopeKeys.has(`${item.ip}:${item.port}#${item.sceneName}`));

                if (keepItems.length === 0) {
                    // 删空了：直接删掉整个场景，不留空壳
                    await deleteScene(scene);
                } else {
                    const resultsToSave = keepItems.map(({ sceneName, ...rest }) => rest);
                    await saveResults(scene, resultsToSave as ScanResult[], 'overwrite');
                }
            }
            setSelectedItems(new Set());
            await loadData();
            try { window.dispatchEvent(new CustomEvent('cf:scenes-changed')); } catch { /* 忽略 */ }
        } catch (e) {
            showToast('删除失败', 'error');
            setLoading(false);
        }
    };

    /** 一键删除探针失败：删掉当前可见行里探针测过且不通（ok=false）的 IP/域名，写回保存；没测过探针的不动 */
    const handleDeleteProbeFailed = async () => {
        // 只看当前可见行（过滤后），探针列显示不通的
        const failedKeys = new Set<string>();
        for (const item of filteredItems) {
            const probe = rowTests[itemKey(item)]?.probe;
            if (probe && probe.ok === false) failedKeys.add(itemKey(item));
        }
        if (failedKeys.size === 0) {
            showToast('当前可见行里没有探针失败的 IP', 'warning');
            return;
        }
        const isConfirmed = await confirm(`确定要删除探针失败的 ${failedKeys.size} 个IP/域名吗？删除后无法恢复。`, {
            confirmText: '确定删除',
        });
        if (!isConfirmed) return;

        setLoading(true);
        try {
            const scenesToUpdate = new Set<string>();
            items.forEach(item => {
                if (failedKeys.has(itemKey(item))) scenesToUpdate.add(item.sceneName);
            });

            for (const scene of scenesToUpdate) {
                const sceneItems = items.filter(i => i.sceneName === scene);
                const keepItems = sceneItems.filter(item => !failedKeys.has(itemKey(item)));

                if (keepItems.length === 0) {
                    // 删空了：直接删掉整个场景，不留空壳
                    await deleteScene(scene);
                } else {
                    const resultsToSave = keepItems.map(({ sceneName, ...rest }) => rest);
                    await saveResults(scene, resultsToSave as ScanResult[], 'overwrite');
                }
            }
            setSelectedItems(new Set([...selectedItems].filter(id => !failedKeys.has(id))));
            showToast(`已删除探针失败的 ${failedKeys.size} 个`, 'success');
            await loadData();
            try { window.dispatchEvent(new CustomEvent('cf:scenes-changed')); } catch { /* 忽略 */ }
        } catch (e) {
            showToast('删除失败', 'error');
            setLoading(false);
        }
    };

    const handleDeleteScene = async (scene: string) => {
        const count = items.filter(i => i.sceneName === scene).length;
        const isConfirmed = await confirm(`确定要删除场景「${scene}」吗？其中的 ${count} 个IP/域名会一起删除，删除后无法恢复。`, {
            confirmText: '确定删除',
        });
        if (!isConfirmed) return;

        setLoading(true);
        try {
            await deleteScene(scene);
            setSelectedItems(new Set([...selectedItems].filter(id => !id.endsWith(`#${scene}`))));
            // 删的正是当前选的库，回到全部
            setSelectedScene((prev) => (prev === scene ? 'all' : prev));
            showToast(`场景「${scene}」已删除`, 'success');
            await loadData();
            // 通知裂变订阅刷新场景下拉，不用手动刷新页面
            try { window.dispatchEvent(new CustomEvent('cf:scenes-changed')); } catch { /* 忽略 */ }
        } catch (e) {
            showToast('删除场景失败', 'error');
            setLoading(false);
        }
    };

    /** 另存为：场景里二次扫完，把勾选的好的 IP 单独存到另外一个自定义场景里，原场景不动；
     *  只存当前选中库里勾选的，别的库的勾选不带过来 */
    const handleSaveAsSelected = async () => {
        const targets = items.filter((item) => selectedInScopeKeys.has(itemKey(item)));
        if (targets.length === 0) {
            showToast('请先勾选要另存的 IP，二次扫完好的勾上再存', 'warning');
            return;
        }
        const name = saveAsName.trim();
        if (!name) {
            showToast('请先给另存为起个场景名，比如 CF-2', 'warning');
            return;
        }
        if (uniqueScenes.includes(name)) {
            const ok = await confirm(`场景「${name}」已经有了，另存会覆盖它里面的内容，确定要覆盖吗？`, { confirmText: '确定覆盖' });
            if (!ok) return;
        }
        setIsSavingAs(true);
        try {
            const dataToSave = targets.map(({ sceneName, ...rest }) => rest);
            await saveResults(name, dataToSave as ScanResult[], 'overwrite');
            showToast(`已另存为场景「${name}」，共 ${targets.length} 个IP/域名`, 'success');
            setSaveAsName('');
            setShowSaveAsModal(false);
            await loadData();
            try { window.dispatchEvent(new CustomEvent('cf:scenes-changed')); } catch { /* 忽略 */ }
        } catch (e) {
            showToast(`另存为失败: ${e instanceof Error ? e.message : '未知错误'}`, 'error');
        } finally {
            setIsSavingAs(false);
        }
    };

    /** 转移：把勾选的 IP 移到一个新场景里，原场景里不再保留这些 IP；
     *  只对当前选中库里勾选的动手；原场景被移空了就直接删掉整个场景 */
    const handleMoveSelected = async () => {
        const targets = items.filter((item) => selectedInScopeKeys.has(itemKey(item)));
        if (targets.length === 0) {
            showToast('请先勾选要转移的 IP', 'warning');
            return;
        }
        const name = moveName.trim();
        if (!name) {
            showToast('请先给转移起个场景名，比如 CF-2', 'warning');
            return;
        }
        if (uniqueScenes.includes(name)) {
            const ok = await confirm(`场景「${name}」已经有了，转移会覆盖它里面的内容，确定要覆盖吗？`, { confirmText: '确定覆盖' });
            if (!ok) return;
        }
        setIsMoving(true);
        try {
            // 先存到新场景
            const dataToSave = targets.map(({ sceneName, ...rest }) => rest);
            await saveResults(name, dataToSave as ScanResult[], 'overwrite');
            // 再从原场景里移除这些 IP
            const scenesToUpdate = new Set<string>();
            targets.forEach(item => scenesToUpdate.add(item.sceneName));
            for (const scene of scenesToUpdate) {
                if (scene === name) continue;
                const sceneItems = items.filter(i => i.sceneName === scene);
                const keepItems = sceneItems.filter(item => !selectedInScopeKeys.has(itemKey(item)));
                if (keepItems.length === 0) {
                    // 移空了：直接删掉整个场景，不留空壳
                    await deleteScene(scene);
                } else {
                    const resultsToSave = keepItems.map(({ sceneName, ...rest }) => rest);
                    await saveResults(scene, resultsToSave as ScanResult[], 'overwrite');
                }
            }
            showToast(`已转移到场景「${name}」，共 ${targets.length} 个IP/域名，原场景已移除`, 'success');
            setMoveName('');
            setShowMoveModal(false);
            setSelectedItems(new Set());
            await loadData();
            try { window.dispatchEvent(new CustomEvent('cf:scenes-changed')); } catch { /* 忽略 */ }
        } catch (e) {
            showToast(`转移失败: ${e instanceof Error ? e.message : '未知错误'}`, 'error');
        } finally {
            setIsMoving(false);
        }
    };

    const handleExportCsv = () => {
        if (filteredItemsSorted.length === 0) {
            showToast('没有可导出的数据', 'warning');
            return;
        }

        const headers = ['IP地址', '端口', '3次延迟(ms)', '最好延迟(ms)', '丢包(%)', '抖动(ms)', '下载速度(MB/s)', '来源', '地区代码', '地区名称', '场景'];
        const csvContent = [
            headers.join(','),
            ...filteredItemsSorted.map(item => [
                item.ip,
                item.port,
                item.latencies && item.latencies.length > 0 ? item.latencies.join('/') : '',
                item.latency,
                item.lossPct !== undefined ? lossText(item.lossPct) : '',
                item.jitterMs !== undefined ? item.jitterMs : '',
                (item.speedMbps ?? 0).toFixed(1),
                item.source ? SOURCE_LABELS[item.source] : '',
                item.colo || '',
                getColoName(item.colo || ''),
                item.sceneName,
            ].map(field => {
                const stringField = String(field);
                // Escape quotes and wrap in quotes if contains comma, quote or newline
                if (stringField.includes(',') || stringField.includes('"') || stringField.includes('\n')) {
                    return `"${stringField.replace(/"/g, '""')}"`;
                }
                return stringField;
            }).join(','))
        ].join('\n');

        // Add BOM for Excel compatibility
        const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        const url = URL.createObjectURL(blob);
        link.setAttribute('href', url);
        link.setAttribute('download', `ip_list_export_${new Date().toISOString().slice(0, 10)}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    };

    const handleExportTxt = async () => {
        if (filteredItemsSorted.length === 0) {
            showToast('没有可导出的数据', 'warning');
            return;
        }

        try {
            let txtContent = '';
            for (const item of filteredItemsSorted) {
                const regionName = getColoName(item.colo || '');
                const sceneName = item.sceneName;
                const latency = `${item.latency}ms`;
                const extra = [
                    item.source ? SOURCE_LABELS[item.source] : '',
                    item.lossPct !== undefined ? `丢包${lossText(item.lossPct)}%` : '',
                    item.jitterMs !== undefined ? `抖动${item.jitterMs}ms` : '',
                    `速度${(item.speedMbps ?? 0).toFixed(1)}MB/s`,
                ].filter(Boolean).join('|');
                const comment = [regionName, sceneName, latency, extra].filter(Boolean).join('|');
                txtContent += `${item.ip}:${item.port}#${comment}\n`;
            }

            // Create a new file with the TXT data.
            const blob = new Blob([txtContent], { type: 'text/plain;charset=utf-8;' });
            const link = document.createElement('a');
            const url = URL.createObjectURL(blob);
            link.setAttribute('href', url);
            link.setAttribute('download', `ip_list_export_${new Date().toISOString().slice(0, 10)}.txt`);
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);

        } catch (error) {
            console.error('Failed to export to TXT:', error);
            showToast(`导出TXT失败: ${error instanceof Error ? error.message : '未知错误'}`, 'error');
        }
    };

    const handleCopyToClipboard = () => {
        if (filteredItemsSorted.length === 0) {
            showToast('没有可复制的数据', 'warning');
            return;
        }

        let txtContent = '';
        for (const item of filteredItemsSorted) {
            const regionName = getColoName(item.colo || '').replace(/^(\p{Regional_Indicator}+)\s+/u, '$1');
            const sceneName = item.sceneName;
            const latency = `${item.latency}ms`;
            const extra = [
                item.source ? SOURCE_LABELS[item.source] : '',
                item.lossPct !== undefined ? `丢包${lossText(item.lossPct)}%` : '',
                item.jitterMs !== undefined ? `抖动${item.jitterMs}ms` : '',
                `速度${(item.speedMbps ?? 0).toFixed(1)}MB/s`,
            ].filter(Boolean).join('|');
            const comment = [regionName, sceneName, latency, extra].filter(Boolean).join('|');
            txtContent += `${item.ip}:${item.port}#${comment}\n`;
        }

        navigator.clipboard.writeText(txtContent).then(() => {
            showToast('已复制到剪贴板', 'success');
        }).catch(err => {
            console.error('Failed to copy to clipboard:', err);
            showToast('复制失败，请检查浏览器权限', 'error');
        });
    };


    const isAllSelected = filteredItems.length > 0 && filteredItems.every(item => selectedItems.has(`${item.ip}:${item.port}#${item.sceneName}`));

    return (
        <div className="bg-white dark:bg-gray-800 shadow-md rounded-lg p-6 mb-8">
            <div className="flex items-center justify-between flex-wrap gap-4 mb-4">
                    <div className="flex items-center gap-3">
                        <ListChecks className="w-7 h-7 text-green-500" />
                        <h2 className="text-2xl font-semibold text-gray-700 dark:text-gray-200">已保存 IP 库</h2>
                        <span className="px-2.5 py-0.5 bg-green-100 text-green-800 text-sm font-semibold rounded-full dark:bg-green-900 dark:text-green-300">{dedupCountInScope} 个IP/域名</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => {
                            const next = !collapsed;
                            setCollapsed(next);
                            try { localStorage.setItem('CF_SAVED_LIST_COLLAPSED', next ? '1' : '0'); } catch { /* 忽略 */ }
                        }}
                        className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-gray-600 bg-gray-100 rounded-full hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600 transition-colors"
                        title={collapsed ? '展开已保存列表' : '收起已保存列表'}
                    >
                        {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
                        <span>{collapsed ? '展开' : '收起'}</span>
                    </button>
                </div>

            {collapsed ? (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                    {items.length > 0 ? `共 ${items.length} 个 IP/域名 · ${uniqueScenes.length} 个场景` : '暂无已保存的 IP'}
                </p>
            ) : (
                <>
                <div className="flex flex-wrap items-center gap-3 p-3 bg-gray-50 dark:bg-gray-700 rounded-lg mb-4">
                    <span className="text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">IP仓库:</span>
                    <select
                        value={selectedScene}
                        onChange={(e) => {
                            const v = e.target.value;
                            setSelectedScene(v);
                            try { localStorage.setItem('CF_SAVED_SCENE', v); } catch { /* 忽略 */ }
                        }}
                        className="px-2.5 py-1 text-xs font-medium text-gray-700 bg-white border border-gray-200 rounded-full hover:border-gray-300 dark:bg-gray-800 dark:text-gray-200 dark:border-gray-600 outline-none cursor-pointer"
                        title="选一个 IP 库查看，只能选不能删，删库走场景管理"
                    >
                        <option value="all">全部（{items.length} 个）</option>
                        {uniqueScenes.map((s) => {
                            const count = items.filter((i) => i.sceneName === s).length;
                            return <option key={s} value={s}>{s}（{count} 个）</option>;
                        })}
                    </select>
                        <span className="text-sm font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap ml-2">地区:</span>
                        <select
                            value={effectiveRegion}
                            onChange={(e) => setSelectedRegion(e.target.value)}
                            className="w-28 truncate px-2.5 py-1 text-xs font-medium text-gray-700 bg-white border border-gray-200 rounded-full hover:border-gray-300 dark:bg-gray-800 dark:text-gray-200 dark:border-gray-600 outline-none cursor-pointer"
                            title="按地区筛选"
                        >
                            <option value="all">全部</option>
                            {regionOptions.map(({ colo, count }) => (
                                <option key={colo} value={colo}>{colo} · {getColoName(colo)}（{count} 个）</option>
                            ))}
                        </select>
                        <span className="flex items-center gap-1 text-xs font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap ml-2" title="只显示延迟不超过该值的 IP，高于该值的不显示；留空为全部显示">
                            延迟 ≤
                            <input
                                type="text"
                                inputMode="numeric"
                                value={latencyMax}
                                placeholder="不限"
                                onChange={(e) => {
                                    const v = e.target.value.replace(/[^\d]/g, '').slice(0, 5);
                                    setLatencyMax(v);
                                    try { localStorage.setItem('CF_SAVED_LATENCY_MAX', v); } catch { /* 忽略 */ }
                                }}
                                className="w-16 px-2 py-1 text-xs font-medium text-gray-700 bg-white border border-gray-200 rounded-full text-center dark:bg-gray-800 dark:text-gray-200 dark:border-gray-600 outline-none focus:border-indigo-400"
                            />
                            ms
                            {latencyMaxNum !== null && latencyHiddenCount > 0 && (
                                <span className="text-gray-400 dark:text-gray-500 font-normal">已隐藏 {latencyHiddenCount} 个</span>
                            )}
                        </span>
                        <span className="flex items-center gap-1 text-xs font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap ml-2" title="只显示下载速度不低于该值的 IP，没测过速度的按 0 算；留空为全部显示">
                            速度 ≥
                            <input
                                type="text"
                                inputMode="decimal"
                                value={speedMin}
                                placeholder="不限"
                                onChange={(e) => {
                                    const v = e.target.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1').slice(0, 6);
                                    setSpeedMin(v);
                                    try { localStorage.setItem('CF_SAVED_SPEED_MIN', v); } catch { /* 忽略 */ }
                                }}
                                className="w-16 px-2 py-1 text-xs font-medium text-gray-700 bg-white border border-gray-200 rounded-full text-center dark:bg-gray-800 dark:text-gray-200 dark:border-gray-600 outline-none focus:border-indigo-400"
                            />
                            MB/s
                            {speedMinNum !== null && speedHiddenCount > 0 && (
                                <span className="text-gray-400 dark:text-gray-500 font-normal">已隐藏 {speedHiddenCount} 个</span>
                            )}
                        </span>
                        <span className="flex items-center gap-1 text-xs font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap ml-2" title="只显示抖动不超过该值的 IP，没测过抖动的不显示；留空为全部显示">
                            抖动 ≤
                            <input
                                type="text"
                                inputMode="numeric"
                                value={jitterMax}
                                placeholder="不限"
                                onChange={(e) => {
                                    const v = e.target.value.replace(/[^\d]/g, '').slice(0, 5);
                                    setJitterMax(v);
                                    try { localStorage.setItem('CF_SAVED_JITTER_MAX', v); } catch { /* 忽略 */ }
                                }}
                                className="w-16 px-2 py-1 text-xs font-medium text-gray-700 bg-white border border-gray-200 rounded-full text-center dark:bg-gray-800 dark:text-gray-200 dark:border-gray-600 outline-none focus:border-indigo-400"
                            />
                            ms
                            {jitterMaxNum !== null && jitterHiddenCount > 0 && (
                                <span className="text-gray-400 dark:text-gray-500 font-normal">已隐藏 {jitterHiddenCount} 个</span>
                            )}
                        </span>
                        {/* IP仓库只选不删；删库走场景管理 */}
                        <div className="flex flex-wrap items-center gap-2">
                            <button
                                type="button"
                                onClick={() => setShowSceneManage(v => !v)}
                                title="列出全部场景，可删除自定义命名的场景"
                                className="px-3 py-1 text-xs font-medium text-indigo-800 bg-indigo-100 rounded-full hover:bg-indigo-200 dark:bg-indigo-900 dark:text-indigo-300 dark:hover:bg-indigo-800 transition-colors"
                            >
                                场景管理
                            </button>
                        </div>
                        <div className="flex flex-col gap-2 w-full border-t border-gray-200 dark:border-gray-600 pt-3 mt-1">
                            {/* 探针行：单独一行，输入框 + 一键删除探针失败 */}
                            <div className="flex flex-wrap items-center gap-2">
                            {/* 探针域名：填节点域名，下面测试时后端用它当 SNI 探这个 IP 通不通该节点；
                             *  美日一起测时针对一个节点探，另一个节点的 IP 要换域名再探。留空用 speed.cloudflare.com */}
                            <input
                                type="text"
                                value={probeHost}
                                onChange={(e) => setProbeHost(e.target.value)}
                                placeholder="探针域名，如 jpagxr.sidns.xyz，留空则用 speed.cloudflare.com"
                                disabled={batchKind !== null}
                                className="shadow appearance-none border rounded-full py-1 px-3 text-xs text-gray-700 dark:text-white dark:bg-gray-700 dark:border-gray-600 leading-tight focus:outline-none focus:shadow-outline disabled:opacity-50 w-48"
                            />
                            <button
                                type="button"
                                onClick={() => void handleDeleteProbeFailed()}
                                disabled={batchKind !== null || loading}
                                title="删掉当前可见行里探针测过且不通的 IP/域名，写回保存；没测过探针的不动"
                                className="px-3 py-1 text-xs font-medium text-red-800 bg-red-100 rounded-full hover:bg-red-200 dark:bg-red-900 dark:text-red-300 dark:hover:bg-red-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                一键删除探针失败
                            </button>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 w-full justify-between">
                            <div className="flex flex-wrap items-center gap-2">
                                <button
                                    type="button"
                                    onClick={handleToggleAllItems}
                                    title="对当前可见行勾选取反：全勾了就全取消，没全勾就全勾上"
                                    className="px-3 py-1 text-xs font-medium text-blue-800 bg-blue-100 rounded-full hover:bg-blue-200 dark:bg-blue-900 dark:text-blue-300 dark:hover:bg-blue-800 transition-colors"
                                >
                                    全选/反选
                                </button>
                                {selectedInScopeCount > 0 && (
                                    <button
                                        onClick={handleDeleteSelected}
                                        className="px-3 py-1 text-xs font-medium text-red-800 bg-red-100 rounded-full hover:bg-red-200 dark:bg-red-900 dark:text-red-300 dark:hover:bg-red-800 transition-colors"
                                    >
                                        <Trash2 className="w-3.5 h-3.5 mr-1 inline-block" />
                                        删除选中 ({selectedInScopeCount})
                                    </button>
                                )}
                                <span className="text-xs text-gray-500 dark:text-gray-400">已勾选 {selectedInScopeCount} 个</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                            {/* 批量测试：只测已勾选的行；探针测延迟一个按钮一轮全测完，测抖动单独一个按钮；测速单独一个按钮；清零是手动的，点哪个测试按钮只清它对应的数据 */}
                            <button
                                type="button"
                                onClick={() => void handleClearAll()}
                                disabled={batchKind !== null}
                                title="把已勾选行的全部测试数据清零（延迟、丢包、抖动、速度、探针），测之前点一下"
                                className="px-3 py-1 text-xs font-medium text-gray-800 bg-gray-100 rounded-full hover:bg-gray-200 dark:bg-gray-600 dark:text-gray-300 dark:hover:bg-gray-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                清零
                            </button>
                            <button
                                type="button"
                                onClick={() => handleBatchClick('probe')}
                                disabled={batchKind !== null}
                                title="只测探针：整批 IP 各探一次，探完即显示"
                                className="px-3 py-1 text-xs font-medium text-teal-800 bg-teal-100 rounded-full hover:bg-teal-200 dark:bg-teal-900 dark:text-teal-300 dark:hover:bg-teal-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {batchKind === 'probe' ? `测探针中 ${batchDone}/${batchTotal}…` : '测探针'}
                            </button>
                            <button
                                type="button"
                                onClick={() => handleBatchClick('latency')}
                                disabled={batchKind !== null}
                                title="只测延迟：整批 IP 各测 1 次，只更新延迟列，丢包/抖动不动"
                                className="px-3 py-1 text-xs font-medium text-emerald-800 bg-emerald-100 rounded-full hover:bg-emerald-200 dark:bg-emerald-900 dark:text-emerald-300 dark:hover:bg-emerald-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {batchKind === 'latency' ? `测延迟中 ${batchDone}/${batchTotal}…` : '测延迟'}
                            </button>
                            <button
                                type="button"
                                onClick={() => handleBatchClick('jitter')}
                                disabled={batchKind !== null}
                                title="只测抖动：每轮把所有 IP 各测 1 次，3 轮跑完再算抖动和丢包"
                                className="px-3 py-1 text-xs font-medium text-amber-800 bg-amber-100 rounded-full hover:bg-amber-200 dark:bg-amber-900 dark:text-amber-300 dark:hover:bg-amber-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {batchKind === 'jitter' ? `测抖动中${batchRounds > 0 ? ` 第 ${batchPass}/${batchRounds} 轮` : ''} ${batchDone}/${batchTotal}…` : '测抖动'}
                            </button>
                            <button
                                type="button"
                                onClick={() => handleBatchClick('speed')}
                                disabled={batchKind !== null}
                                className="px-3 py-1 text-xs font-medium text-blue-800 bg-blue-100 rounded-full hover:bg-blue-200 dark:bg-blue-900 dark:text-blue-300 dark:hover:bg-blue-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {batchKind === 'speed' ? `下载测速中 ${batchDone}/${batchTotal}…` : '一键测下载速度'}
                            </button>
                            <button
                                onClick={loadData}
                                className="px-3 py-1 text-xs font-medium text-blue-800 bg-blue-100 rounded-full hover:bg-blue-200 dark:bg-blue-900 dark:text-blue-300 dark:hover:bg-blue-800 transition-colors"
                            >
                                <RotateCw className="w-3.5 h-3.5 mr-1 inline-block" />
                                刷新
                            </button>
                            </div>
                        </div>
                </div>
                </div>

            {/* 场景管理：列出全部场景和个数，可删除自定义命名的场景 */}
            {showSceneManage && (
                <div className="mb-4 p-3 bg-gray-50 dark:bg-gray-700 rounded-lg">
                    <div className="flex items-center justify-between mb-2">
                        <span className="text-sm font-medium text-gray-700 dark:text-gray-300">场景管理（共 {uniqueScenes.length} 个场景）</span>
                        <button
                            type="button"
                            onClick={() => setShowSceneManage(false)}
                            className="px-2 py-0.5 text-xs font-medium text-gray-600 bg-gray-100 rounded-full hover:bg-gray-200 dark:bg-gray-600 dark:text-gray-300 dark:hover:bg-gray-500 transition-colors"
                        >
                            收起
                        </button>
                    </div>
                    {uniqueScenes.length === 0 ? (
                        <p className="text-sm text-gray-500 dark:text-gray-400">暂无已保存场景</p>
                    ) : (
                        <div className="flex flex-wrap gap-2">
                            {uniqueScenes.map((s) => {
                                const count = items.filter((i) => i.sceneName === s).length;
                                return (
                                    <span key={s} className="inline-flex items-center gap-2 px-2.5 py-1 text-xs font-medium rounded-full bg-white text-gray-700 border border-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:border-gray-600">
                                        {s}（{count} 个）
                                        <button
                                            type="button"
                                            title={`删除场景 ${s}`}
                                            onClick={() => void handleDeleteScene(s)}
                                            className="px-2 py-0.5 text-xs font-medium text-red-800 bg-red-100 rounded-full hover:bg-red-200 dark:bg-red-900 dark:text-red-300 dark:hover:bg-red-800 transition-colors"
                                        >
                                            删除
                                        </button>
                                    </span>
                                );
                            })}
                        </div>
                    )}
                </div>
            )}

            {/* 批量测试进度条：跑的时候才显示，跑完就消失；测抖动是 3 遍全量，第几遍也写出来 */}
            {batchKind !== null && batchTotal > 0 && (
                <div className="mb-4">
                    <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400 mb-1">
                        <span>
                            {batchKind === 'probe' ? '测探针中' : batchKind === 'latency' ? '测延迟中' : batchKind === 'jitter' ? `测抖动中${batchRounds > 0 ? ` · 第 ${batchPass} / ${batchRounds} 轮` : ''}` : '下载测速中'}
                        </span>
                        <span className="flex items-center gap-2">
                            <span>{batchDone} / {batchTotal}（{Math.round((batchDone / batchTotal) * 100)}%）</span>
                            <button
                                type="button"
                                onClick={handleCancelBatch}
                                disabled={cancelling}
                                className="px-2 py-0.5 text-xs font-medium text-red-800 bg-red-100 rounded-full hover:bg-red-200 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {cancelling ? '取消中…' : '取消'}
                            </button>
                        </span>
                    </div>
                    <div className="w-full h-2 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
                        <div
                            className={`h-full rounded-full transition-all ${batchKind === 'probe' ? 'bg-teal-500' : batchKind === 'latency' ? 'bg-emerald-500' : batchKind === 'jitter' ? 'bg-amber-500' : 'bg-blue-500'}`}
                            style={{ width: `${Math.min(100, Math.round((batchDone / batchTotal) * 100))}%` }}
                        />
                    </div>
                </div>
            )}

            <div className="overflow-auto" style={{ maxHeight: '600px' }}>
                <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                    <thead className="bg-gray-50 dark:bg-gray-700 sticky top-0 z-10">
                        <tr>
                            <th className="px-4 py-3 text-left">
                                <input 
                                    type="checkbox" 
                                    checked={isAllSelected}
                                    onChange={(e) => handleSelectAll(e.target.checked)}
                                    className="rounded text-purple-600 focus:ring-purple-500 h-4 w-4"
                                />
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('ip')} className="hover:text-gray-800 dark:hover:text-white" title="按 IP/域名排序">IP/域名{sortArrow('ip')}</button>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">来源</th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('port')} className="hover:text-gray-800 dark:hover:text-white" title="按端口排序">端口{sortArrow('port')}</button>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('latency')} className="hover:text-gray-800 dark:hover:text-white" title="按延迟排序">延迟{sortArrow('latency')}</button>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('lossPct')} className="hover:text-gray-800 dark:hover:text-white" title="按丢包排序">丢包{sortArrow('lossPct')}</button>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('jitterMs')} className="hover:text-gray-800 dark:hover:text-white" title="按抖动排序">抖动{sortArrow('jitterMs')}</button>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('speedMbps')} className="hover:text-gray-800 dark:hover:text-white" title="按下载速度排序">下载速度{sortArrow('speedMbps')}</button>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('colo')} className="hover:text-gray-800 dark:hover:text-white" title="按地区代码排序">地区代码{sortArrow('colo')}</button>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <select
                                    value={effectiveRegion}
                                    onChange={(e) => setSelectedRegion(e.target.value)}
                                    className="px-2 py-1 text-xs font-medium normal-case text-gray-700 bg-white border border-gray-200 rounded-full hover:border-gray-300 dark:bg-gray-800 dark:text-gray-200 dark:border-gray-600 outline-none cursor-pointer"
                                    title="按地区筛选（和上面筛选栏联动）"
                                >
                                    <option value="all">地区：全部</option>
                                    {regionOptions.map(({ colo, count }) => (
                                        <option key={colo} value={colo}>{colo} · {getColoName(colo)}（{count} 个）</option>
                                    ))}
                                </select>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('scene')} className="hover:text-gray-800 dark:hover:text-white" title="按场景排序">场景{sortArrow('scene')}</button>
                            </th>
                            <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                                <button type="button" onClick={() => toggleSort('probe')} className="hover:text-gray-800 dark:hover:text-white" title="按探针排序（通 / 不通 / 未测）">探针{sortArrow('probe')}</button>
                            </th>
                        </tr>
                    </thead>
                    <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
                        {loading ? (
                            <tr><td colSpan={12} className="px-4 py-4 text-center text-gray-500">加载中...</td></tr>
                        ) : filteredItems.length === 0 ? (
                            <tr><td colSpan={12} className="px-4 py-4 text-center text-gray-500">暂无数据</td></tr>
                        ) : (
                            filteredItemsSorted.map((item) => (
                                <tr key={`${item.ip}-${item.port}-${item.sceneName}`} className="hover:bg-gray-50 dark:hover:bg-gray-700">
                                    <td className="px-4 py-2">
                                        <input 
                                            type="checkbox"
                                            checked={selectedItems.has(`${item.ip}:${item.port}#${item.sceneName}`)}
                                            onChange={(e) => handleCheckboxChange(`${item.ip}:${item.port}#${item.sceneName}`, e.target.checked)}
                                            className="rounded text-purple-600 focus:ring-purple-500 h-4 w-4"
                                        />
                                    </td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm font-mono text-gray-900 dark:text-white">
                                        {item.ip}
                                        {item.domain && <span className="ml-2 px-1.5 py-0.5 text-[10px] rounded bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300">域名</span>}
                                    </td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">{item.source ? SOURCE_LABELS[item.source] : '-'}</td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">{item.port}</td>
                                    <td className={`px-4 py-2 whitespace-nowrap text-sm font-semibold ${getLatencyColor(item.latency)}`}>
                                        {item.latency > -1 ? `${item.latency}ms` : 'N/A'}
                                    </td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">{item.lossPct !== undefined ? `${lossText(item.lossPct)}%` : '-'}</td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">{item.jitterMs !== undefined ? `${item.jitterMs}ms` : '-'}</td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                                        {(() => {
                                            const t = rowTests[itemKey(item)];
                                            if (t?.testing === 'speed') return <span className="text-blue-600">测速中…</span>;
                                            if (t?.speed && !t.speed.ok) {
                                                const err = t.speed.error || '测速失败';
                                                const is429 = /429/.test(err);
                                                return <span className="font-semibold text-red-600 whitespace-normal break-all" title={err}>{is429 ? '测速限流' : err}</span>;
                                            }
                                            return <span className="font-semibold text-blue-600">{(item.speedMbps ?? 0).toFixed(1)} MB/s</span>;
                                        })()}
                                    </td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">{item.colo || '-'}</td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">{item.colo ? <RegionDisplay colo={item.colo} flagSize="sm" /> : '-'}</td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">{item.sceneName}</td>
                                    <td className="px-4 py-2 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                                        {(() => {
                                            const t = rowTests[itemKey(item)];
                                            if (t?.testing === 'probe') return <span className="text-teal-600">探针中…</span>;
                                            if (t?.probe) {
                                                return t.probe.ok
                                                    ? <span className="font-semibold text-green-600">通过</span>
                                                    : <span className="font-semibold text-red-600" title={t.probe.error || ''}>失败</span>;
                                            }
                                            return <span className="text-gray-400">-</span>;
                                        })()}
                                    </td>
                                </tr>
                            ))
                        )}
                    </tbody>
                </table>

            </div>
            <div className="mt-8 flex justify-center gap-4">
                    <button onClick={handleExportCsv} className="flex items-center px-4 py-2 font-bold text-white bg-green-600 rounded hover:bg-green-700 transition-colors">
                        <File className="w-4 h-4 mr-2" />
                        导出 CSV
                    </button>
                    <button onClick={handleExportTxt} className="flex items-center px-4 py-2 font-bold text-white bg-blue-600 rounded hover:bg-blue-700 transition-colors">
                         <FileText className="w-4 h-4 mr-2" />
                        导出 TXT
                    </button>
                    <button onClick={handleCopyToClipboard} className="flex items-center px-4 py-2 font-bold text-white bg-purple-600 rounded hover:bg-purple-700 transition-colors">
                        <Copy className="w-4 h-4 mr-2" />
                        复制
                    </button>
                    <button
                        onClick={() => {
                            if (selectedInScopeCount === 0) {
                                showToast('请先勾选要另存的 IP，二次扫完好的勾上再存', 'warning');
                                return;
                            }
                            setShowSaveAsModal(true);
                        }}
                        title="场景里二次扫完，勾上好的 IP，另存到一个新场景，原场景不动"
                        className="flex items-center px-4 py-2 font-bold text-white bg-teal-600 rounded hover:bg-teal-700 transition-colors"
                    >
                        <Copy className="w-4 h-4 mr-2" />
                        另存为
                    </button>
                    <button
                        onClick={() => {
                            if (selectedInScopeCount === 0) {
                                showToast('请先勾选要转移的 IP', 'warning');
                                return;
                            }
                            setShowMoveModal(true);
                        }}
                        title="勾上要移走的 IP，转移到一个新场景，原场景里不再保留这些 IP"
                        className="flex items-center px-4 py-2 font-bold text-white bg-amber-600 rounded hover:bg-amber-700 transition-colors"
                    >
                        <MoveRight className="w-4 h-4 mr-2" />
                        转移
                    </button>
            </div>
            {/* 另存为弹窗：输入新场景名，确认后把勾选的 IP 另存过去 */}
            {showSaveAsModal && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
                    onClick={() => setShowSaveAsModal(false)}
                >
                    <div
                        className="bg-white dark:bg-gray-800 rounded-lg shadow-xl p-6 w-full max-w-sm"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <h3 className="text-lg font-semibold text-gray-700 dark:text-gray-200 mb-4">另存为新场景</h3>
                        <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">已勾选 {selectedInScopeCount} 个 IP，存到一个新场景，原场景不动，新场景进场景管理。</p>
                        <input
                            type="text"
                            autoFocus
                            value={saveAsName}
                            onChange={(e) => setSaveAsName(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') void handleSaveAsSelected();
                            }}
                            placeholder="另外一个场景名，比如 CF-2"
                            className="w-full p-2 border rounded-md text-sm dark:bg-gray-600 dark:border-gray-500 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none mb-4"
                        />
                        <div className="flex justify-end gap-3">
                            <button
                                type="button"
                                onClick={() => setShowSaveAsModal(false)}
                                className="px-4 py-2 text-sm font-medium text-gray-800 bg-gray-100 rounded-md hover:bg-gray-200 dark:bg-gray-600 dark:text-gray-300 dark:hover:bg-gray-500 transition-colors"
                            >
                                取消
                            </button>
                            <button
                                type="button"
                                onClick={() => void handleSaveAsSelected()}
                                disabled={isSavingAs || !saveAsName.trim()}
                                className="px-4 py-2 text-sm font-medium text-white bg-teal-600 rounded-md hover:bg-teal-700 transition-colors disabled:bg-gray-400 disabled:cursor-not-allowed"
                            >
                                {isSavingAs ? '另存中...' : '确定另存'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {/* 转移弹窗：输入新场景名，确认后把勾选的 IP 移过去，原场景里不再保留 */}
            {showMoveModal && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
                    onClick={() => setShowMoveModal(false)}
                >
                    <div
                        className="bg-white dark:bg-gray-800 rounded-lg shadow-xl p-6 w-full max-w-sm"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <h3 className="text-lg font-semibold text-gray-700 dark:text-gray-200 mb-4">转移到新场景</h3>
                        <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">已勾选 {selectedInScopeCount} 个 IP，移到一个新场景，原场景里不再保留这些 IP，新场景进场景管理。</p>
                        <input
                            type="text"
                            autoFocus
                            value={moveName}
                            onChange={(e) => setMoveName(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') void handleMoveSelected();
                            }}
                            placeholder="另外一个场景名，比如 CF-2"
                            className="w-full p-2 border rounded-md text-sm dark:bg-gray-600 dark:border-gray-500 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none mb-4"
                        />
                        <div className="flex justify-end gap-3">
                            <button
                                type="button"
                                onClick={() => setShowMoveModal(false)}
                                className="px-4 py-2 text-sm font-medium text-gray-800 bg-gray-100 rounded-md hover:bg-gray-200 dark:bg-gray-600 dark:text-gray-300 dark:hover:bg-gray-500 transition-colors"
                            >
                                取消
                            </button>
                            <button
                                type="button"
                                onClick={() => void handleMoveSelected()}
                                disabled={isMoving || !moveName.trim()}
                                className="px-4 py-2 text-sm font-medium text-white bg-amber-600 rounded-md hover:bg-amber-700 transition-colors disabled:bg-gray-400 disabled:cursor-not-allowed"
                            >
                                {isMoving ? '转移中...' : '确定转移'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
                </>
            )}
        </div>
    );
}