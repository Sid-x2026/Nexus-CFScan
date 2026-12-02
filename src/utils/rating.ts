// Nexus-CFScan v2 综合评级（Open-Box 思路：延迟 × 带宽 × 抖动）
// 定稿未定具体权重：先用简单可解释的公式，SHU 用过再调。
// 评级 0–100，越高越好；分数高的排前面。

import type { ScanResult } from './scanner';

/** 单项分（0–100） */
function latencyScore(ms?: number): number {
  if (ms === undefined) return 0;
  if (ms <= 60) return 100;
  if (ms <= 100) return 90;
  if (ms <= 140) return 80;
  if (ms <= 180) return 65;
  if (ms <= 250) return 45;
  if (ms <= 300) return 30;
  return 10;
}

function speedScore(mbps?: number): number {
  if (mbps === undefined) return 0;
  if (mbps >= 50) return 100;
  if (mbps >= 20) return 90;
  if (mbps >= 10) return 75;
  if (mbps >= 5) return 60;
  if (mbps >= 2) return 40;
  if (mbps >= 1) return 25;
  return 10;
}

function jitterScore(ms?: number): number {
  if (ms === undefined) return 0;
  if (ms <= 2) return 100;
  if (ms <= 5) return 90;
  if (ms <= 10) return 75;
  if (ms <= 20) return 55;
  if (ms <= 40) return 35;
  return 15;
}

function lossScore(pct?: number): number {
  if (pct === undefined) return 0;
  if (pct <= 0) return 100;
  if (pct <= 5) return 80;
  if (pct <= 10) return 60;
  if (pct <= 20) return 35;
  return 10;
}

/**
 * 综合评级 0–100。
 * 权重：延迟 40% + 速度 30% + 抖动 20% + 丢包 10%。
 * 缺测的项不计入权重（按已测项重新归一），但全部缺测时评级为 0；
 * 只有延迟（第一轮探针）时，评级 = 延迟分 × 0.6（标注为初评）。
 */
export function ratingOf(r: ScanResult): number {
  const hasLatency = r.latencyMs !== undefined;
  const hasSpeed = r.speedMbps !== undefined;
  const hasJitter = r.jitterMs !== undefined;
  const hasLoss = r.lossPct !== undefined;
  if (!hasLatency && !hasSpeed && !hasJitter && !hasLoss) return 0;
  if (hasLatency && !hasSpeed && !hasJitter && !hasLoss) {
    // 第一轮只有延迟：初评
    return Math.round(latencyScore(r.latencyMs) * 0.6);
  }
  let sum = 0;
  let weight = 0;
  if (hasLatency) { sum += latencyScore(r.latencyMs) * 0.4; weight += 0.4; }
  if (hasSpeed) { sum += speedScore(r.speedMbps) * 0.3; weight += 0.3; }
  if (hasJitter) { sum += jitterScore(r.jitterMs) * 0.2; weight += 0.2; }
  if (hasLoss) { sum += lossScore(r.lossPct) * 0.1; weight += 0.1; }
  return Math.round(sum / weight);
}

/** 评级等级（A 优秀 / B 良好 / C 一般 / D 较差） */
export function ratingGrade(score: number): 'A' | 'B' | 'C' | 'D' {
  if (score >= 80) return 'A';
  if (score >= 60) return 'B';
  if (score >= 40) return 'C';
  return 'D';
}

export function ratingGradeLabel(score: number): string {
  const g = ratingGrade(score);
  if (g === 'A') return 'A · 优秀';
  if (g === 'B') return 'B · 良好';
  if (g === 'C') return 'C · 一般';
  return 'D · 较差';
}

/** 评级颜色（用于徽章） */
export function ratingColor(score: number): string {
  const g = ratingGrade(score);
  if (g === 'A') return 'bg-ios-green/10 text-[#1f9d43]';
  if (g === 'B') return 'bg-ios-blue/10 text-ios-blue';
  if (g === 'C') return 'bg-ios-orange/10 text-[#c77a00]';
  return 'bg-ios-red/10 text-ios-red';
}
