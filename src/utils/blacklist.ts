// Nexus-CFScan v2 黑名单（已扫 IP）
// 按 IP 记（不按端口），存在浏览器 localStorage，不走服务器。
// 扫过的 IP 自动记入（达标与否都记）；选段扫描前先过滤。

export const BLACKLIST_KEY = 'CFSCAN_V2_BLACKLIST';
export const BLACKLIST_META_KEY = 'CFSCAN_V2_BLACKLIST_META';

export interface BlacklistEntry {
  /** 机房代码（探针拿到才有） */
  colo?: string;
  /** 国家中文名（探针拿到才有） */
  country?: string;
  /** 首次扫到的时间（ISO） */
  firstSeen: string;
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
  ips: { ip: string; colo?: string; country?: string }[],
): { map: BlacklistMap; added: number } {
  const next = { ...map };
  const now = new Date().toISOString();
  let added = 0;
  for (const item of ips) {
    const existing = next[item.ip];
    if (!existing) {
      next[item.ip] = { colo: item.colo, country: item.country, firstSeen: now };
      added++;
    } else if (item.colo && !existing.colo) {
      // 补机房信息
      next[item.ip] = { ...existing, colo: item.colo, country: item.country };
    }
  }
  return { map: next, added };
}

/** 清空黑名单 */
export function clearBlacklist(): void {
  localStorage.removeItem(BLACKLIST_KEY);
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

/** 导出 .txt：按国家分组（`# 日本` 下面是日本的 IP）；只导一个国家时只含该组 */
export function exportBlacklistText(map: BlacklistMap, onlyCountry?: string): string {
  const groups = groupBlacklistByCountry(map).filter((g) => !onlyCountry || g.country === onlyCountry);
  const lines: string[] = [];
  lines.push('# Nexus-CFScan 已扫黑名单');
  lines.push(`# 导出时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push(`# 共 ${groups.reduce((s, g) => s + g.ips.length, 0)} 个 IP`);
  lines.push('');
  for (const g of groups) {
    lines.push(`# ${g.country}（${g.ips.length} 个）`);
    for (const ip of g.ips) lines.push(ip);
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
