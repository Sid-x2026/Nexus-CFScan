// Nexus-CFScan v2 发现新 IP（扫描区）
// 一键「扫一段」+ 收起来的高级设置；扫到的合格 IP 自动进优选池。

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Radar, ChevronDown, ChevronUp, RefreshCw, Square, Globe, Upload,
  Save, Download, Trash2, ShieldCheck, Loader2, Search, Pause, Play,
  X, AlertTriangle, Ban,
} from 'lucide-react';
import {
  CF_CIDR_LIST, CM_CIDR_URL, COLO_ORDER, CF_PORTS,
  parseCidrList, cidrSize, totalIps, planIpGeneration, formatIpCount,
  parseDirectEntries, isDomainName, resolveDomainToIp, randomCfPort,
  type CidrSegment, type ScanResult, type SourceKind, SOURCE_LABELS,
} from '../utils/scanner';
import { countryOfColo, regionOfColo, REGION_META, getColoText, type RegionId } from '../utils/colo';
import { thresholdForRegion, loosestThreshold, type V2Settings } from '../utils/settings';
import {
  addToBlacklist, blacklistCount,
  groupBlacklistByColo, exportBlacklistText, downloadText, removeBlacklistGroups,
  blacklistGroupKey,
  type BlacklistMap,
} from '../utils/blacklist';
import {
  addToCustomBlacklist, removeCustomBlacklistIp, parseCustomBlacklistText,
  exportCustomBlacklistText, type CustomBlacklistMap, type CustomBlacklistEntry,
} from '../utils/customBlacklist';
import {
  startAgentScan, fetchAgentProgress, stopAgentScan,
  type AgentResult,
} from '../utils/localAgent';
import {
  getCloudflareIps, syncCloudflareIps, getThirdPartySources,
  saveThirdPartySources, getThirdPartySourceIps,
} from '../api';
import { ScanLogPanel } from './ScanLogPanel';

export type ToastFn = (msg: string, type?: 'success' | 'error' | 'info') => void;

interface DiscoverProps {
  agentBaseUrl: string | null;
  agentOnline: boolean;
  settings: V2Settings;
  onSettingsChange: (s: V2Settings) => void;
  onQualified: (results: ScanResult[], segTag: string) => void;
  onScanStateChange: (running: boolean) => void;
  toast: ToastFn;
  blacklist: BlacklistMap;
  onBlacklistChange: (m: BlacklistMap) => void;
  customBlacklist: CustomBlacklistMap;
  onCustomBlacklistChange: (m: CustomBlacklistMap) => void;
}

const THIRD_DIRECT_KEY = 'THIRD_PARTY_DIRECT_ENTRIES';
const DOMAIN_LIST_URL = 'https://raw.githubusercontent.com/cmliu/BestCF/main/cf_domains.txt';

const isUrlLine = (line: string) => /^https?:\/\//i.test(line.trim());
function splitCombined(text: string): { urls: string[]; direct: string[] } {
  const urls: string[] = [];
  const direct: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (isUrlLine(line)) urls.push(line);
    else direct.push(line);
  }
  return { urls, direct };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** agent 结果 → v2 扫描结果（延迟取 agent 的达标延迟，即 TCP 拨号时间） */
function toScanResult(r: AgentResult): ScanResult {
  return {
    ip: r.ip || r.host,
    port: r.port,
    colo: r.colo || undefined,
    country: countryOfColo(r.colo),
    latencyMs: r.latency,
    latencies: r.latencies,
    jitterMs: r.jitterMs,
    lossPct: r.lossPct,
    speedMbps: r.speedMbps,
    probeOk: r.ok,
    probeError: r.error || undefined,
  };
}

const REGION_ROWS: { id: Exclude<RegionId, 'other'>; label: string }[] = [
  { id: 'asia', label: '亚洲' },
  { id: 'us', label: '美国' },
  { id: 'eu', label: '欧洲' },
];

