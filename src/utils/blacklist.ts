// Nexus-CFScan v2 黑名单（已扫 IP）
// 按 IP 记（不按端口），存在浏览器 localStorage，不走服务器。
// 扫过的 IP 自动记入（达标与否都记）；选段扫描前先过滤。

import { getColoText } from './colo';

export const BLACKLIST_KEY = 'CFSCAN_V2_BLACKLIST';
export const BLACKLIST_META_KEY = 'CFSCAN_V2_BLACKLIST_META';

/** 黑名单条目失败状态（v0.3.1+ 写入）：只在没机房时有意义 */
export type BlacklistStatus = 'no-colo' | 'probe-failed' | 'not-passed';

/** 失败状态的显示标签 */
export const BLACKLIST_STATUS_LABELS: Record<BlacklistStatus, string> = {
  'no-colo': '未知·未定位',
  'probe-failed': '未知·探针失败',
  'not-passed': '未知·未通过',
};

export interface BlacklistEntry {
  /** 机房代码（探针拿到才有） */
  colo?: string;
  /** 国家中文名（探针拿到才有） */
  country?: string;
  /** 失败状态（v0.3.1+ 才有）：no-colo = 探针成功但 trace 没拿到机房；
   * probe-failed = TLS 握手失败；not-passed = 没走到探针（拨号失败或延迟/丢包超阈值）。
   * 只在没机房时有意义；后来补上机房时清掉。旧条目没有这个字段。 */
  status?: BlacklistStatus;
  /** 首次扫到的时间（ISO） */
  firstSeen: string;
}

/**
 * 分组键：有 colo 按机房；没 colo 但有失败状态按状态值本身；
 * 否则按 country 或「未知」（旧数据没有 status，走这里，保持原样）。
 */
export function blacklistGroupKey(entry: BlacklistEntry): string {
  if (entry.colo) return entry.colo;
  if (entry.status) return entry.status;
  return entry.country || '未知';
}

export type BlacklistMap = Record<string, BlacklistEntry>;

/** 读黑名单：返回 IP → 条目 */
export function loadBlacklist(): BlacklistMap {
  // 兼容老格式：纯 IP 数组
  const raw = localStorage.getItem(BLACKLIST_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const map: BlacklistMap = {};
      const now = new Date().toISOString();
      for (const ip of parsed) map[ip] = { firstSeen: now };
      return map;
    }
    return parsed as BlacklistMap;
  } catch {
    return {};
  }
}

export function saveBlacklist(map: BlacklistMap): void {
  try {
    localStorage.setItem(BLACKLIST_KEY, JSON.stringify(map));
  } catch {
    // 存储空间不足时忽略（极少见）
  }
}

/** 记入一批 IP（已扫过的），返回新增数量 */
export function addToBlacklist(
  map: BlacklistMap,
  ips: { ip: string; colo?: string; country?: string; status?: BlacklistStatus }[],
): { map: BlacklistMap; added: number } {
  const next = { ...map };
  const now = new Date().toISOString();
  let added = 0;
  for (const item of ips) {
    const existing = next[item.ip];
    if (!existing) {
      next[item.ip] = { colo: item.colo, country: item.country, status: item.status, firstSeen: now };
      added++;
    } else if (item.colo && !existing.colo) {
      // 补机房信息；后来拿到机房时把 status 清掉（status 只在没机房时有意义）
      next[item.ip] = { ...existing, colo: item.colo, country: item.country, status: undefined };
    } else if (item.status && !existing.status && !existing.colo) {
      // 补失败状态（旧条目缺 status 时）
      next[item.ip] = { ...existing, status: item.status };
    }
  }
  return { map: next, added };
}

/** 清空黑名单 */
export function clearBlacklist(): void {
  localStorage.removeItem(BLACKLIST_KEY);
}

/** 删除黑名单里的某一个分组（按 groupBlacklistByColo 的 key，如机房代码或「未知」），返回新 map。 */
export function removeBlacklistGroup(map: BlacklistMap, key: string): BlacklistMap {
  const next: BlacklistMap = {};
  for (const [ip, entry] of Object.entries(map)) {
    if (blacklistGroupKey(entry) !== key) next[ip] = entry;
  }
  return next;
}

/** 一次删除多个分组（下拉框里勾选的几组一起清），返回新 map。 */
export function removeBlacklistGroups(map: BlacklistMap, keys: string[]): BlacklistMap {
  const keySet = new Set(keys);
  const next: BlacklistMap = {};
  for (const [ip, entry] of Object.entries(map)) {
    if (!keySet.has(blacklistGroupKey(entry))) next[ip] = entry;
  }
  return next;
}

