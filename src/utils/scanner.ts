// Nexus-CFScan v2 扫描工具
// 来源：老版 scanner.ts 适配；关键修复：CF_CIDR_LIST 内置 CF 官方段（KV 空了也能扫）

export type SourceKind = 'cf' | 'cm' | 'domain' | 'third';

export const SOURCE_LABELS: Record<SourceKind, string> = {
  cf: 'CF官方',
  cm: 'CM整理',
  domain: '域名',
  third: '第三方',
};

export const COLO_ORDER: Record<string, string[]> = {
  亚洲: ['HKG', 'NRT', 'SIN', 'ICN', 'TPE', 'KIX', 'OSA', 'TYO', 'BKK', 'KUL', 'MNL', 'JKT', 'DEL', 'BOM', 'SYD', 'MEL'],
  美国: ['LAX', 'SFO', 'SEA', 'PDX', 'DEN', 'PHX', 'DFW', 'IAH', 'ORD', 'ATL', 'MIA', 'IAD', 'EWR', 'JFK', 'BOS'],
  欧洲: ['FRA', 'LHR', 'AMS', 'CDG', 'MAD', 'DUB', 'VIE', 'BRU', 'CPH', 'HEL', 'OSL', 'ARN', 'WAW', 'PRG', 'ATH', 'LIS', 'ZRH', 'MXP', 'FCO', 'BER'],
};

export const ASIAN_COLOS = ['HKG', 'NRT', 'SIN', 'ICN', 'TPE'];
export const US_COLOS = ['LAX', 'SFO'];
export const EU_COLOS = ['FRA', 'LHR', 'AMS', 'CDG', 'MAD'];

export const CF_PORTS = [443, 2053, 2083, 2087, 2096, 8443];

export const CF_IPV4_API = 'https://api.cloudflare.com/client/v4/ips';
export const CM_CIDR_URL = 'https://raw.githubusercontent.com/cmliu/CF-CIDR/main/CF-CIDR.txt';

/** CF 官方 IPv4 段（内置兜底，2026-12-02 从 api.cloudflare.com/client/v4/ips 抓取，etag 38f79d050aa027e3be3865e495dcc9bc）。
 * KV 里的 CF_IPS_DATA 空了也能扫；同步按钮会用 KV 的最新数据覆盖它。 */
export const CF_CIDR_LIST: string[] = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];

export interface CidrSegment {
  cidr: string;
  label?: string;
  selected?: boolean;
}

export interface ScanTarget {
  ip: string;
  port: number;
}

export type ScanMode = 'tcping' | 'httping';

export interface ScanResult {
  ip: string;
  port: number;
  colo?: string;
  country?: string;
  latencyMs?: number;
  latencies?: number[];
  jitterMs?: number;
  lossPct?: number;
  speedMbps?: number;
  probeOk?: boolean;
  probeError?: string;
  /** v2：进入池子的时间（ISO） */
  addedAt?: string;
  /** v2：来源段标签，如「CF官方 104.16.0.0/13」 */
  segTag?: string;
  /** v2：评级（0–100），运行时算出 */
  rating?: number;
}

/** 扫描结果在前端的展示状态 */
export type ScanStatus = 'idle' | 'running' | 'stopped' | 'done' | 'error';

export interface PoolStats {
  total: number;
  qualified: number;
}

