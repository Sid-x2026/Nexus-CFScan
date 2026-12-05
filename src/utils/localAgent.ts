/**
 * 本地后端服务客户端（CFData-Web 思路的 Go 本地后端）
 * ------------------------------------------------------------------
 * 网页直接连本机 127.0.0.1 上的本地后端下发测速任务、轮询进度、取回结果，
 * 不经任何服务端中转，因此页面上的参数可以原样下发给本机执行。
 *
 * 后端只回传达标结果：延迟 3 次取最好一次 ≤ 延迟上限，且丢包 ≤ 丢包上限；
 * 前端只展示后端回传的达标结果，并按同一口径再做一次兜底过滤。
 *
 * 网页与本地服务之间无需令牌：localhost / 127.0.0.1 仅本机可达，不存在
 * 跨网络泄露风险。
 *
 * 浏览器兼容性说明：
 *   HTTPS 页面请求 http://127.0.0.1 属于"混合内容"，但 W3C 规范与
 *   Chrome / Edge / Firefox 均把 localhost 与 127.0.0.1 视为
 *   "潜在可信来源"，对此类请求放行。Safari 较严格，若被拦截，
 *   可改用 http 方式访问本站点。
 */

import type { SourceKind } from './scanner';

/** 本地后端默认端口（CFData-Web Go 本地后端，默认 13335） */
export const DEFAULT_AGENT_PORT = 13335;
/** 兼容旧版本地 Agent（Node，默认 15888）：13335 未命中时再探测它 */
export const LEGACY_AGENT_PORT = 15888;

/** 探测时向后尝试的端口数量（服务端口被占用会自动 +1，故多探几个以保证命中） */
const PROBE_PORT_RANGE = 10;

export interface AgentStatus {
    ok: boolean;
    service?: string;
    version?: string;
    agentId?: string;
    running: boolean;
    task: { taskId: string; done: number; total: number; startedAt: number } | null;
}

export interface AgentResult {
    host: string;   // 展示用（域名源时为域名）
    ip: string;     // 实际连接的 IP
    port: number;
    tcpMs: number;
    tlsMs: number;
    /** 最好一次延迟（3 次取最小），即达标判定用的延迟 */
    latency: number;
    colo: string;
    loc: string;
    ok: boolean;
    error: string;
    status: number;
    ts: number;
    /** 3 次实测延迟（按测速轮次顺序） */
    latencies?: number[];
    /** 丢包率（%），失败次数 / 测速轮次 */
    lossPct?: number;
    /** 抖动（ms），3 次延迟的最大值 - 最小值 */
    jitterMs?: number;
    /** 入选后测速速率（MB/s），未测速时为空 */
    speedMbps?: number;
    /** 结果来源：后端原样回传每条目标的 source。
     *  可能是 SourceKind（'cf' | 'cm' | 'domain' | 'third'），也可能是
     *  每条源的标签（如 'CF官方IP段'、'bestcf.pages.dev/domain/all.txt'）；
     *  前端 toScanResult 会把标签拆到 sourceLabel，source 仍保留 SourceKind。 */
    source?: string;
    /** 每条源的标签（与 source 不同时才有，见上） */
    sourceLabel?: string;
}

/** 失败清单里的一条（v0.3.1+ agent 返回）：丢弃的 IP 及其失败阶段 */
export interface AgentFailedEntry {
    ip: string;
    /** probe-failed = TLS 握手失败；not-passed = 没走到探针（拨号失败或延迟/丢包超阈值） */
    stage: 'probe-failed' | 'not-passed';
}

export interface AgentProgress {
    ok: boolean;
    taskId: string | null;
    running: boolean;
    done: number;
    total: number;
    since: number;
    count: number;
    results: AgentResult[];
    // 机房过滤掉的 IP（延迟+握手都过了，机房不在选中列表里），带机房；
    // 全量累计返回，前端按 IP 合并进黑名单 map，不进优选池。
    filtered?: AgentResult[];
    // 真正完成测量的裸 IP（全量累计返回；前端用最新一份过滤本批，
    // 只把扫过的 IP 记进黑名单，中途停止时没扫过的不会被误记）。
    attempted?: string[];
    // 失败清单（全量累计返回；v0.3.1+ 才有）：握手失败 probe-failed，
    // 没走到探针那步（拨号失败或延迟/丢包超阈值）not-passed。
    // 旧 agent 不返回该字段，前端回落到原来的 plain 未知。
    failed?: AgentFailedEntry[];
    startedAt: number;
    finishedAt: number;
    rateLimited?: boolean;
    rateLimitReason?: string;
}

