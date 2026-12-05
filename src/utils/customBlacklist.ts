// Nexus-CFScan v2 自定义黑名单（自己加的不要的 IP）
// 按 IP 记（不按端口），存在浏览器 localStorage，不走服务器。
// 跟自动记的「已扫黑名单」分开存：扫描时里面的 IP 直接过滤，不用勾选。

import { getColoText } from './colo';

export const CUSTOM_BLACKLIST_KEY = 'CFSCAN_V2_CUSTOM_BLACKLIST';

export interface CustomBlacklistEntry {
  /** 机房代码（池子导入的有，手动粘贴的没有） */
  colo?: string;
  /** 国家中文名 */
  country?: string;
  /** 来源：pool = 池子导入，manual = 手动粘贴 */
  source: 'pool' | 'manual';
  /** 加入时间（ISO） */
  addedAt: string;
}

export type CustomBlacklistMap = Record<string, CustomBlacklistEntry>;

/** 读自定义黑名单：返回 IP → 条目 */
export function loadCustomBlacklist(): CustomBlacklistMap {
  const raw = localStorage.getItem(CUSTOM_BLACKLIST_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as CustomBlacklistMap;
    return {};
  } catch {
    return {};
  }
}

export function saveCustomBlacklist(map: CustomBlacklistMap): void {
  try {
    localStorage.setItem(CUSTOM_BLACKLIST_KEY, JSON.stringify(map));
  } catch {
    // 存储空间不足时忽略（极少见）
  }
}

/** 记入一批 IP（按 IP 去重，已在里面的不重复），返回新增数量 */
export function addToCustomBlacklist(
  map: CustomBlacklistMap,
  ips: { ip: string; colo?: string; country?: string; source: 'pool' | 'manual' }[],
): { map: CustomBlacklistMap; added: number } {
  const next = { ...map };
  const now = new Date().toISOString();
  let added = 0;
  for (const item of ips) {
    if (!next[item.ip]) {
      next[item.ip] = { colo: item.colo, country: item.country, source: item.source, addedAt: now };
      added++;
    }
  }
  return { map: next, added };
}

/** 删除某一个 IP */
export function removeCustomBlacklistIp(map: CustomBlacklistMap, ip: string): CustomBlacklistMap {
  const next = { ...map };
  delete next[ip];
  return next;
}

/** IPv4 校验 */
export function isValidIPv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && parseInt(p, 10) <= 255);
}

/** 解析手动粘贴的文本：一行一个 IP，也支持 IP:端口，# 后面是注释 */
export function parseCustomBlacklistText(text: string): { ips: string[]; invalid: number } {
  const ips: string[] = [];
  let invalid = 0;
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    if (!line) continue;
    const hash = line.indexOf('#');
    if (hash >= 0) line = line.slice(0, hash).trim();
    if (!line) continue;
    const ip = line.split(':')[0].trim();
    if (isValidIPv4(ip)) ips.push(ip);
    else invalid++;
  }
  return { ips: Array.from(new Set(ips)), invalid };
}

/** 导出 .txt：按机房分组，每行 `IP # 地区`，跟已扫黑名单导出格式一致 */
export function exportCustomBlacklistText(map: CustomBlacklistMap): string {
  const groups = new Map<string, string[]>();
  for (const [ip, entry] of Object.entries(map)) {
    const coloName = entry.colo ? getColoText(entry.colo) : '';
    const label = entry.colo
      ? (coloName && coloName !== entry.colo ? `${entry.colo} ${coloName}` : entry.colo)
      : entry.country || '未定位';
    const list = groups.get(label) ?? [];
    list.push(ip);
    groups.set(label, list);
  }
  const lines: string[] = [];
  lines.push('# Nexus-CFScan 自定义黑名单');
  lines.push(`# 导出时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push(`# 共 ${Object.keys(map).length} 个 IP`);
  lines.push('');
  for (const [label, ips] of groups) {
    lines.push(`# ${label}（${ips.length} 个）`);
    for (const ip of ips.sort()) lines.push(`${ip} # ${label}`);
    lines.push('');
  }
  return lines.join('\n');
}