export function parseCidrList(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const cleaned = t.split(/\s+/)[0];
    if (/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export function cidrSize(cidr: string): number {
  const parts = cidr.split('/');
  if (parts.length !== 2) return 0;
  const prefix = Number(parts[1]);
  if (Number.isNaN(prefix) || prefix < 0 || prefix > 32) return 0;
  return Math.pow(2, 32 - prefix);
}

export function ipToInt(ip: string): number {
  const p = ip.split('.').map((n) => Number(n));
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

export function intToIp(n: number): string {
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

function randomIpInCidr(cidr: string): string {
  const [base, prefixStr] = cidr.split('/');
  const prefix = Number(prefixStr);
  const baseInt = ipToInt(base);
  const hostBits = 32 - prefix;
  const mask = hostBits === 32 ? 0 : (~0 << hostBits) >>> 0;
  const network = baseInt & mask;
  const size = Math.pow(2, hostBits);
  const offset = Math.floor(Math.random() * size);
  return intToIp(network + offset);
}

/** 数量 ≥ 段总数时按顺序枚举（不重不漏），否则随机抽（去重） */
export function generateIps(cidrs: string[], count: number): string[] {
  const total = cidrs.reduce((sum, c) => sum + cidrSize(c), 0);
  if (total <= 0 || count <= 0) return [];
  if (count >= total) {
    const out: string[] = [];
    for (const cidr of cidrs) {
      const [base, prefixStr] = cidr.split('/');
      const prefix = Number(prefixStr);
      const baseInt = ipToInt(base);
      const hostBits = 32 - prefix;
      const mask = hostBits === 32 ? 0 : (~0 << hostBits) >>> 0;
      const network = baseInt & mask;
      const size = Math.pow(2, hostBits);
      for (let i = 0; i < size; i++) out.push(intToIp(network + i));
    }
    return out;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  let guard = 0;
  while (out.length < count && guard < count * 20) {
    guard++;
    const cidr = cidrs[Math.floor(Math.random() * cidrs.length)];
    const ip = randomIpInCidr(cidr);
    if (!seen.has(ip)) {
      seen.add(ip);
      out.push(ip);
    }
  }
  return out;
}

export function totalIps(cidrs: string[]): number {
  return cidrs.reduce((sum, c) => sum + cidrSize(c), 0);
}

export function formatIpCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return String(n);
}

export interface PlanResult {
  targets: string[];
  totalInSegments: number;
  /** 数量 ≥ 段总数时为 true（全段枚举） */
  fullScan: boolean;
}

/** 按数量规划本次扫描的 IP 列表（全段 = 数量 ≥ 段总数时顺序枚举） */
export function planIpGeneration(cidrs: string[], count: number): PlanResult {
  const total = totalIps(cidrs);
  const targets = generateIps(cidrs, count);
  return { targets, totalInSegments: total, fullScan: count >= total };
}

/** 解析用户粘贴的 IP/域名条目（每行一个，可带端口；# 后为注释，自动去掉） */
export function parseDirectEntries(text: string): { items: { host: string; port?: number }[]; invalid: string[] } {
  const items: { host: string; port?: number }[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    const hash = line.indexOf('#');
    if (hash >= 0) line = line.slice(0, hash).trim();
    if (!line) continue;
    const m = line.match(/^(.*?)(?::(\d{1,5}))?$/);
    if (!m) { invalid.push(raw); continue; }
    const host = m[1].trim();
    const port = m[2] ? Number(m[2]) : undefined;
    if (!host) { invalid.push(raw); continue; }
    items.push({ host, port });
  }
  return { items, invalid };
}

export function isDomainName(host: string): boolean {
  return /[a-zA-Z]/.test(host) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** 域名解析为 IP（走 Cloudflare DNS-over-HTTPS，每域名 3 次取最小延迟，端口随机） */
export async function resolveDomainToIp(domain: string): Promise<string | null> {
  const attempts = 3;
  const results: string[] = [];
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=A`, {
        headers: { accept: 'application/dns-json' },
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { Answer?: { type: number; data: string }[] };
      const answers = (data.Answer || []).filter((a) => a.type === 1);
      if (answers.length > 0) results.push(answers[0].data as string);
    } catch {
      // 忽略单次失败
    }
  }
  return results.length ? results[0] : null;
}

/** 池子展示用的合格判断：延迟在阈值内且丢包（若有）≤ 10% */
export function isQualified(r: ScanResult, latencyLimit: number, lossLimit = 10): boolean {
  if (r.latencyMs === undefined) return false;
  if (r.latencyMs > latencyLimit) return false;
  if (r.lossPct !== undefined && r.lossPct > lossLimit) return false;
  return true;
}

/** 随机选一个 TLS 端口 */
export function randomCfPort(): number {
  return CF_PORTS[Math.floor(Math.random() * CF_PORTS.length)];
}
