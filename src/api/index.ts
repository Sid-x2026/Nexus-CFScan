import { ScanResult } from '../utils/scanner';

export interface CloudflareIps {
    ipv4_cidrs: string[];
    cm_cidrs: string[];
    etag?: string;
}

export interface SceneInfo {
    name: string;
}

export interface ThirdPartyIpItem {
    ip: string;
    port: number;
}

export interface ThirdPartySourceStat {
    url: string;
    count: number;
    ipCount: number;
    domainCount: number;
    status: string;
    error?: string;
    ips: ThirdPartyIpItem[];
}

export interface ThirdPartyData {
    total: number;
    ipCount: number; // 去重后的 IP 条目数
    domainCount: number; // 去重后的域名条目数
    sources: { url: string; count: number; ipCount: number; domainCount: number; status?: string; error?: string }[];
    ips: ThirdPartyIpItem[];
}

/**
 * 统一响应处理函数
 * 解析 JSON 响应，自动处理 HTTP 错误状态码
 */
const handleResponse = async <T>(response: Response): Promise<T> => {
    if (!response.ok) {
        let errorMessage = `请求失败: ${response.status} ${response.statusText}`;

        // 统一处理 401 未授权 — 此时 token 已经不可用，清理登录态
        if (response.status === 401) {
            const hadAuth = localStorage.getItem('auth_token') === 'true';
            if (hadAuth) {
                localStorage.removeItem('auth_token');
                localStorage.removeItem('JWT_SECRET');
                localStorage.removeItem('APITOKEN');
                sessionStorage.setItem('auth_expired', 'true');
                window.dispatchEvent(new CustomEvent('auth:expired'));
            }
            throw new Error('登录已过期或无效，请重新登录');
        }

        try {
            const json: Record<string, unknown> = await response.json();
            if (json && json.message) {
                errorMessage = String(json.message);
            }
        } catch {
            // 非 JSON 响应，回退到状态文本
        }
        throw new Error(errorMessage);
    }

    // 204 No Content 或空响应
    const contentType = response.headers.get('content-type');
    if (response.status === 204 || !contentType || !contentType.includes('application/json')) {
        return null as any;
    }

    return response.json() as Promise<T>;
}

/**
 * 一个包装了 fetch 的函数，自动添加 Authorization header
 * 401 自愈逻辑统一在 handleResponse 中处理
 */
const authedFetch = async (url: RequestInfo | URL, options: RequestInit = {}): Promise<Response> => {
    const token = localStorage.getItem('JWT_SECRET');
    const headers = new Headers(options.headers);

    if (token) {
        headers.set('Authorization', `Bearer ${token}`);
    }

    return fetch(url, {
        ...options,
        headers,
    });
};

export async function getCloudflareIps(): Promise<CloudflareIps | null> {
    const response = await authedFetch('/api/cf_ips');
    return handleResponse<CloudflareIps>(response);
}

export async function syncCloudflareIps(): Promise<CloudflareIps> {
    const response = await authedFetch('/api/cf_ips', {
        method: 'POST',
    });
    return handleResponse<CloudflareIps>(response);
}

export async function saveResults(sceneName: string, results: ScanResult[], mode: 'overwrite' | 'append'): Promise<void> {
    const response = await authedFetch(`/api/results`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sceneName, results, mode }),
    });
    return handleResponse<void>(response);
}

export async function getScenes(): Promise<SceneInfo[]> {
    // 添加时间戳防止缓存
    return handleResponse<SceneInfo[]>(await authedFetch(`/api/results?t=${Date.now()}`));
}

export async function getSceneResults(name: string): Promise<ScanResult[]> {
    // 添加时间戳防止缓存
    return handleResponse<ScanResult[]>(await authedFetch(`/api/results?scene=${encodeURIComponent(name)}&t=${Date.now()}`));
}

export async function deleteScene(name: string): Promise<void> {
    const response = await authedFetch(`/api/results?scene=${encodeURIComponent(name)}`, {
        method: 'DELETE',
    });
    return handleResponse<void>(response);
}

