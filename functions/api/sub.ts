// Nexus-CFScan v2 订阅接口
// 一个订阅包（bundle）= 一次裂变的结果，含 4 个客户端的订阅（V2Ray / Clash / sing-box / Shadowrocket）。
// 存 KV：sub:<id>（单键 500KB 上限，超了就拒绝）。删一个包 = 删 KV 里一个 key。
// 兼容老接口：POST { content, format }（单格式）与 GET ?list=1（老格式列表）仍可用。

interface Env {
  IP_KV: KVNamespace;
  JWT_SECRET: string;
}

const MAX_SUB_SIZE = 500 * 1024; // 单个订阅包上限 500KB

interface SubBundle {
  id: string;
  name: string;
  createdAt: number;
  formats: Record<string, string>;
  size: number;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function bad(msg: string, status = 400): Response {
  return json({ error: msg }, status);
}

function isValidFormat(f: string): boolean {
  return ['v2ray', 'clash', 'sing-box', 'shadowrocket'].includes(f);
}

/** 把 KV 里的一条 sub: 记录归一化成 SubBundle；老格式（{format, content, createdAt}）转成单格式包；坏数据返回 null（跳过）。
 *  旧前端存的是单格式快照（没有 formats 字段），v2 列表直接按包解析会拿到 formats 为空的对象，
 *  前端 Object.keys(b.formats) 会抛错导致整页空白；这里在后端统一转掉。 */
function normalizeBundle(id: string, raw: string): SubBundle | null {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  // v2 包：已有 formats
  if (data.formats && typeof data.formats === 'object') {
    const formats: Record<string, string> = {};
    for (const [k, v] of Object.entries(data.formats)) {
      if (typeof v === 'string' && v) formats[k] = v;
    }
    if (!Object.keys(formats).length) return null;
    const size = typeof data.size === 'number'
      ? data.size
      : Object.values(formats).reduce((s, v) => s + v.length, 0);
    return {
      id: typeof data.id === 'string' && data.id ? data.id : id,
      name: typeof data.name === 'string' && data.name ? data.name : `订阅-${new Date(data.createdAt || Date.now()).toLocaleDateString('zh-CN')}`,
      createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
      formats,
      size,
    };
  }
  // 老格式：{format, content, createdAt} → 转成单格式包
  if (typeof data.content === 'string' && data.content && typeof data.format === 'string' && isValidFormat(data.format)) {
    return {
      id,
      name: `订阅-${new Date(data.createdAt || Date.now()).toLocaleDateString('zh-CN')}`,
      createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
      formats: { [data.format]: data.content },
      size: data.content.length,
    };
  }
  return null;
}

export const onRequest: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const url = new URL(request.url);
  const kv = env.IP_KV;

  // ---------- GET /api/sub?id=xxx : 公开拉取订阅内容（客户端用，不鉴权） ----------
  if (request.method === 'GET' && url.searchParams.has('id')) {
    const id = url.searchParams.get('id')!;
    const format = url.searchParams.get('format') || 'v2ray';
    const raw = await kv.get(`sub:${id}`);
    if (!raw) return bad('订阅不存在或已删除', 404);
    const bundle = normalizeBundle(id, raw);
    if (!bundle) return bad('订阅不存在或已删除', 404);
    const content = bundle.formats[format];
    if (content === undefined) return bad('该订阅没有此格式', 404);
    return new Response(content, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${bundle.name}-${format}.txt"`,
      },
    });
  }

  // ---------- GET /api/sub : 订阅包列表（鉴权，管理用） ----------
  if (request.method === 'GET') {
    // 老接口：?list=1 返回老格式的单格式列表（兼容旧前端的 SubLinkManager）
    if (url.searchParams.get('list') === '1') {
      const list = await kv.list({ prefix: 'sub:' });
      const out: { id: string; format: string; createdAt: number; size: number }[] = [];
      for (const key of list.keys) {
        const raw = await kv.get(key.name);
        if (!raw) continue;
        const b = normalizeBundle(key.name.slice('sub:'.length), raw);
        if (!b) continue;
        for (const format of Object.keys(b.formats)) {
          out.push({ id: b.id, format, createdAt: b.createdAt, size: b.size });
        }
      }
      out.sort((a, b) => b.createdAt - a.createdAt);
      return json({ subs: out });
    }
    const list = await kv.list({ prefix: 'sub:' });
    const bundles: SubBundle[] = [];
    for (const key of list.keys) {
      const raw = await kv.get(key.name);
      if (!raw) continue;
      const b = normalizeBundle(key.name.slice('sub:'.length), raw);
      if (b) bundles.push(b);
    }
    bundles.sort((a, b) => b.createdAt - a.createdAt);
    return json({ bundles });
  }

  // ---------- POST /api/sub : 创建订阅包（鉴权） ----------
  if (request.method === 'POST') {
    let body: { action?: string; name?: string; formats?: Record<string, string>; content?: string; format?: string };
    try {
      body = await request.json();
    } catch {
      return bad('请求体不是合法 JSON');
    }

    // v2：一次裂变一个包
    if (body.action === 'createBundle') {
      const name = (body.name || '').trim();
      const formats = body.formats || {};
      if (!name) return bad('订阅名称不能为空');
      const formatKeys = Object.keys(formats).filter((f) => formats[f]);
      if (formatKeys.length === 0) return bad('至少需要一个客户端格式');
      for (const f of formatKeys) {
        if (!isValidFormat(f)) return bad(`不支持的格式：${f}`);
      }
      const size = formatKeys.reduce((s, f) => s + (formats[f]?.length || 0), 0);
      if (size > MAX_SUB_SIZE) return bad('订阅内容超过 500KB 上限，请减少节点数');
      const id = crypto.randomUUID().slice(0, 8);
      const bundle: SubBundle = { id, name, createdAt: Date.now(), formats, size };
      await kv.put(`sub:${id}`, JSON.stringify(bundle));
      return json(bundle, 201);
    }

    // 老接口：单格式创建（兼容）
    const { content, format } = body;
    if (!content || !format) return bad('缺少 content 或 format');
    if (!isValidFormat(format)) return bad('不支持的订阅格式');
    if (content.length > MAX_SUB_SIZE) return bad('订阅内容超过 500KB 上限');
    const id = crypto.randomUUID().slice(0, 8);
    const bundle: SubBundle = {
      id,
      name: `订阅-${new Date().toLocaleDateString('zh-CN')}`,
      createdAt: Date.now(),
      formats: { [format]: content },
      size: content.length,
    };
    await kv.put(`sub:${id}`, JSON.stringify(bundle));
    return json({ id, url: `/api/sub?id=${id}&format=${format}` }, 201);
  }

  // ---------- DELETE /api/sub?id=xxx : 删除一个订阅包（鉴权） ----------
  if (request.method === 'DELETE') {
    const id = url.searchParams.get('id');
    if (!id) return bad('缺少 id 参数');
    await kv.delete(`sub:${id}`);
    return json({ ok: true });
  }

  return bad('不支持的请求方法', 405);
};