export function Discover(props: DiscoverProps) {
  const {
    agentBaseUrl, agentOnline, settings, onSettingsChange,
    onQualified, onScanStateChange, toast, blacklist, onBlacklistChange,
    customBlacklist, onCustomBlacklistChange,
  } = props;

  const [source, setSource] = useState<SourceKind>('cf');
  const [countPreset, setCountPreset] = useState<number | 'full'>(500);
  const [countCustom, setCountCustom] = useState('');
  const [threads, setThreads] = useState(settings.defaultThreads);
  const [portMode, setPortMode] = useState<'random' | number>(443);
  const [colos, setColos] = useState<string[]>(() => Object.values(REGION_META).flatMap((r) => r.defaultColos));
  const [expandedRegion, setExpandedRegion] = useState<RegionId | null>(null);

  // 段库
  const [cfSegments, setCfSegments] = useState<CidrSegment[]>([]);
  const [cmSegments, setCmSegments] = useState<CidrSegment[]>([]);
  const [cfFallback, setCfFallback] = useState(false);
  const [segmentsLoading, setSegmentsLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);

  // 域名源
  const [domainText, setDomainText] = useState('');
  const [domainLoading, setDomainLoading] = useState(false);

  // 第三方源
  const [thirdText, setThirdText] = useState('');
  const [thirdSaving, setThirdSaving] = useState(false);
  const [thirdStats, setThirdStats] = useState<Record<string, { count: number; error?: string }>>({});
  const [thirdLoading, setThirdLoading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // 扫描状态
  const [scanRunning, setScanRunning] = useState(false);
  const [scanBatch, setScanBatch] = useState(0);
  const [scanTotalBatches, setScanTotalBatches] = useState(0);
  const [scanScanned, setScanScanned] = useState(0);
  const [scanQualified, setScanQualified] = useState(0);
  const [scanSegTag, setScanSegTag] = useState('');
  const [scanStats, setScanStats] = useState<{ total: number; filtered: number; willScan: number } | null>(null);
  const [zeroResult, setZeroResult] = useState<{ segTag: string } | null>(null);
  // CF 限流提示：agent 报 rateLimited 时填原因，横幅一直显示到下次扫描或用户点 ×
  const [rateLimitInfo, setRateLimitInfo] = useState<string | null>(null);
  const stopRef = useRef(false);
  const [scanPaused, setScanPaused] = useState(false);
  const pausedRef = useRef(false);
  const blacklistRef = useRef(blacklist);
  blacklistRef.current = blacklist;
  const customBlacklistRef = useRef(customBlacklist);
  customBlacklistRef.current = customBlacklist;

  // ---- 段库加载 ----
  useEffect(() => {
    const load = async () => {
      setSegmentsLoading(true);
      try {
        const data = await getCloudflareIps().catch(() => null);
        if (data && data.ipv4_cidrs?.length) {
          setCfSegments(data.ipv4_cidrs.map((c) => ({ cidr: c, selected: true })));
          setCfFallback(false);
        } else {
          // KV 空了也能扫：用代码里内置的 CF 官方段兜底
          setCfSegments(CF_CIDR_LIST.map((c) => ({ cidr: c, selected: true })));
          setCfFallback(true);
        }
        if (data && data.cm_cidrs?.length) {
          setCmSegments(data.cm_cidrs.map((c) => ({ cidr: c, selected: true })));
        } else {
          // 兜底：直接拉 cmliu 的 CF-CIDR.txt
          try {
            const res = await fetch(CM_CIDR_URL);
            if (res.ok) {
              const text = await res.text();
              const cidrs = parseCidrList(text);
              setCmSegments(cidrs.map((c) => ({ cidr: c, selected: true })));
            }
          } catch {
            setCmSegments([]);
          }
        }
      } finally {
        setSegmentsLoading(false);
      }
    };
    load();
  }, []);

  // ---- 第三方源加载（合并框：URL + 直接条目） ----
  useEffect(() => {
    const load = async () => {
      try {
        const urls = await getThirdPartySources().catch(() => [] as string[]);
        let localDirect = '';
        try { localDirect = localStorage.getItem(THIRD_DIRECT_KEY) || ''; } catch { /* 忽略 */ }
        const seen = new Set<string>();
        const merged: string[] = [];
        for (const line of [...(Array.isArray(urls) ? urls : []), ...localDirect.split('\n')]) {
          const t = line.trim();
          if (!t || seen.has(t)) continue;
          seen.add(t);
          merged.push(t);
        }
        setThirdText(merged.join('\n'));
      } catch {
        // 忽略加载失败
      }
    };
    load();
  }, []);

  const effectiveCount = (): number | 'full' => {
    const custom = parseInt(countCustom, 10);
    if (countCustom.trim() && !Number.isNaN(custom) && custom > 0) return custom;
    return countPreset;
  };

  const selectedCfCidrs = cfSegments.filter((s) => s.selected).map((s) => s.cidr);
  const selectedCmCidrs = cmSegments.filter((s) => s.selected).map((s) => s.cidr);
  const selectedSegTotal = source === 'cf'
    ? totalIps(selectedCfCidrs)
    : source === 'cm'
      ? totalIps(selectedCmCidrs)
      : 0;
  const curSegments = source === 'cf' ? cfSegments : cmSegments;
  const allSegsSelected = curSegments.length > 0 && curSegments.every((s) => s.selected);

  // ---- 同步最新 IP 段 ----
  const handleSync = async () => {
    setSyncing(true);
    try {
      const data = await syncCloudflareIps();
      if (data.ipv4_cidrs?.length) {
        setCfSegments(data.ipv4_cidrs.map((c) => ({ cidr: c, selected: true })));
        setCfFallback(false);
      }
      if (data.cm_cidrs?.length) {
        setCmSegments(data.cm_cidrs.map((c) => ({ cidr: c, selected: true })));
      }
      toast('IP 段已同步到最新', 'success');
    } catch {
      toast('同步失败，请稍后重试', 'error');
    } finally {
      setSyncing(false);
    }
  };

  // ---- 域名列表导入 ----
  const handleLoadDomains = async () => {
    setDomainLoading(true);
    try {
      const res = await fetch(DOMAIN_LIST_URL);
      if (!res.ok) throw new Error('fetch failed');
      const text = await res.text();
      const domains = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      setDomainText(domains.join('\n'));
      toast(`已导入 ${domains.length} 个域名`, 'success');
    } catch {
      toast('导入域名列表失败，请检查网络后重试', 'error');
    } finally {
      setDomainLoading(false);
    }
  };

  // ---- 第三方源保存（URL 存 KV，直接条目存浏览器） ----
  const handleSaveThird = async () => {
    setThirdSaving(true);
    try {
      const { urls, direct } = splitCombined(thirdText);
      await saveThirdPartySources(urls);
      try { localStorage.setItem(THIRD_DIRECT_KEY, direct.join('\n')); } catch { /* 忽略 */ }
      toast(`已保存：链接源 ${urls.length} 条 · 直接条目 ${direct.length} 条`, 'success');
    } catch {
      toast('保存失败', 'error');
    } finally {
      setThirdSaving(false);
    }
  };

  // ---- 第三方源逐源拉取统计 ----
  const handleLoadThirdStats = async () => {
    const { urls } = splitCombined(thirdText);
    if (!urls.length) { toast('没有链接源可拉取', 'info'); return; }
    setThirdLoading(true);
    const stats: Record<string, { count: number; error?: string }> = {};
    for (const u of urls) {
      try {
        const stat = await getThirdPartySourceIps(u);
        stats[u] = { count: stat.count, error: stat.status === 'ok' ? undefined : (stat.error || '拉取失败') };
      } catch {
        stats[u] = { count: 0, error: '拉取失败' };
      }
    }
    setThirdStats(stats);
    setThirdLoading(false);
  };

  // ---- 构建本次扫描的候选 IP ----
  async function buildCandidates(countOverride?: number | 'full'): Promise<{ candidates: string[]; total: number; segTag: string }> {
    const count = countOverride ?? effectiveCount();
    const dateTag = new Date().toLocaleDateString('zh-CN');
    if (source === 'cf' || source === 'cm') {
      const cidrs = source === 'cf' ? selectedCfCidrs : selectedCmCidrs;
      if (!cidrs.length) throw new Error('请至少选择一个 IP 段');
      const plan = planIpGeneration(cidrs, count === 'full' ? Number.MAX_SAFE_INTEGER : count);
      const segTag = cidrs.length === 1
        ? `${SOURCE_LABELS[source]} ${cidrs[0]}`
        : `${SOURCE_LABELS[source]} ${cidrs.length}段`;
      return { candidates: plan.targets, total: plan.totalInSegments, segTag: `${segTag} · ${dateTag}` };
    }
    if (source === 'domain') {
      const domains = domainText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      if (!domains.length) throw new Error('请先输入或导入域名');
      const useDomains = count === 'full' ? domains : domains.slice(0, count);
      // 域名解析：5 个并发
      const resolved: string[] = [];
      for (const batch of chunk(useDomains, 5)) {
        const results = await Promise.all(batch.map((d) => resolveDomainToIp(d)));
        for (const ip of results) if (ip) resolved.push(ip);
      }
      if (!resolved.length) throw new Error('域名解析失败，未得到任何 IP');
      return { candidates: resolved, total: domains.length, segTag: `域名 ${useDomains.length}个 · ${dateTag}` };
    }
    // 第三方
    const { urls, direct } = splitCombined(thirdText);
    const all: string[] = [];
    for (const u of urls) {
      try {
        const stat = await getThirdPartySourceIps(u);
        for (const item of stat.ips || []) all.push(item.ip);
      } catch {
        // 单个源拉取失败就跳过
      }
    }
    const { items, invalid } = parseDirectEntries(direct.join('\n'));
    for (const it of items) {
      if (isDomainName(it.host)) {
        const ip = await resolveDomainToIp(it.host);
        if (ip) all.push(ip);
      } else {
        all.push(it.port ? `${it.host}:${it.port}` : it.host);
      }
    }
    if (invalid.length) toast(`第三方直接条目里有 ${invalid.length} 行格式不对，已跳过`, 'info');
    const deduped = Array.from(new Set(all));
    if (!deduped.length) throw new Error('第三方源没有可用的 IP');
    const use = count === 'full' ? deduped : deduped.slice(0, count);
    return { candidates: use, total: deduped.length, segTag: `第三方 ${use.length}个 · ${dateTag}` };
  }

  // ---- 扫描主流程 ----
  const runScan = async (countOverride?: number | 'full') => {
    if (scanRunning) return;
    if (!agentOnline || !agentBaseUrl) {
      toast('本地代理未连接，请先启动本地代理（默认端口 13335）', 'error');
      return;
    }
    if (!settings.probeHost.trim()) {
      toast('请先填写探针域名', 'error');
      return;
    }
    setZeroResult(null);
    setRateLimitInfo(null);
    setScanStats(null);
    let candidates: string[];
    let total: number;
    let segTag: string;
    try {
      const built = await buildCandidates(countOverride);
      candidates = built.candidates;
      total = built.total;
      segTag = built.segTag;
    } catch (e) {
      toast(e instanceof Error ? e.message : '准备扫描目标失败', 'error');
      return;
    }
    // 去重 + 黑名单过滤（只在开头过一次；SHU 2026-12-05：自动黑名单只过滤勾选的组，未勾选的组不进过滤、可重新扫；手动黑名单里的 IP 全部直接过滤）
    const deduped = Array.from(new Set(candidates));
    const bl = blacklistRef.current;
    const unchecked = blUncheckedRef.current;
    const customBl = customBlacklistRef.current;
    const fresh = deduped.filter((ip) => {
      const bare = ip.split(':')[0];
      if (customBl[bare]) return false;
      const entry = bl[bare];
      if (!entry) return true;
      return unchecked.has(blacklistGroupKey(entry));
    });
    const filtered = deduped.length - fresh.length;
    setScanStats({ total, filtered, willScan: fresh.length });
    if (!fresh.length) {
      toast('该段的 IP 都在黑名单里（自动黑名单勾选的组 / 手动黑名单），可取消勾选对应组后重扫，或换一段', 'info');
      return;
    }
    const batches = chunk(fresh, 500);
    const loosest = loosestThreshold(settings.thresholds, colos.map((c) => regionOfColo(c)));
    setScanRunning(true);
    onScanStateChange(true);
    setScanBatch(0);
    setScanTotalBatches(batches.length);
    setScanScanned(0);
    setScanQualified(0);
    setScanSegTag(segTag);
    stopRef.current = false;
    pausedRef.current = false;
    setScanPaused(false);
    let totalQualified = 0;
    let scannedSoFar = 0;
    try {
      for (let i = 0; i < batches.length; i++) {
        if (stopRef.current) break;
        // 暂停时等待（当前批跑完再停，批内不暂停）
        while (pausedRef.current && !stopRef.current) {
          await sleep(500);
        }
        if (stopRef.current) break;
        const batchIps = batches[i];
        const targets = batchIps.map((raw) => {
          const [host, portStr] = raw.split(':');
          const port = portStr ? parseInt(portStr, 10) : (portMode === 'random' ? randomCfPort() : portMode);
          return { host, ip: host, port, source };
        });
        await startAgentScan(agentBaseUrl, {
          targets,
          threads,
          // 扫描延迟上限只决定 agent 探到哪一步（拨号超上限的不做探针）；进池仍按各地区阈值在前端精确卡。
          // 取 max 是防止上限设得比地区阈值还低、反把池子卡死。
          latencyLimit: Math.max(settings.scanLatencyCapMs, loosest),
          probeHost: settings.probeHost.trim(),
          sni: settings.probeHost.trim(),
          source,
          rounds: 1,
          lossLimit: 10,
          scanMode: 'tcping',
          coloFilter: colos,
        });
        let since = 0;
        let lastDone = 0;
        const batchQualified: ScanResult[] = [];
        const batchColo = new Map<string, { colo?: string; country?: string }>();
        // 本批失败清单（v0.3.1+ agent 返回）：IP → 失败阶段。
        // probe-failed = TLS 握手失败；not-passed = 没走到探针（拨号失败或延迟/丢包超阈值）。
        // 前端合并进 map，重复写幂等；旧 agent 不返回 failed 字段时为空。
        const batchFail = new Map<string, string>();
        // 任一轮 poll 返回过 failed 字段即为真：用于识别新 agent；旧 agent
        // 从不返回 failed，批末回落到原来的 plain 未知。
        let sawFailedList = false;
        // 本批真正完成测量的 IP（裸 IP）。轮询里从 agent 的 attempted 全量
        // 列表累计，批末写黑名单时只对这里面的 IP 写——中途停止时没扫过
        // 的 IP 不会进黑名单，下次还能再扫。
        const attemptedSet = new Set<string>();
        while (!stopRef.current) {
          const p = await fetchAgentProgress(agentBaseUrl, since);
          since += p.count;
          lastDone = p.done;
          for (const ip of p.attempted ?? []) attemptedSet.add(ip);
          if (p.failed !== undefined) sawFailedList = true;
          for (const f of p.failed ?? []) batchFail.set(f.ip, f.stage);
          for (const r of p.results) {
            const sr = toScanResult(r);
            batchColo.set(sr.ip, { colo: sr.colo, country: sr.country });
            // 精确地区阈值 + 机房选择过滤（第三方源后端不做机房过滤，这里补）
            if (sr.latencyMs === undefined) continue;
            if (colos.length && sr.colo && !colos.includes(sr.colo)) continue;
            const region = regionOfColo(sr.colo);
            const limit = thresholdForRegion(settings.thresholds, region);
            if (sr.latencyMs > limit) continue;
            batchQualified.push({ ...sr, addedAt: new Date().toISOString(), segTag });
          }
          // 机房过滤掉的 IP（延迟+握手都过了，机房不在选中列表里）：
          // 只记机房进 batchColo，黑名单按机房分；不进 batchQualified，不进池。
          for (const r of p.filtered ?? []) {
            const sr = toScanResult(r);
            batchColo.set(sr.ip, { colo: sr.colo, country: sr.country });
          }
          setScanBatch(i + 1);
          setScanScanned(scannedSoFar + p.done);
          // agent 明确报限流：记下原因并中止整轮扫描（不再发下一批）
          if (p.rateLimited) {
            setRateLimitInfo(p.rateLimitReason || '检测到 CF 限流');
            stopRef.current = true;
            break;
          }
          if (!p.running) break;
          await sleep(1000);
        }
        scannedSoFar += lastDone;
        // 本批扫过的 IP 记进黑名单（达标与否都记）；只记 attemptedSet 里的
        // （真正测完的），中途停止时没扫过的 IP 不写，下次还能再扫。
        const { map: nextBl } = addToBlacklist(
          blacklistRef.current,
          batchIps
            .filter((raw) => attemptedSet.has(raw.split(':')[0]))
            .map((raw) => {
            const bare = raw.split(':')[0];
            const info = batchColo.get(bare);
            // 分类（v0.3.1）：batchColo 里有记录且有 colo → 原样（真实机房）；
            // 在 batchColo 里但没 colo → 探针成功但 trace 没拿到机房（no-colo）；
            // batchFail 里 probe-failed → TLS 握手失败；别的 → 没走到探针；
            // 两边都不在：新 agent 下理论上到不了，防御记 not-passed；
            // 旧 agent（没 failed 字段）则不带 status，保持原来行为。
            if (info?.colo) return { ip: bare, colo: info.colo, country: info.country };
            if (info) return { ip: bare, country: '未知', status: 'no-colo' as const };
            const stage = batchFail.get(bare);
            if (stage === 'probe-failed') return { ip: bare, country: '未知', status: 'probe-failed' as const };
            if (stage) return { ip: bare, country: '未知', status: 'not-passed' as const };
            if (sawFailedList) return { ip: bare, country: '未知', status: 'not-passed' as const };
            return { ip: bare, country: '未知' };
          }),
        );
        onBlacklistChange(nextBl);
        // 合格的进优选池（有结果才写 KV，省写入次数）
        if (batchQualified.length) {
          totalQualified += batchQualified.length;
          setScanQualified(totalQualified);
          onQualified(batchQualified, segTag);
        }
        if (stopRef.current) break;
        if (i < batches.length - 1) {
          // 批间隔等待（暂停时倒计时停住）
          let waited = 0;
          const total = settings.batchIntervalSec * 1000;
          while (waited < total && !stopRef.current) {
            await sleep(500);
            if (!pausedRef.current) waited += 500;
          }
          if (stopRef.current) break;
        }
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : '扫描出错', 'error');
    } finally {
      setScanRunning(false);
      onScanStateChange(false);
      pausedRef.current = false;
      setScanPaused(false);
      if (totalQualified === 0 && !stopRef.current) {
        setZeroResult({ segTag });
      } else if (totalQualified > 0) {
        toast(`本次扫描完成，${totalQualified} 个合格 IP 已进入优选池`, 'success');
      }
    }
  };

  const handleStop = async () => {
    stopRef.current = true;
    if (agentBaseUrl) {
      try { await stopAgentScan(agentBaseUrl); } catch { /* 忽略 */ }
    }
  };

  const handlePauseToggle = () => {
    const next = !pausedRef.current;
    pausedRef.current = next;
    setScanPaused(next);
  };

  // ---- 黑名单下拉框：勾选分组后导出 / 清除 ----
  // 下拉框按机房动态列出各 IP 库（没有的地区不显示），单个库没有直接删的 ×；
  // 黑名单勾选（SHU 2026-12-05）：勾选的库才是过滤名单，扫时只过滤勾选组里的 IP；
  // 取消勾选的组不进入过滤，下次扫可以重新扫（不用先清黑名单）。
  // 勾上的库也支持导出和清除。清除后这些 IP 就不在黑名单里了。
  // 未勾选的组存在 localStorage 里，刷新不丢；新组默认勾选（过滤）。
  const BL_UNCHECKED_KEY = 'CFSCAN_V2_BLACKLIST_UNCHECKED';
  const [blOpen, setBlOpen] = useState(false);
  const [blUnchecked, setBlUnchecked] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(BL_UNCHECKED_KEY);
      if (raw) return new Set(JSON.parse(raw) as string[]);
    } catch { /* 忽略 */ }
    return new Set();
  });
  const blUncheckedRef = useRef(blUnchecked);
  blUncheckedRef.current = blUnchecked;
  const blGroups = groupBlacklistByColo(blacklist);
  const blCount = blacklistCount(blacklist);
  // 勾选的组 = 所有组里没被取消勾选的；新组默认勾选
  const blChecked = useMemo(
    () => new Set(blGroups.map((g) => g.key).filter((k) => !blUnchecked.has(k))),
    [blGroups, blUnchecked],
  );
  // 未勾选状态持久化；已删的组从未勾选里清掉
  useEffect(() => {
    try {
      const keys = new Set(blGroups.map((g) => g.key));
      const cleaned = [...blUnchecked].filter((k) => keys.has(k));
      if (cleaned.length !== blUnchecked.size) setBlUnchecked(new Set(cleaned));
      localStorage.setItem(BL_UNCHECKED_KEY, JSON.stringify(cleaned));
    } catch { /* 忽略 */ }
  }, [blGroups, blUnchecked]);
  const toggleBlCheck = (key: string) => {
    setBlUnchecked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const toggleBlCheckAll = () => {
    if (blChecked.size === blGroups.length && blGroups.length > 0) setBlUnchecked(new Set(blGroups.map((g) => g.key)));
    else setBlUnchecked(new Set());
  };
  const handleExportCheckedBlacklist = () => {
    if (blChecked.size === 0) return;
    const filtered: BlacklistMap = {};
    for (const [ip, entry] of Object.entries(blacklist)) {
      const k = blacklistGroupKey(entry);
      if (blChecked.has(k)) filtered[ip] = entry;
    }
    const text = exportBlacklistText(filtered);
    downloadText(`cfscan-blacklist-selected-${new Date().toISOString().slice(0, 10)}.txt`, text);
    toast(`已导出勾选的 ${blChecked.size} 个库`, 'success');
  };
  const handleClearCheckedBlacklist = () => {
    if (blChecked.size === 0) return;
    const keys = [...blChecked];
    const total = blGroups.filter((g) => blChecked.has(g.key)).reduce((s, g) => s + g.ips.length, 0);
    if (window.confirm(`确定要清除勾选的 ${keys.length} 个库吗？共 ${total} 个 IP，清除后这些 IP 下次扫描时会重新扫。`)) {
      onBlacklistChange(removeBlacklistGroups(blacklist, keys));
      toast(`已清除勾选的 ${keys.length} 个库（${total} 个 IP）`, 'success');
    }
  };

  // ---- 手动黑名单（SHU 2026-12-05：自己加的不要的 IP，扫描时直接过滤，不用勾选） ----
  const [customText, setCustomText] = useState('');
  const customCount = Object.keys(customBlacklist).length;
  const customEntries = useMemo(
    () => Object.entries(customBlacklist).sort((a, b) => (b[1].addedAt || '').localeCompare(a[1].addedAt || '')),
    [customBlacklist],
  );
  const handleAddCustomManual = () => {
    const { ips, invalid } = parseCustomBlacklistText(customText);
    if (ips.length === 0) {
      toast(invalid > 0 ? `没有有效的 IP（${invalid} 行格式不对）` : '请先粘贴 IP', 'info');
      return;
    }
    const { map: next, added } = addToCustomBlacklist(customBlacklist, ips.map((ip) => ({ ip, source: 'manual' as const })));
    onCustomBlacklistChange(next);
    setCustomText('');
    toast(`已加入手动黑名单 ${added} 个${ips.length - added > 0 ? `（${ips.length - added} 个已在里面）` : ''}${invalid > 0 ? `，${invalid} 行格式不对已跳过` : ''}`, 'success');
  };
  const handleRemoveCustomIp = (ip: string) => {
    onCustomBlacklistChange(removeCustomBlacklistIp(customBlacklist, ip));
  };
  const handleExportCustomBlacklist = () => {
    if (customCount === 0) return;
    downloadText(`cfscan-manual-blacklist-${new Date().toISOString().slice(0, 10)}.txt`, exportCustomBlacklistText(customBlacklist));
    toast(`已导出手动黑名单 ${customCount} 个 IP`, 'success');
  };
  const handleClearCustomBlacklist = () => {
    if (customCount === 0) return;
    if (!window.confirm(`确定清空手动黑名单吗？里面的 ${customCount} 个 IP 都会删掉，之后扫描不再过滤它们。`)) return;
    onCustomBlacklistChange({});
    toast('手动黑名单已清空', 'success');
  };

  // ---- 手动黑名单按机房分组显示（跟自动黑名单一个样式：平时只显示一个按钮，点开才看） ----
  const [customBlOpen, setCustomBlOpen] = useState(false);
  const [expandedCustomGroup, setExpandedCustomGroup] = useState<string | null>(null);
  const customGroups = useMemo(() => {
    const map = new Map<string, { key: string; label: string; items: [string, CustomBlacklistEntry][] }>();
    for (const [ip, entry] of customEntries) {
      const key = entry.colo || entry.country || '未定位';
      const coloName = entry.colo ? getColoText(entry.colo) : '';
      const label = entry.colo ? (coloName && coloName !== entry.colo ? `${entry.colo} ${coloName}` : entry.colo) : key;
      const g = map.get(key) ?? { key, label, items: [] as [string, CustomBlacklistEntry][] };
      g.items.push([ip, entry]);
      map.set(key, g);
    }
    return [...map.values()].sort((a, b) => b.items.length - a.items.length);
  }, [customEntries]);
  const handleClearCustomGroup = (key: string) => {
    const g = customGroups.find((x) => x.key === key);
    if (!g) return;
    if (!window.confirm(`确定清空「${g.label}」这组吗？共 ${g.items.length} 个 IP，清除后这些 IP 下次扫描时会重新扫。`)) return;
    const next = { ...customBlacklist };
    for (const [ip] of g.items) delete next[ip];
    onCustomBlacklistChange(next);
    toast(`已清空「${g.label}」（${g.items.length} 个 IP）`, 'success');
  };

  // 扫描进度百分比：优先用已扫 / 本次将扫，拿不到时退回批数
  const scanProgressPct = scanRunning
    ? scanStats && scanStats.willScan > 0
      ? Math.min(100, Math.round((scanScanned / scanStats.willScan) * 100))
      : scanTotalBatches > 0
        ? Math.min(100, Math.round((scanBatch / scanTotalBatches) * 100))
        : 0
    : 0;

  const toggleColo = (colo: string) => {
    setColos((prev) => (prev.includes(colo) ? prev.filter((c) => c !== colo) : [...prev, colo]));
  };
  const toggleRegionAll = (regionColos: string[]) => {
    const allSelected = regionColos.every((c) => colos.includes(c));
    if (allSelected) setColos((prev) => prev.filter((c) => !regionColos.includes(c)));
    else setColos((prev) => Array.from(new Set([...prev, ...regionColos])));
  };

  const countLabel = countPreset === 'full' ? '全段' : String(countPreset);

  return (
    <section className="space-y-4">
      {/* 主卡片：一键扫一段 */}
      <div className="ios-card p-5">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-9 h-9 rounded-2xl bg-ios-blue/10 flex items-center justify-center shrink-0">
            <Radar className="w-5 h-5 text-ios-blue" />
          </div>
          <div className="flex-1">
            <h2 className="font-bold text-base">发现新 IP</h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">扫一段，合格的自动进优选池、自动测</p>
          </div>
          {!agentOnline && (
            <span className="ios-pill bg-ios-red/10 text-ios-red">本地代理未连接</span>
          )}
          {agentOnline && (
            <span className="ios-pill bg-ios-green/10 text-[#1f9d43]">本地代理已连接</span>
          )}
        </div>

        {/* 来源 */}
        <div className="ios-segmented w-full mb-4" role="tablist">
          {(['cf', 'cm', 'domain', 'third'] as SourceKind[]).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={source === k}
              onClick={() => setSource(k)}
              className="flex-1"
            >
              {SOURCE_LABELS[k]}
            </button>
          ))}
        </div>

        {/* 数量 + 扫一段 */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="ios-segmented">
            {[500, 1000, 2000].map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={countPreset === n && !countCustom}
                onClick={() => { setCountPreset(n); setCountCustom(''); }}
              >
                {n}
              </button>
            ))}
            <button
              type="button"
              aria-pressed={countPreset === 'full' && !countCustom}
              onClick={() => { setCountPreset('full'); setCountCustom(''); }}
            >
              全段
            </button>
          </div>
          <input
            type="number"
            min={1}
            value={countCustom}
            onChange={(e) => setCountCustom(e.target.value)}
            placeholder="自定义数量"
            className="ios-input-sm w-32"
          />
          <button
            type="button"
            className="ios-btn-primary flex-1 min-w-[140px]"
            onClick={() => runScan()}
            disabled={scanRunning || !agentOnline}
          >
            {scanRunning ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                扫描中…
              </>
            ) : (
              <>
                <Search className="w-4 h-4" />
                扫一段（{countCustom ? countCustom : countLabel} 个）
              </>
            )}
          </button>
        </div>

        {/* IP 段库 */}
        {(source === 'cf' || source === 'cm') && (
          <div className="mt-4">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 tracking-wide">
                IP 段库（{SOURCE_LABELS[source]}）
              </h3>
              <div className="flex items-center gap-1">
                <button
                  type="button" className="ios-btn-text"
                  disabled={segmentsLoading || curSegments.length === 0}
                  onClick={() => {
                    const setSegs = source === 'cf' ? setCfSegments : setCmSegments;
                    setSegs(curSegments.map((x) => ({ ...x, selected: !allSegsSelected })));
                  }}
                >
                  {allSegsSelected ? '取消全选' : '全选'}
                </button>
                <button type="button" className="ios-btn-text" onClick={handleSync} disabled={syncing}>
                  <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
                  {syncing ? '同步中…' : '同步最新 IP 段'}
                </button>
              </div>
            </div>
            {segmentsLoading ? (
              <p className="text-xs text-gray-400">正在加载 IP 段…</p>
            ) : (source === 'cf' ? cfSegments : cmSegments).length === 0 ? (
              <p className="text-xs text-gray-400">暂无 IP 段，请点「同步最新 IP 段」。</p>
            ) : (
              <div className="flex flex-wrap gap-2 max-h-40 overflow-y-auto">
                {(source === 'cf' ? cfSegments : cmSegments).map((s) => (
                  <button
                    key={s.cidr} type="button"
                    onClick={() => {
                      const setSegs = source === 'cf' ? setCfSegments : setCmSegments;
                      const segs = source === 'cf' ? cfSegments : cmSegments;
                      setSegs(segs.map((x) => (x.cidr === s.cidr ? { ...x, selected: !x.selected } : x)));
                    }}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      s.selected
                        ? 'bg-ios-blue text-white'
                        : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
                    }`}
                    title={`${s.cidr}（${formatIpCount(cidrSize(s.cidr))} 个 IP）`}
                  >
                    {s.cidr}
                  </button>
                ))}
              </div>
            )}
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
              {segmentsLoading
                ? ''
                : `已选 ${source === 'cf' ? selectedCfCidrs.length : selectedCmCidrs.length} 段，共 ${formatIpCount(selectedSegTotal)} 个 IP`}
              {source === 'cf' && cfFallback && '（KV 为空，使用内置 CF 官方段兜底）'}
            </p>
          </div>
        )}

        {/* 域名源（输入框放主卡片，黑名单上方） */}
        {source === 'domain' && (
          <div className="mt-4">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 tracking-wide">
                域名列表（每行一个）
              </h3>
              <button type="button" className="ios-btn-text" onClick={handleLoadDomains} disabled={domainLoading}>
                <Globe className="w-3.5 h-3.5" />
                {domainLoading ? '导入中…' : '导入 cmliu 域名列表'}
              </button>
            </div>
            <textarea
              value={domainText}
              onChange={(e) => setDomainText(e.target.value)}
              rows={4}
              placeholder="如 jpagxr.sidns.xyz"
              className="ios-input resize-y font-mono text-xs"
            />
            <p className="text-xs text-gray-400 mt-1">每域名解析 3 次取可用 IP，端口随机。</p>
          </div>
        )}

        {/* 第三方源（输入框放主卡片，黑名单上方） */}
        {source === 'third' && (
          <div className="mt-4">
            <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 tracking-wide mb-2">
              自定义 IP 源（URL 和 IP 混贴，自动分辨）
            </h3>
            <textarea
              value={thirdText}
              onChange={(e) => setThirdText(e.target.value)}
              rows={4}
              placeholder={'https://example.com/ips.txt\n1.2.3.4\n1.2.3.5:2053'}
              className="ios-input resize-y font-mono text-xs"
            />
            <div className="flex flex-wrap gap-2 mt-2">
              <button type="button" className="ios-btn-gray" onClick={handleSaveThird} disabled={thirdSaving}>
                <Save className="w-3.5 h-3.5" /> {thirdSaving ? '保存中…' : '保存'}
              </button>
              <button type="button" className="ios-btn-gray" onClick={() => fileRef.current?.click()}>
                <Upload className="w-3.5 h-3.5" /> 上传 txt / csv
              </button>
              <button type="button" className="ios-btn-gray" onClick={handleLoadThirdStats} disabled={thirdLoading}>
                <RefreshCw className={`w-3.5 h-3.5 ${thirdLoading ? 'animate-spin' : ''}`} />
                拉取各源统计
              </button>
              <input
                ref={fileRef} type="file" accept=".txt,.csv" className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  f.text().then((t) => setThirdText((prev) => [prev, t].filter(Boolean).join('\n')));
                  e.target.value = '';
                }}
              />
            </div>
            <p className="text-xs text-gray-400 mt-2">http 开头的走后端拉取（保存到 KV），其余当直接条目（保存到浏览器本地）。</p>
            {Object.keys(thirdStats).length > 0 && (
              <div className="mt-2 space-y-1">
                {Object.entries(thirdStats).map(([u, s]) => (
                  <div key={u} className="text-xs text-gray-500 dark:text-gray-400 truncate">
                    {u} — {s.error ? <span className="text-ios-red">{s.error}</span> : `${s.count} 条`}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 扫描进度 */}
        {(scanRunning || scanStats) && (
          <div className="mt-4 rounded-ios-sm bg-ios-gray dark:bg-[#2C2C2E] px-4 py-3 space-y-2">
            {rateLimitInfo && (
              <div className="rounded-ios-sm border border-red-500/30 bg-red-500/10 px-4 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-red-600 dark:text-red-400 flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4 shrink-0" /> 检测到 CF 限流，已自动中止扫描
                    </p>
                    <p className="text-xs text-gray-600 dark:text-gray-300 mt-1">{rateLimitInfo}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">把线程数调低（比如 32 改 16）或等一会儿再扫；已扫到的合格 IP 已进池，不会丢。</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRateLimitInfo(null)}
                    className="shrink-0 rounded-full p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                    title="关闭提示"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
            {scanStats && (
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="ios-pill bg-white dark:bg-[#3A3A3C] text-gray-700 dark:text-gray-200">这段共 {formatIpCount(scanStats.total)} 个</span>
                <span className="ios-pill bg-white dark:bg-[#3A3A3C] text-gray-700 dark:text-gray-200">黑名单已过滤 {scanStats.filtered} 个</span>
                <span className="ios-pill bg-ios-blue/10 text-ios-blue">本次将扫 {scanStats.willScan} 个</span>
              </div>
            )}
            {scanRunning && (
              <>
                <div className="text-sm text-gray-600 dark:text-gray-300">
                  第 {scanBatch}/{scanTotalBatches} 批 · 已扫 {scanScanned} 个 · 合格 {scanQualified} 个
                  {scanSegTag && <span className="text-gray-400"> · {scanSegTag}</span>}
                  {scanPaused && <span className="text-ios-orange"> · 已暂停</span>}
                </div>
                <div className="flex items-center gap-2">
                  <div className="h-2 flex-1 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-ios-blue transition-all duration-500"
                      style={{ width: `${scanProgressPct}%` }}
                    />
                  </div>
                  <span className="text-xs text-gray-500 dark:text-gray-400 shrink-0 whitespace-nowrap">
                    已扫 {scanScanned}{scanStats ? `/${scanStats.willScan}` : ''} 个
                  </span>
                  <span className="text-xs text-gray-500 dark:text-gray-400 shrink-0 w-9 text-right">{scanProgressPct}%</span>
                </div>
              </>
            )}
            {!scanRunning && scanStats && scanQualified > 0 && (
              <div className="text-sm text-gray-600 dark:text-gray-300">
                扫描完成：{scanQualified} 个合格 IP 已进入优选池
              </div>
            )}
          </div>
        )}

        {/* 暂停 / 停止（扫描时跟在进度框后面） */}
        {scanRunning && (
          <div className="mt-3 flex gap-2">
            <button type="button" className="ios-btn-gray" onClick={handlePauseToggle}>
              {scanPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
              {scanPaused ? '继续' : '暂停'}
            </button>
            <button type="button" className="ios-btn-danger" onClick={handleStop}>
              <Square className="w-4 h-4" /> 停止
            </button>
          </div>
        )}

        {/* 扫描日志（平时隐藏，扫描时才在黑名单上方出现） */}
        {scanRunning && (
          <ScanLogPanel agentBaseUrl={agentBaseUrl} active={scanRunning} embedded />
        )}

        {/* 黑名单 */}
        <div className="mt-4">
          <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 tracking-wide flex items-center gap-1.5 mb-2">
            <ShieldCheck className="w-3.5 h-3.5" /> 自动黑名单（{blCount} 个 IP）
          </h3>
          <p className="text-xs text-gray-400 mb-2">扫过的 IP 自动记入（按 IP，不按端口）。默认全选、全过滤；取消勾选的组不进过滤，下次扫可以重新扫，重扫后按 IP 去重更新。点下面按机房管理：</p>
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => setBlOpen((v) => !v)}
              className="flex shrink-0 items-center justify-between gap-2 rounded-ios-sm border border-gray-200 dark:border-[#3A3A3C] bg-white dark:bg-[#2C2C2E] px-3 py-2 text-sm"
            >
              <span className="text-gray-700 dark:text-gray-200 whitespace-nowrap">按机房管理（{blGroups.length} 个库）{blChecked.size > 0 ? ` · 已选 ${blChecked.size} 个` : ''}</span>
              {blOpen ? <ChevronUp className="w-4 h-4 text-gray-400 shrink-0" /> : <ChevronDown className="w-4 h-4 text-gray-400 shrink-0" />}
            </button>
            <span className="flex items-center gap-2 shrink-0">
              <span className="text-sm shrink-0">探针域名</span>
              <input
                type="text" value={settings.probeHost}
                onChange={(e) => onSettingsChange({ ...settings, probeHost: e.target.value })}
                placeholder="如 jpagxr.sidns.xyz"
                className="ios-input-sm w-40 shrink-0"
                title="握手用的 SNI 域名：扫描、定位、延迟、测速都用它握手。换节点、换域名时改这里"
              />
            </span>
            <span className="flex items-center gap-1.5 shrink-0">
              <span className="text-sm shrink-0" title="探针门槛（进池仍按各地区延迟）">扫描延迟上限</span>
              <span className="text-xs text-gray-400 shrink-0">≤</span>
              <input
                type="number" min={100} max={3000} value={settings.scanLatencyCapMs}
                onChange={(e) => onSettingsChange({
                  ...settings,
                  scanLatencyCapMs: Math.min(3000, Math.max(100, parseInt(e.target.value, 10) || 500)),
                })}
                className="ios-input-sm w-20 text-center shrink-0"
                title="探针门槛（进池仍按各地区延迟）"
              />
              <span className="text-xs text-gray-400 shrink-0">ms</span>
            </span>
          </div>
          {blOpen && (
            <div className="mt-2 rounded-ios-sm border border-gray-200 dark:border-[#3A3A3C] bg-white dark:bg-[#2C2C2E] px-3 py-2">
              {blGroups.length === 0 && <span className="text-xs text-gray-400">暂无黑名单记录</span>}
              {blGroups.length > 0 && (
                <>
                  <label className="flex items-center gap-2 py-1.5 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={blChecked.size === blGroups.length && blGroups.length > 0}
                      onChange={toggleBlCheckAll}
                    />
                    <span className="font-medium">全选</span>
                    <span className="text-xs text-gray-400">全选就是整个黑名单</span>
                  </label>
                  <div className="max-h-56 overflow-y-auto">
                    {blGroups.map((g) => (
                      <label key={g.key} className="flex items-center gap-2 py-1.5 text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          checked={blChecked.has(g.key)}
                          onChange={() => toggleBlCheck(g.key)}
                        />
                        <span>{g.label}（{g.ips.length}）</span>
                      </label>
                    ))}
                  </div>
                  <div className="flex gap-2 pt-2 mt-1 border-t border-gray-100 dark:border-[#3A3A3C]">
                    <button
                      type="button" className="ios-btn-gray disabled:opacity-40"
                      disabled={blChecked.size === 0}
                      onClick={handleExportCheckedBlacklist}
                    >
                      <Download className="w-3.5 h-3.5" /> 导出已选
                    </button>
                    <button
                      type="button" className="ios-btn-gray text-ios-red disabled:opacity-40"
                      disabled={blChecked.size === 0}
                      onClick={handleClearCheckedBlacklist}
                    >
                      <Trash2 className="w-3.5 h-3.5" /> 清除已选
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* 手动黑名单（SHU 2026-12-05：自己加的不要的 IP，扫描时直接过滤） */}
        <div className="mt-4">
          <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 tracking-wide flex items-center gap-1.5 mb-2">
            <Ban className="w-3.5 h-3.5" /> 手动黑名单（{customCount} 个 IP）
          </h3>
          <p className="text-xs text-gray-400 mb-2">自己加的不要的 IP，扫描时直接过滤，不用勾选。池子里勾选后点「加入手动黑名单」也能导进来，导完从池子删掉。</p>
          {/* 左右分栏：左侧按机房管理，右侧手动添加（SHU 2026-12-05） */}
          <div className="flex items-start gap-4 flex-wrap">
            <div className="flex-1 min-w-[280px] order-2">
              <div className="flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  <textarea
                    rows={2} value={customText}
                    onChange={(e) => setCustomText(e.target.value)}
                    placeholder="粘贴 IP，一行一个，也支持 IP:端口，# 后面是注释"
                    className="ios-input resize-y"
                  />
                </div>
                <button type="button" className="ios-btn-gray shrink-0" onClick={handleAddCustomManual}>
                  添加
                </button>
              </div>
            </div>
            {customCount > 0 ? (
              <div className="flex-1 min-w-[280px] order-1">
              <button
                type="button"
                onClick={() => setCustomBlOpen((v) => !v)}
                className="flex shrink-0 items-center justify-between gap-2 rounded-ios-sm border border-gray-200 dark:border-[#3A3A3C] bg-white dark:bg-[#2C2C2E] px-3 py-2 text-sm"
              >
                <span className="text-gray-700 dark:text-gray-200 whitespace-nowrap">按机房管理（{customGroups.length} 个库）</span>
                {customBlOpen ? <ChevronUp className="w-4 h-4 text-gray-400 shrink-0" /> : <ChevronDown className="w-4 h-4 text-gray-400 shrink-0" />}
              </button>
              {customBlOpen && (
                <div className="mt-2 rounded-ios-sm border border-gray-200 dark:border-[#3A3A3C] bg-white dark:bg-[#2C2C2E] px-3 py-2">
                  <div className="max-h-56 overflow-y-auto">
                    {customGroups.map((g) => {
                      const open = expandedCustomGroup === g.key;
                      return (
                        <div key={g.key}>
                          <div className="flex items-center gap-2 py-1.5 text-sm">
                            <button
                              type="button"
                              className="flex-1 text-left flex items-center gap-2 min-w-0"
                              onClick={() => setExpandedCustomGroup(open ? null : g.key)}
                            >
                              <span className="font-medium shrink-0">{g.label}（{g.items.length}）</span>
                              {open ? <ChevronUp className="w-4 h-4 text-gray-400 shrink-0" /> : <ChevronDown className="w-4 h-4 text-gray-400 shrink-0" />}
                            </button>
                            <button type="button" className="ios-btn-text text-ios-red shrink-0" onClick={() => handleClearCustomGroup(g.key)}>
                              清空本组
                            </button>
                          </div>
                          {open && g.items.map(([ip, entry]) => (
                            <div key={ip} className="flex items-center gap-2 py-1.5 pl-4 text-sm">
                              <span className="font-mono text-ios-blue text-[13px]">{ip}</span>
                              <span className="text-xs text-gray-400">{entry.source === 'pool' ? '池子导入' : '手动添加'}</span>
                              <button type="button" className="ios-btn-text ml-auto !px-1.5" onClick={() => handleRemoveCustomIp(ip)} title="从手动黑名单删除">
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                  <div className="flex gap-2 pt-2 mt-1 border-t border-gray-100 dark:border-[#3A3A3C]">
                    <button type="button" className="ios-btn-gray" onClick={handleExportCustomBlacklist}>
                      <Download className="w-3.5 h-3.5" /> 导出
                    </button>
                    <button type="button" className="ios-btn-gray text-ios-red" onClick={handleClearCustomBlacklist}>
                      <Trash2 className="w-3.5 h-3.5" /> 清空
                    </button>
                  </div>
                </div>
              )}
              </div>
            ) : (
              <div className="flex-1 min-w-[280px] order-1">
                <p className="text-xs text-gray-400 py-2">暂无手动黑名单记录</p>
              </div>
            )}
          </div>
        </div>

        {/* 0 结果：扩大再扫 */}
        {zeroResult && !scanRunning && (
          <div className="mt-4 rounded-ios-sm border border-ios-orange/30 bg-ios-orange/5 px-4 py-3">
            <p className="text-sm font-medium text-gray-800 dark:text-gray-100">这次没扫到合格 IP，要不要扩大再扫？</p>
            <p className="text-xs text-gray-500 mt-1">将重新抽取同一段的新 IP（已扫过的在黑名单里，不会重复）。</p>
            <div className="flex flex-wrap gap-2 mt-3">
              {[1000, 2000].map((n) => (
                <button key={n} type="button" className="ios-btn-gray" onClick={() => runScan(n)}>
                  扩大到 {n} 个
                </button>
              ))}
              <button type="button" className="ios-btn-gray" onClick={() => runScan('full')}>
                扫全段
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 扫描设置（SHU 2026-12-05：更多不要了，设置常显不隐藏） */}
      <div className="ios-card overflow-hidden">
          <div className="px-4 pt-4 pb-2">
            <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 tracking-wide">扫描设置</h3>
          </div>

          {/* 端口 + 批间隔 + 线程数（一排三个，SHU 2026-12-05） */}
          <div className="ios-row flex-wrap">
            <div className="flex items-center gap-2 flex-1 min-w-[380px]">
              <span className="text-sm shrink-0">端口</span>
              <div className="ios-segmented">
                <button type="button" aria-pressed={portMode === 'random'} onClick={() => setPortMode('random')}>随机</button>
                {CF_PORTS.map((p) => (
                  <button key={p} type="button" aria-pressed={portMode === p} onClick={() => setPortMode(p)}>{p}</button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2 flex-1 min-w-[220px]">
              <span className="text-sm shrink-0">批间隔</span>
              <div className="ios-segmented">
                {[20, 30, 50].map((s) => (
                  <button
                    key={s} type="button"
                    aria-pressed={settings.batchIntervalSec === s}
                    onClick={() => onSettingsChange({ ...settings, batchIntervalSec: s })}
                  >
                    {s} 秒
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-sm shrink-0">线程数</span>
              <input
                type="number" min={1} max={100} value={threads}
                onChange={(e) => setThreads(Math.max(1, Math.min(100, parseInt(e.target.value, 10) || 32)))}
                className="ios-input-sm w-20 text-center"
              />
            </div>
          </div>
          {/* 机房与延迟上限（按地区，合在一起） */}
          <div className="px-4 pt-3 pb-1 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 tracking-wide">机房与延迟上限（按地区）</h3>
          </div>
          <p className="px-4 pb-2 text-xs text-gray-400">扫时按 IP 实测机房取对应地区的延迟上限；点地区名展开选机房。</p>
          {REGION_ROWS.map((r) => {
            const regionColos = COLO_ORDER[r.label] || [];
            const selectedInRegion = regionColos.filter((c) => colos.includes(c)).length;
            const open = expandedRegion === r.id;
            return (
              <div key={r.id}>
                <div className="ios-row">
                  <button
                    type="button"
                    className="flex-1 text-left flex items-center gap-2 min-w-0"
                    onClick={() => setExpandedRegion(open ? null : r.id)}
                  >
                    <span className="text-sm font-medium shrink-0">{r.label}</span>
                    <span className="text-xs text-gray-400 truncate">{regionColos.length} 个机房 · 已选 {selectedInRegion} 个</span>
                    {open ? <ChevronUp className="w-4 h-4 text-gray-400 shrink-0" /> : <ChevronDown className="w-4 h-4 text-gray-400 shrink-0" />}
                  </button>
                  <span className="text-xs text-gray-400 shrink-0">延迟 ≤</span>
                  <input
                    type="number" min={1} value={settings.thresholds[r.id]}
                    onChange={(e) => onSettingsChange({
                      ...settings,
                      thresholds: { ...settings.thresholds, [r.id]: Math.max(1, parseInt(e.target.value, 10) || REGION_META[r.id].defaultLatency) },
                    })}
                    className="ios-input-sm w-20 text-center shrink-0"
                  />
                  <span className="text-xs text-gray-400 shrink-0">ms</span>
                </div>
                {open && (
                  <div className="px-4 pb-3 pt-1">
                    <div className="flex flex-wrap gap-2">
                      {regionColos.map((c) => (
                        <button
                          key={c} type="button"
                          onClick={() => toggleColo(c)}
                          className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                            colos.includes(c)
                              ? 'bg-ios-blue text-white'
                              : 'bg-ios-gray-2 text-gray-600 dark:bg-[#2C2C2E] dark:text-gray-300'
                          }`}
                        >
                          {(() => {
                            const name = getColoText(c);
                            return name === c ? c : `${c} ${name}`;
                          })()}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button" className="ios-btn-text mt-2"
                      onClick={() => toggleRegionAll(regionColos)}
                    >
                      {regionColos.every((c) => colos.includes(c)) ? '取消全选该地区' : '全选该地区'}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
    </section>
  );
}
