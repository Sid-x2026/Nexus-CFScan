interface Env {
  IP_KV: KVNamespace;
}

type SubFormat = 'v2ray' | 'clash' | 'singbox';

/**
 * 裂变订阅链接（POST /api/sub 创建，GET /api/sub?id=xxx 拉取）。
 *
 * 为什么要这个接口：裂变订阅是在浏览器本地生成的 base64 / YAML 内容，
 * 没有链接就没法填进客户端的订阅地址栏，二维码也扫不了（内容 3KB+，
 * 二维码根本放不下）。这里把快照存进 KV，返回一条 https 订阅链接，
 * 客户端直接拉取，扫码扫的也是这条链接。
 *
 * - POST 要登录（走 /api/_middleware.ts 的 Bearer 鉴权），GET 公开拉取
 *   （_middleware.ts 对 GET /api/sub 放行，客户端没有 token 也能拉）。
 * - 一个链接只存一种格式的一份快照；裂变后改了节点名，内容变了，
 *   链接还是旧快照，得重新点「生成链接」。
 * - 内容上限 500KB；链接不设过期，删了 KV 里的 key 链接就失效。
 */
function randomId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 12);
}

/** 内容哈希：同一份订阅反复生成会产生多个文件（以前 V2Ray 和 Shadowrocket 各存一份），
 * 列表按（格式+内容哈希）分组，内容相同只显示一条，删的时候整组一起删。 */
function contentHash(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = (Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)) >>> 0;
  h2 = (Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)) >>> 0;
  return h2.toString(16) + h1.toString(16);
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  try {
    const body = (await request.json()) as { format?: string; content?: string };
    const format = body?.format;
    const content = body?.content;
    if (format !== 'v2ray' && format !== 'clash' && format !== 'singbox') {
      return new Response(JSON.stringify({ message: 'format 只能是 v2ray / clash / singbox' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (!content || typeof content !== 'string') {
      return new Response(JSON.stringify({ message: '缺少订阅内容' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (content.length > 500 * 1024) {
      return new Response(JSON.stringify({ message: '订阅内容超过 500KB，请减少节点数后重试' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (!env.IP_KV) {
      throw new Error('KV 存储未绑定，请检查 Cloudflare Pages 设置 (变量名应为 IP_KV)');
    }
    const id = randomId();
    const value: { format: SubFormat; content: string; createdAt: number } = {
      format: format as SubFormat,
      content,
      createdAt: Date.now(),
    };
    await env.IP_KV.put(`sub:${id}`, JSON.stringify(value));
    return new Response(JSON.stringify({ ok: true, id, url: `/api/sub?id=${id}` }), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ message: (err as Error).message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const url = new URL(request.url);
  // 订阅管理列表：GET /api/sub?list=1，只返回元数据（不含订阅内容），要登录
  // （中间件只放行带 id 的公开拉取，list 会走 Bearer 鉴权）
  if (url.searchParams.get('list') === '1') {
    try {
      if (!env.IP_KV) {
        throw new Error('KV 存储未绑定，请检查 Cloudflare Pages 设置 (变量名应为 IP_KV)');
      }
      const listed = await env.IP_KV.list({ prefix: 'sub:', limit: 100 });
      // 按（格式+内容哈希）分组：同一份订阅反复生成只显示一条，代表取最早生成的那份，
      // ids 是整组的文件 id，删的时候一起删
      const groups = new Map<string, { id: string; format: SubFormat; createdAt: number; size: number; ids: string[] }>();
      for (const key of listed.keys) {
        const id = key.name.slice('sub:'.length);
        const raw = await env.IP_KV.get(key.name);
        if (!raw) continue;
        try {
          const data = JSON.parse(raw) as { format: SubFormat; content: string; createdAt: number };
          if (!data || typeof data.content !== 'string') continue;
          const gkey = `${data.format}:${contentHash(data.content)}`;
          const g = groups.get(gkey);
          if (g) {
            g.ids.push(id);
            if ((data.createdAt || 0) < g.createdAt) {
              g.createdAt = data.createdAt || 0;
              g.id = id;
            }
          } else {
            groups.set(gkey, { id, format: data.format, createdAt: data.createdAt || 0, size: data.content.length, ids: [id] });
          }
        } catch {
          // 坏数据跳过
        }
      }
      const items = [...groups.values()].map((g) => ({ id: g.id, format: g.format, createdAt: g.createdAt, size: g.size, count: g.ids.length, ids: g.ids }));
      items.sort((a, b) => b.createdAt - a.createdAt);
      return new Response(JSON.stringify({ ok: true, items }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      return new Response(JSON.stringify({ message: (err as Error).message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }
  const id = url.searchParams.get('id');
  if (!id || !/^[a-z0-9]{6,24}$/.test(id)) {
    return new Response('订阅不存在', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  try {
    const raw = await env.IP_KV.get(`sub:${id}`);
    if (!raw) {
      return new Response('订阅不存在或已删除', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    const data = JSON.parse(raw) as { format: SubFormat; content: string };
    const contentType =
      data.format === 'clash' ? 'text/yaml; charset=utf-8' : 'text/plain; charset=utf-8';
    return new Response(data.content, {
      headers: {
        'Content-Type': contentType,
        // 链接里的内容是生成时的快照，不会变，客户端可以缓存
        'Cache-Control': 'public, max-age=3600',
      },
    });
  } catch (err) {
    return new Response(JSON.stringify({ message: (err as Error).message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

/** 删除订阅：DELETE /api/sub?id=xxx，要登录；删掉 KV 里的 key，链接就失效。 */
export const onRequestDelete: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  if (!id || !/^[a-z0-9]{6,24}$/.test(id)) {
    return new Response(JSON.stringify({ message: '订阅不存在' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  try {
    if (!env.IP_KV) {
      throw new Error('KV 存储未绑定，请检查 Cloudflare Pages 设置 (变量名应为 IP_KV)');
    }
    await env.IP_KV.delete(`sub:${id}`);
    return new Response(JSON.stringify({ ok: true, id }), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ message: (err as Error).message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};