export async function login(password: string): Promise<{ success: boolean; message?: string; token?: string; apiToken?: string }> {
    try {
        const response = await fetch('/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password }),
        });
        
        const data = await response.json().catch(() => ({})) as { token?: string; apiToken?: string; message?: string };

        if (response.ok) {
            return { success: true, token: data?.token, apiToken: data?.apiToken };
        }
        
        return { success: false, message: data?.message || '登录失败' };
    } catch (e) {
        console.error('Login failed:', e);
        return { success: false, message: '网络请求失败，请检查网络连接' };
    }
}

/** 裂变订阅链接：把一份订阅快照存到后端 KV，返回可拉取的链接路径（/api/sub?id=xxx）。
 *  生成要登录（后端 POST 要鉴权），拉取公开（客户端没有 token 也能拉）。 */
export async function createSubLink(
    format: 'v2ray' | 'clash' | 'singbox',
    content: string,
): Promise<{ id: string; url: string }> {
    const response = await authedFetch('/api/sub', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format, content }),
    });
    return handleResponse<{ id: string; url: string }>(response);
}

export interface SubLinkInfo {
    id: string;
    format: 'v2ray' | 'clash' | 'singbox';
    createdAt: number;
    size: number;
    url: string;
    /** 内容相同的文件数（以前 V2Ray 和 Shadowrocket 各存一份时会是 2），1 为只有一份 */
    count: number;
    /** 这组所有文件的 id，删的时候一起删 */
    ids: string[];
}

/** 订阅管理：列出 KV 里所有已生成的订阅链接（只要元数据，不含内容），要登录。
 * 内容相同的文件已在后端合并成一条返回，count 是这组的文件数。 */
export async function listSubLinks(): Promise<SubLinkInfo[]> {
    const data = await handleResponse<{ subs: Array<{ id: string; format: string; createdAt: number; size: number }> }>(
        await authedFetch('/api/sub?list=1'),
    );
    return data.subs.map((it) => ({ ...it, format: it.format as 'v2ray' | 'clash' | 'singbox', count: 1, ids: [it.id], url: `/api/sub?id=${it.id}&format=${it.format}` }));
}