/**
 * 下发给本地后端的测速参数（直接取自页面上的配置）。
 * 字段与 CFData-Web 的参数思路对应：扫描方式、端口、并发、延迟阈值、
 * 测速地址、链路复验均可配置；rounds / lossLimit / jitter* / coloFilter /
 * topN 为本次新增的达标判定参数，后端按此判定，只回传达标结果。
 */
export interface AgentScanPayload {
    targets: { host: string; ip: string; port: number; source?: string }[];
    threads: number;
    latencyLimit: number;
    sni?: string;
    httpHost?: string;
    source?: SourceKind;
    /** 探针域名（SNI）：v2 第一轮即探针扫描，握手通才算通，顺带取 TCP 拨号时间为延迟 */
    probeHost?: string;
    /** 扫描轮次，固定 1 */
    rounds?: number;
    /** 丢包上限（%），1 轮只有 0% 或 100%，默认 10 */
    lossLimit?: number;
    /** 扫描方式：tcping（TCP 握手延迟）或 httping（HTTP TTFB） */
    scanMode?: 'tcping' | 'httping';
    /** 端口模式：fixed 固定端口，random 从 CF_PORTS 中随机 */
    portMode?: 'fixed' | 'random';
    /** 机房筛选，默认仅亚洲 HKG/NRT/SIN/ICN/TPE */
    coloFilter?: string[];
}

export type AgentProbeResult =
    | { online: true; baseUrl: string; status: AgentStatus }
    | { online: false; reason: 'offline' | 'occupied' };

// ==================================================================
// 基础请求封装
// ==================================================================
async function agentFetch(
    baseUrl: string,
    path: string,
    init: RequestInit = {},
    timeoutMs = 4000,
    // 停止任务时传进来：外部一 abort，正在跑的请求立刻断开，后端随之停下
    externalSignal?: AbortSignal
): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...(init.headers as Record<string, string> | undefined),
        };
        return await fetch(`${baseUrl}${path}`, { ...init, headers, signal: controller.signal });
    } finally {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onExternalAbort);
    }
}

// ==================================================================
// 探测本地服务是否在线
// ==================================================================
export async function probeLocalAgent(port: number = DEFAULT_AGENT_PORT): Promise<AgentProbeResult> {
    // 从用户设置的端口开始，依次向后探测（服务端口被占用会自动 +1）；
    // 未命中再探测旧版 Agent 端口，保证过渡期旧后端仍可用。
    const startPorts = [port, LEGACY_AGENT_PORT];
    for (const start of startPorts) {
        const attempts = Array.from({ length: PROBE_PORT_RANGE }, (_, i) => start + i).map(async (p) => {
            const baseUrl = `http://127.0.0.1:${p}`;
            try {
                const res = await agentFetch(baseUrl, '/status', { method: 'GET' }, 2500);
                if (!res.ok) return null;
                const status = (await res.json()) as AgentStatus;
                // 接受新版 CFData-Web 后端与旧版 Agent：只要返回了可识别的状态
                if (!status || (status.service !== 'kgcfip-agent' && status.service !== 'cfdata' && status.running === undefined)) return null;
                return { baseUrl, status };
            } catch {
                return null;
            }
        });

        const settled = await Promise.all(attempts);
        const hit = settled.find((x): x is { baseUrl: string; status: AgentStatus } => !!x);
        if (hit) return { online: true, baseUrl: hit.baseUrl, status: hit.status };
    }

    return { online: false, reason: 'offline' };
}

/** 探测一个指定的 agent 地址（自定义探针）：直接连它测 /status，确认是 agent 才算在线。 */
export async function probeAgentUrl(baseUrl: string): Promise<AgentProbeResult> {
    const url = baseUrl.trim().replace(/\/+$/, '');
    if (!url) return { online: false, reason: 'offline' };
    try {
        const res = await agentFetch(url, '/status', { method: 'GET' }, 3000);
        if (!res.ok) return { online: false, reason: 'offline' };
        const status = (await res.json()) as AgentStatus;
        if (!status || (status.service !== 'kgcfip-agent' && status.service !== 'cfdata' && status.running === undefined)) {
            return { online: false, reason: 'offline' };
        }
        return { online: true, baseUrl: url, status };
    } catch {
        return { online: false, reason: 'offline' };
    }
}

