// Nexus-CFScan v2 优选池数据层
// 池子存在 KV（复用老 results.ts 的 scene:<name> 存储）：主库固定名「优选池」，
// 自定库用用户起的名字。KV 里的数据全部保留，老场景在 v2 里就是自定库。

import { countryOfColo, regionOfColo, type RegionId } from './colo';
import { ratingOf } from './rating';
import type { ScanResult } from './scanner';
import { getSceneResults, getScenes, saveResults, deleteScene } from '../api';

export const MAIN_POOL_NAME = '优选池';

/** 池子里的一条 IP 记录 */
export interface PoolItem extends ScanResult {
  /** 评级（运行时算出，存库时也写一份） */
  rating: number;
  /** 国家（由机房得出） */
  country: string;
  /** 地区（由机房得出） */
  region: RegionId;
}

export function toPoolItem(r: ScanResult): PoolItem {
  const rating = ratingOf(r);
  return {
    ...r,
    rating,
    country: r.country || countryOfColo(r.colo),
    region: regionOfColo(r.colo),
  };
}

/** IP:端口 唯一键 */
export function poolKey(ip: string, port?: number): string {
  return port ? `${ip}:${port}` : ip;
}

/** 合并：新结果并入旧池（同 IP:端口只留一条，测过的数据优先保留）。
 * 顺序：真正新的 IP 插到最前面（按进来顺序）；已有的 IP 保持原来的相对位置不动，
 * 重扫不会把它顶到前面（addedAt 也保留原来的）。不再按评级排序——默认视图
 * 就是最新在前；列头排序里没有评级。 */
export function mergePool(oldItems: PoolItem[], incoming: ScanResult[]): PoolItem[] {
  const map = new Map<string, PoolItem>();
  for (const it of oldItems) map.set(poolKey(it.ip, it.port), it);
  const freshKeys: string[] = [];
  for (const r of incoming) {
    const key = poolKey(r.ip, r.port);
    const prev = map.get(key);
    if (prev) {
      // 已有记录：新测到的值覆盖，未测到的保留旧值（位置不动，addedAt 保留原来的）
      const merged: ScanResult = {
        ...prev,
        ...r,
        latencyMs: r.latencyMs ?? prev.latencyMs,
        latencies: r.latencies ?? prev.latencies,
        jitterMs: r.jitterMs ?? prev.jitterMs,
        lossPct: r.lossPct ?? prev.lossPct,
        speedMbps: r.speedMbps ?? prev.speedMbps,
        colo: r.colo || prev.colo,
        country: r.country || prev.country,
        probeOk: r.probeOk ?? prev.probeOk,
        addedAt: prev.addedAt || r.addedAt,
        segTag: r.segTag || prev.segTag,
      };
      map.set(key, toPoolItem(merged));
    } else {
      map.set(key, toPoolItem(r));
      freshKeys.push(key);
    }
  }
  // 真正新的在最前面（按进来顺序），已有的保持原来的相对顺序
  const freshKeySet = new Set(freshKeys);
  const fresh = freshKeys
    .map((k) => map.get(k))
    .filter((it): it is PoolItem => it !== undefined);
  const old = Array.from(map.values()).filter((it) => !freshKeySet.has(poolKey(it.ip, it.port)));
  const all = [...fresh, ...old];
  // 池子无上限：新老全部保留，不截断（2026-12-03 SHU 定）。
  return all;
}

/** 从 KV 读一个库 */
export async function loadLibrary(name: string): Promise<PoolItem[]> {
  const results = await getSceneResults(name);
  return results.map(toPoolItem);
}

/** 保存一个库到 KV（整体覆盖） */
export async function saveLibrary(name: string, items: PoolItem[]): Promise<void> {
  await saveResults(name, items, 'overwrite');
}

/** 读库列表（主库 + 自定库）；主库固定在第一位 */
export async function loadLibraryNames(): Promise<string[]> {
  const scenes = await getScenes();
  const names = scenes.map((s) => s.name).filter((n) => n !== MAIN_POOL_NAME);
  return [MAIN_POOL_NAME, ...names];
}

/** 删除一个自定库（主库不允许删） */
export async function deleteLibrary(name: string): Promise<void> {
  if (name === MAIN_POOL_NAME) throw new Error('优选池是主库，不能删除');
  await deleteScene(name);
}

/** 按国家分组统计（池顶部的国家 pill 用） */
export function groupPoolByCountry(items: PoolItem[]): { country: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const it of items) counts.set(it.country, (counts.get(it.country) ?? 0) + 1);
  const out = Array.from(counts.entries()).map(([country, count]) => ({ country, count }));
  out.sort((a, b) => {
    if (a.country === '未知') return 1;
    if (b.country === '未知') return -1;
    return b.count - a.count;
  });
  return out;
}

/** 池子筛选：国家（多选） + 延迟上限 + 评级下限 + 速度下限 + 丢包率上限 */
export interface PoolFilter {
  countries?: string[]; // 不传 = 全部；传空数组 = 一个都不显示（全不勾）
  maxLatency?: number; // 空 = 不限
  minRating?: number; // 空 = 不限；与 maxRating 一起表示等级区间 [min, max)
  maxRating?: number; // 空 = 无上限（S 级用）
  minSpeedMbps?: number; // 空 = 不限；有下限时只留测过速且达标的
  maxLossPct?: number; // 空 = 不限；有上限时只留丢包率 ≤ 该值的（未测丢包率的也算不达标）
}

export function filterPool(items: PoolItem[], f: PoolFilter): PoolItem[] {
  return items.filter((it) => {
    if (f.countries && !f.countries.includes(it.country)) return false;
    if (f.maxLatency !== undefined && (it.latencyMs === undefined || it.latencyMs > f.maxLatency)) return false;
    if (f.minRating !== undefined && it.rating < f.minRating) return false;
    if (f.maxRating !== undefined && it.rating >= f.maxRating) return false;
    if (f.minSpeedMbps !== undefined && (it.speedMbps === undefined || it.speedMbps < f.minSpeedMbps)) return false;
    // 丢包率按显示值（1 位小数）比：存的是 33.333… 这样的浮点，显示 33.3%，输 33.3 就该含进来
    if (f.maxLossPct !== undefined && (it.lossPct === undefined || Math.round(it.lossPct * 10) / 10 > f.maxLossPct)) return false;
    return true;
  });
}