/** 订阅管理：删除一条已生成的订阅链接（删掉 KV 里的 key，链接就失效），要登录。 */
export async function deleteSubLink(id: string): Promise<void> {
    const response = await authedFetch(`/api/sub?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    return handleResponse<void>(response);
}

/** 订阅管理：拉取一条已存订阅的原始内容（公开接口，客户端拉订阅走的也是它），供转格式用。 */
export async function getSubContent(id: string): Promise<string> {
    const response = await fetch(`/api/sub?id=${encodeURIComponent(id)}`);
    if (!response.ok) {
        throw new Error(response.status === 404 ? '订阅不存在或已删除' : `拉取订阅失败（${response.status}）`);
    }
    return response.text();
}

export async function getThirdPartySources(): Promise<string[]> {
    // 添加时间戳防止缓存
    return handleResponse<string[]>(await authedFetch(`/api/sources?t=${Date.now()}`));
}

export async function saveThirdPartySources(sources: string[]): Promise<void> {
    const response = await authedFetch('/api/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sources),
    });
    return handleResponse<void>(response);
}

// 获取已配置的第三方源列表（不发起 fetch，避免 CF 子请求上限）
export async function getThirdPartySourceList(): Promise<string[]> {
    return handleResponse<string[]>(await authedFetch(`/api/third_party_ips?t=${Date.now()}`));
}

// 获取单个源的解析结果（每次调用只发 1 个子请求）
export async function getThirdPartySourceIps(srcUrl: string): Promise<ThirdPartySourceStat> {
    return handleResponse<ThirdPartySourceStat>(await authedFetch(`/api/third_party_ips?url=${encodeURIComponent(srcUrl)}&t=${Date.now()}`));
}

export interface ThirdPartyProgress {
    done: number;          // 已完成的源数量
    total: number;         // 源总数
    stat: ThirdPartySourceStat;                    // 刚完成的这个源
    accumulatedStats: ThirdPartyData['sources'];   // 已完成源的统计累计
    accumulatedIps: ThirdPartyIpItem[];            // 已完成源的条目累计（未去重）
}

/**
 * 逐源拉取并合并第三方 IP/域名。
 * 每个源单独请求后端（每次仅 1 个 CF 子请求），从而绕过 Cloudflare
 * 单次调用 50 个子请求的硬上限，支持任意数量的源。
 * onSourceProgress 在每完成一个源时回调，便于前端实时展示解析进度。
 */
export async function getThirdPartyIps(
    onSourceProgress?: (p: ThirdPartyProgress) => void
): Promise<ThirdPartyData> {
    const sources = await getThirdPartySourceList();
    if (!Array.isArray(sources) || sources.length === 0) {
        return { total: 0, ipCount: 0, domainCount: 0, sources: [], ips: [] };
    }

    const allIps = new Map<string, ThirdPartyIpItem>();
    const sourceStats: ThirdPartyData['sources'] = [];
    const accumulatedIps: ThirdPartyIpItem[] = [];
    let grossIp = 0;
    let grossDomain = 0;

    // 逐个请求（非一次性 Promise.all），以便每完成一个就回调进度
    for (let i = 0; i < sources.length; i++) {
        const stat = await getThirdPartySourceIps(sources[i]);
        for (const item of stat.ips) {
            const key = `${item.ip}:${item.port}`;
            allIps.set(key, item);
            accumulatedIps.push(item);
        }
        const statSummary: ThirdPartyData['sources'][number] = {
            url: stat.url,
            count: stat.count,
            ipCount: stat.ipCount,
            domainCount: stat.domainCount,
            status: stat.status,
            error: stat.error
        };
        sourceStats.push(statSummary);
        grossIp += stat.ipCount;
        grossDomain += stat.domainCount;

        if (onSourceProgress) {
            onSourceProgress({
                done: i + 1,
                total: sources.length,
                stat,
                accumulatedStats: [...sourceStats],
                accumulatedIps: [...accumulatedIps]
            });
        }
    }

    const finalIps = Array.from(allIps.values());
    // 去重后重新统计 IP/域名（避免跨源重复导致的总数偏差）
    let dedupIp = 0;
    let dedupDomain = 0;
    for (const item of finalIps) {
        if (isDomainName(item.ip)) dedupDomain++;
        else dedupIp++;
    }

    return {
        total: finalIps.length,
        ipCount: dedupIp,
        domainCount: dedupDomain,
        sources: sourceStats,
        ips: finalIps
    };
}

function isDomainName(host: string): boolean {
    return !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) && !host.includes(':');
}

/* ================= v2：订阅包（一次裂变 = 一个命名条目） ================= */

export interface SubBundle {
  id: string;
  /** 订阅名称（前缀+日期，可改） */
  name: string;
  createdAt: number;
  /** 各客户端的订阅内容（base64） */
  formats: Record<string, string>;
  size: number;
}

/** 创建一个订阅包（4 个客户端的订阅一次存入） */
export async function createSubBundle(name: string, formats: Record<string, string>): Promise<SubBundle> {
  const response = await authedFetch('/api/sub', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'createBundle', name, formats }),
  });
  return handleResponse<SubBundle>(response);
}

/** 列出全部订阅包 */
export async function listSubBundles(): Promise<SubBundle[]> {
  const data = await handleResponse<{ bundles: SubBundle[] }>(await authedFetch('/api/sub'));
  return (data && data.bundles) || [];
}

/** 删除一个订阅包（删 KV 里的 sub:<id>） */
export async function deleteSubBundle(id: string): Promise<void> {
  const response = await authedFetch(`/api/sub?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
  return handleResponse<void>(response);
}