// ==================================================================
// 下发 / 轮询 / 停止
// ==================================================================
export async function startAgentScan(
    baseUrl: string,
    payload: AgentScanPayload
): Promise<{ taskId: string; total: number }> {
    const res = await agentFetch(baseUrl, '/scan', {
        method: 'POST',
        body: JSON.stringify(payload),
    }, 10000);

    const data = await res.json().catch(() => ({})) as {
        ok?: boolean; error?: string; taskId?: string; total?: number;
    };
    if (res.status === 409) throw new Error('本地后端正在执行其它任务，请等待完成或先停止');
    if (!res.ok || !data.ok) throw new Error(data.error || `下发任务失败（HTTP ${res.status}）`);
    if (!data.taskId) throw new Error('本地后端未返回任务 ID');
    return { taskId: data.taskId, total: data.total ?? payload.targets.length };
}

export async function fetchAgentProgress(
    baseUrl: string,
    since: number
): Promise<AgentProgress> {
    const res = await agentFetch(baseUrl, `/progress?since=${since}`, { method: 'GET' }, 6000);
    if (!res.ok) throw new Error(`读取进度失败（HTTP ${res.status}）`);
    return (await res.json()) as AgentProgress;
}

export interface AgentLogLine {
  time: string;
  level: 'info' | 'warn' | 'error';
  msg: string;
}

/** 取 agent 的实时扫描日志（GET /logs）。agent 未更新时返回 null（面板显示友好提示，不报错）。 */
export async function fetchAgentLogs(baseUrl: string): Promise<AgentLogLine[] | null> {
  try {
    const res = await fetch(`${baseUrl}/logs`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { lines?: AgentLogLine[] } | null;
    if (!data || !Array.isArray(data.lines)) return null;
    return data.lines;
  } catch {
    return null;
  }
}

export async function stopAgentScan(baseUrl: string): Promise<void> {
    try {
        await agentFetch(baseUrl, '/stop', { method: 'POST' }, 3000);
    } catch {
        // 停止失败不影响前端收尾
    }
}

// ==================================================================
// 单条按需测试（结果表每行的“探针”“测速”按钮，不触发整轮扫描）
// ==================================================================

export interface SingleProbeResult {
    ok: boolean;
    colo?: string;
    loc?: string;
    latencyMs?: number;
    error?: string;
}

export interface SingleSpeedResult {
    ok: boolean;
    speedMbps?: number;
    bytes?: number;
    elapsedMs?: number;
    error?: string;
}

export interface SingleLatencyResult {
    ok: boolean;
    latency?: number;
    /** 单轮精确延迟（带小数，v0.3.3+）：延迟测试按轮次跑时，前端用它当本轮样本算抖动 */
    latencyF?: number;
    latencies?: number[];
    lossPct?: number;
    jitterMs?: number;
    error?: string;
}

export interface SingleTestReq {
    host: string;
    ip: string;
    port: number;
    probeHost?: string;
    speedUrl?: string;
    timeoutMs?: number;
    /** 测延迟用：扫描方式 tcping/httping，默认 tcping */
    scanMode?: string;
    /** 测延迟用：测速轮次 1-5，默认 3 */
    rounds?: number;
}

/** 后端 409（整轮扫描进行中）时抛出的错误标识，调用方据此提示“请等扫描结束再测” */
export const AGENT_BUSY_ERROR = 'AGENT_BUSY';

async function singleTest<T>(baseUrl: string, path: '/probe' | '/speed' | '/latency', req: SingleTestReq, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const res = await agentFetch(baseUrl, path, {
        method: 'POST',
        body: JSON.stringify(req),
    }, timeoutMs, signal);
    if (res.status === 409) throw new Error(AGENT_BUSY_ERROR);
    if (!res.ok) throw new Error(`请求失败（HTTP ${res.status}）`);
    return (await res.json()) as T;
}

/** 单条连通性探针：用 probeHost 当 SNI 连一次该 IP:端口，读 /cdn-cgi/trace */
export async function probeSingle(baseUrl: string, req: SingleTestReq, signal?: AbortSignal): Promise<SingleProbeResult> {
    return singleTest<SingleProbeResult>(baseUrl, '/probe', req, 12000, signal);
}

/** 单条下载测速：经该 IP:端口下载测速文件，最多约 10 MB 或 14 秒 */
export async function speedSingle(baseUrl: string, req: SingleTestReq, signal?: AbortSignal): Promise<SingleSpeedResult> {
    return singleTest<SingleSpeedResult>(baseUrl, '/speed', req, 15000, signal);
}

/** 单条真延迟复测：按扫描轮次（默认 3 轮）重测该 IP:端口，返回最好一次延迟与丢包/抖动，不过滤 */
export async function latencySingle(baseUrl: string, req: SingleTestReq, signal?: AbortSignal): Promise<SingleLatencyResult> {
    return singleTest<SingleLatencyResult>(baseUrl, '/latency', req, 30000, signal);
}