/** 黑名单里的 IP 总数 */
export function blacklistCount(map: BlacklistMap): number {
  return Object.keys(map).length;
}

/**
 * 按国家分组：
 * - 「未知」= 合格了、但探针没拿到机房（trace 失败）；
 * - 「未达标」= 延迟/握手没达标，根本没走到探机房那步（不是机房识别失败）。
 * 两者不要混在一起，否则没达标的大量 IP 会把「未知」撑得很大、误导判断。
 * 导出函数走这个分组，不用动。
 */
export function groupBlacklistByCountry(map: BlacklistMap): { country: string; ips: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const [ip, entry] of Object.entries(map)) {
    const country = entry.country || '未知';
    const list = groups.get(country) ?? [];
    list.push(ip);
    groups.set(country, list);
  }
  const out = Array.from(groups.entries()).map(([country, ips]) => ({ country, ips: ips.sort() }));
  // 「未知」「未达标」都排最后（「未达标」在「未知」之后），其余按数量降序
  const tailRank = (c: string) => (c === '未达标' ? 2 : c === '未知' ? 1 : 0);
  out.sort((a, b) => {
    const ra = tailRank(a.country);
    const rb = tailRank(b.country);
    if (ra !== rb) return ra - rb;
    return b.ips.length - a.ips.length;
  });
  return out;
}

/**
 * 按机房分组（显示和导出都走这个）：
 * - 有 colo 的按机房代码分（如 SIN、LAX），同国家的几个机房不再并在一起；
 * - 没 colo 的按失败状态分（v0.3.1+）：no-colo「未知·未定位」（探针成功但 trace
 *   没拿到机房）、probe-failed「未知·探针失败」（TLS 握手失败）、not-passed
 *   「未知·未通过」（没走到探针：拨号失败或延迟/丢包超阈值）；
 * - 没 colo 也没状态的旧条目仍归「未知」（2026-12-02 起前端不再写「未达标」）。
 * key 是分组键（机房代码、状态值，或「未知」）；label 是显示文字
 * （机房组如「SIN 新加坡」，状态组如「未知·未定位」，「未知」组 label 就是它本身）。
 * 旧数据里残留的「未达标」仍当普通分组显示、排最后，不用特殊处理。
 */
export function groupBlacklistByColo(map: BlacklistMap): { key: string; label: string; ips: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const [ip, entry] of Object.entries(map)) {
    const key = blacklistGroupKey(entry);
    const list = groups.get(key) ?? [];
    list.push(ip);
    groups.set(key, list);
  }
  const out = Array.from(groups.entries()).map(([key, ips]) => {
    let label = key;
    if (key in BLACKLIST_STATUS_LABELS) {
      label = BLACKLIST_STATUS_LABELS[key as BlacklistStatus];
    } else if (key !== '未知' && key !== '未达标') {
      const name = getColoText(key);
      label = name && name !== key ? `${key} ${name}` : key;
    }
    return { key, label, ips: ips.sort() };
  });
  // 三个状态组跟「未知」同级排最后（「未达标」仍在它们之后），其余按数量降序
  const tailRank = (k: string) => {
    if (k === '未达标') return 2;
    if (k === '未知' || k in BLACKLIST_STATUS_LABELS) return 1;
    return 0;
  };
  out.sort((a, b) => {
    const ra = tailRank(a.key);
    const rb = tailRank(b.key);
    if (ra !== rb) return ra - rb;
    return b.ips.length - a.ips.length;
  });
  return out;
}

/** 导出 .txt：按机房分组（`# SIN 新加坡` 下面是该机房的 IP）；只导一组时只含该组 */
export function exportBlacklistText(map: BlacklistMap, onlyKey?: string): string {
  const groups = groupBlacklistByColo(map).filter((g) => !onlyKey || g.key === onlyKey);
  const lines: string[] = [];
  lines.push('# Nexus-CFScan 已扫黑名单');
  lines.push(`# 导出时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push(`# 共 ${groups.reduce((s, g) => s + g.ips.length, 0)} 个 IP`);
  lines.push('');
  for (const g of groups) {
    lines.push(`# ${g.label}（${g.ips.length} 个）`);
    for (const ip of g.ips) lines.push(`${ip} # ${g.label}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** 下载文本文件 */
export function downloadText(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
