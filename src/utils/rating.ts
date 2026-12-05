// Nexus-CFScan v2 综合评级（Open-Box 思路：延迟 × 带宽 × 抖动）
// 权重与等级（SHU 2026-12-03 定）：延迟 45% + 速度 30% + 抖动 15% + 丢包 10%；
// 等级 S ≥95 / A ≥85 / B ≥75 / C <75。
// 评级只在池子里做完延迟测试（多轮，抖动）+ 测速之后才给，扫的时候不评；
// 没做过抖动测试或没测过速的 IP 没有评级（表格显示 —），清掉数据也一样。
// 评级 0–100，越高越好；分数高的排前面。

import type { ScanResult } from './scanner';

/**
 * 延迟分（直接就是总分里的分数，满分 45 分，SHU 2026-12-03 定）：
 * 三档分段线性（SHU 2026-12-03 20:28 定，取代同晚稍早的 9 档 5 分一级方案）：
 * 第一档 40~150ms，按上限 45 分算：45→35（每 11ms 扣 1 分）；
 * 第二档 150~200ms，按上限 35 分算：35→20（每 1ms 扣 0.3 分）；
 * 第三档 200~300ms，按上限 20 分算：20→5（每 1ms 扣 0.15 分）；
 * ≤40ms → 45；>300ms → 0。
 * （三档在 40/150/200/300 处连续衔接：40ms=45 分，150ms=35 分，
 * 200ms=20 分，300ms=5 分。第一档 110ms 只扣 10 分——SHU 的可用 IP
 * （日本 45~67ms、美国 150ms 上下）基本都落在这档，不重罚；
 * 真正的扣分从 150ms 以上才开始陡。）
 */
function latencyPoints(ms?: number): number {
  if (ms === undefined) return 0;
  if (ms <= 40) return 45;
  if (ms <= 150) return 45 - (ms - 40) / 11;
  if (ms <= 200) return 35 - (ms - 150) * 0.3;
  if (ms <= 300) return 20 - (ms - 200) * 0.15;
  return 0;
}

/**
 * 速度分（直接就是总分里的分数，满分 30 分，SHU 2026-12-03 定）：
 * ≥20MB/s → 30；≥15 → 20；≥10 → 15；≥5 → 8；≥2 → 3；≥1 → 1；<1 → 0。
 * （旧表是 0–100 分再 ×30%，新表直接按总分给分，20MB/s 以上就满分；
 * 5M/s、2M/s 两档是按 10M/s→15 分、1M/s→1 分之间插的。）
 */
function speedPoints(mbps?: number): number {
  if (mbps === undefined) return 0;
  if (mbps >= 20) return 30;
  if (mbps >= 15) return 20;
  if (mbps >= 10) return 15;
  if (mbps >= 5) return 8;
  if (mbps >= 2) return 3;
  if (mbps >= 1) return 1;
  return 0;
}

/**
 * 抖动分（直接就是总分里的分数，满分 15 分，SHU 2026-12-03 定）：
 * ≤50ms → 15；50~200ms 线性 15→10（每 30ms 扣 1 分）；
 * 200~300ms 线性 10→1；>300ms → 1。
 * （三档在 50/200/300 处连续衔接：50ms=15 分，200ms=10 分，300ms=1 分；
 * 1ms 以下同样满分；>300ms 不再往下扣，保底 1 分。）
 */
function jitterPoints(ms?: number): number {
  if (ms === undefined) return 0;
  if (ms <= 50) return 15;
  if (ms <= 200) return 15 - (ms - 50) / 30;
  if (ms <= 300) return 10 - (ms - 200) * 0.09;
  return 1;
}

/**
 * 丢包分（直接就是总分里的分数，满分 10 分，SHU 2026-12-03 定）：
 * 0% → 10 分，每多 1% 丢包扣 1 分，10% → 0 分，>10% 也是 0 分。
 * （注意：丢包率按最近 5 次成败算（窗口长度 1–5，丢包率 = 失败数/窗口长度），
 * 所以实际效果是 0% 拿 10 分、只要窗口里有一轮失败就是 0 分；
 * 0~10% 之间的渐变在现有轮数下走不到。）
 */
function lossPoints(pct?: number): number {
  if (pct === undefined) return 0;
  return Math.max(0, 10 - pct);
}

/**
 * 综合评级 0–100（SHU 2026-12-03 定）。
 * 评级只在池子里做完延迟测试（多轮，抖动）+ 测速之后才给：扫的时候不评，
 * 没做过抖动测试或没测过速的 IP 没有评级（返回 0，表格显示 —），清掉数据也一样。
 * 权重：延迟 45% + 速度 30% + 抖动 15% + 丢包 10%；没测的项得 0 分，
 * 不按已测项重新归一（只有延迟时理论上满分 45 分，但按上面规则根本不显示评级）。
 * 四项都直接按总分给分（延迟满分 45 分见 latencyPoints，速度满分 30 分
 * 见 speedPoints，抖动满分 15 分见 jitterPoints，丢包满分 10 分见 lossPoints），
 * 加起来就是总分 100。
 */
export function ratingOf(r: ScanResult): number {
  // 抖动测试的标志：延迟样本数 ≥2（扫描只有 1 个样本，延迟测试攒 2–3 个）；
  // 速度：测过速才有 speedMbps。两项缺一就没有评级。
  const hasJitterTest = (r.latencies?.length ?? 0) >= 2;
  const hasSpeed = r.speedMbps !== undefined;
  if (!hasJitterTest || !hasSpeed) return 0;
  const score =
    latencyPoints(r.latencyMs) +
    speedPoints(r.speedMbps) +
    jitterPoints(r.jitterMs) +
    lossPoints(r.lossPct);
  return Math.round(score);
}

/** 评级等级（S 顶级 / A 优秀 / B 良好 / C 一般） */
export function ratingGrade(score: number): 'S' | 'A' | 'B' | 'C' {
  if (score >= 95) return 'S';
  if (score >= 85) return 'A';
  if (score >= 75) return 'B';
  return 'C';
}

export function ratingGradeLabel(score: number): string {
  const g = ratingGrade(score);
  if (g === 'S') return 'S · 顶级';
  if (g === 'A') return 'A · 优秀';
  if (g === 'B') return 'B · 良好';
  return 'C · 一般';
}

/** 评级颜色（用于徽章） */
export function ratingColor(score: number): string {
  const g = ratingGrade(score);
  if (g === 'S') return 'bg-ios-green/10 text-[#1f9d43]';
  if (g === 'A') return 'bg-ios-blue/10 text-ios-blue';
  if (g === 'B') return 'bg-ios-orange/10 text-[#c77a00]';
  return 'bg-ios-red/10 text-ios-red';
}
