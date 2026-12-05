// Nexus-CFScan v2 全局设置（浏览器 localStorage）
// 探针域名沿用老前端的 key `CF_PROBE_HOST`，旧设置自动迁移过来。

import { REGION_META, type RegionId } from './colo';

export const SPEED_URL = 'https://speed.ahstshu.eu.cc/speedtest-100mb.bin';

export interface RegionThresholds {
  asia: number;
  us: number;
  eu: number;
}

export interface V2Settings {
  /** 探针域名（SNI），全局一个 */
  probeHost: string;
  /** 自定义探针（agent）地址：填了就用它做测量探针（扫描、定位、延迟、测速都走它），留空用自动探测的本地 agent */
  customProbeUrl: string;
  /** 各地区延迟上限（ms） */
  thresholds: RegionThresholds;
  /** 批间隔（秒）：20 / 30 / 50 */
  batchIntervalSec: number;
  /** 默认扫描数量 */
  defaultCount: number;
  /** 默认线程数 */
  defaultThreads: number;
  /** 扫描延迟上限（ms）：agent 探针的门槛，拨号超过的不做探针；进池仍按各地区阈值 */
  scanLatencyCapMs: number;
  /** 延迟测试轮数：1–5 轮，默认 3；每轮把勾选的 IP 从头测一遍 */
  latencyRounds: number;
}

export const DEFAULT_SETTINGS: V2Settings = {
  probeHost: '',
  customProbeUrl: '',
  thresholds: {
    asia: REGION_META.asia.defaultLatency,
    us: REGION_META.us.defaultLatency,
    eu: REGION_META.eu.defaultLatency,
  },
  batchIntervalSec: 30,
  defaultCount: 500,
  defaultThreads: 32,
  scanLatencyCapMs: 500,
  latencyRounds: 3,
};

const SETTINGS_KEY = 'CFSCAN_V2_SETTINGS';
const PROBE_HOST_KEY = 'CF_PROBE_HOST'; // 老前端 key，沿用以自动迁移

export function loadSettings(): V2Settings {
  let saved: Partial<V2Settings> = {};
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) saved = JSON.parse(raw) as Partial<V2Settings>;
  } catch {
    saved = {};
  }
  // 探针域名：优先读老 key（旧设置自动迁移）
  const probeHost = localStorage.getItem(PROBE_HOST_KEY) || saved.probeHost || '';
  // 自定义探针地址：只认字符串，去掉首尾空格和末尾斜杠
  const customProbeUrl = typeof saved.customProbeUrl === 'string'
    ? saved.customProbeUrl.trim().replace(/\/+$/, '')
    : '';
  return {
    probeHost,
    customProbeUrl,
    thresholds: { ...DEFAULT_SETTINGS.thresholds, ...(saved.thresholds || {}) },
    // 旧档 60/120 不在新档位里时落回默认 30，避免分段按钮一个都不亮。
    batchIntervalSec: [20, 30, 50].includes(saved.batchIntervalSec ?? 0) ? (saved.batchIntervalSec as number) : DEFAULT_SETTINGS.batchIntervalSec,
    defaultCount: saved.defaultCount ?? DEFAULT_SETTINGS.defaultCount,
    defaultThreads: saved.defaultThreads ?? DEFAULT_SETTINGS.defaultThreads,
    // 扫描延迟上限：只认 100–3000 内的整数档，旧档/非法值落回默认 500。
    scanLatencyCapMs: (typeof saved.scanLatencyCapMs === 'number' && Number.isFinite(saved.scanLatencyCapMs) && saved.scanLatencyCapMs >= 100 && saved.scanLatencyCapMs <= 3000)
      ? Math.round(saved.scanLatencyCapMs)
      : DEFAULT_SETTINGS.scanLatencyCapMs,
    // 延迟测试轮数：只认 1–5 内的整数，旧档/非法值落回默认 3。
    latencyRounds: (typeof saved.latencyRounds === 'number' && Number.isFinite(saved.latencyRounds) && saved.latencyRounds >= 1 && saved.latencyRounds <= 5)
      ? Math.round(saved.latencyRounds)
      : DEFAULT_SETTINGS.latencyRounds,
  };
}

export function saveSettings(s: V2Settings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
    if (s.probeHost) localStorage.setItem(PROBE_HOST_KEY, s.probeHost);
  } catch {
    // 忽略存储失败
  }
}

/** 某地区对应的延迟上限 */
export function thresholdForRegion(t: RegionThresholds, region: RegionId): number {
  if (region === 'asia') return t.asia;
  if (region === 'us') return t.us;
  if (region === 'eu') return t.eu;
  return Math.max(t.asia, t.us, t.eu);
}

/** 一批选中机房里最宽松的延迟上限（拨号阶段用它做短路判断） */
export function loosestThreshold(t: RegionThresholds, regions: RegionId[]): number {
  if (regions.length === 0) return Math.max(t.asia, t.us, t.eu);
  return Math.max(...regions.map((r) => thresholdForRegion(t, r)));
}
