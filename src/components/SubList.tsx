// Nexus-CFScan v2 订阅列表
// 一次裂变 = 一个命名条目（含 4 个客户端的订阅链接和二维码），可手动删除（删 KV 里的 key）。

import { useEffect, useState } from 'react';
import { Link2, Copy, Trash2, ChevronDown, ChevronUp, QrCode, Loader2 } from 'lucide-react';
import QRCode from 'qrcode';
import { listSubBundles, deleteSubBundle, type SubBundle } from '../api';
import type { ToastFn } from './Discover';

interface SubListProps {
  refreshKey: number;
  toast: ToastFn;
}

const FORMAT_LABELS: Record<string, string> = {
  v2ray: 'V2Ray',
  clash: 'Clash',
  'sing-box': 'sing-box',
  shadowrocket: 'Shadowrocket',
};

function formatSize(bytes: number | undefined | null): string {
  if (bytes === undefined || bytes === null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function SubList({ refreshKey, toast }: SubListProps) {
  const [bundles, setBundles] = useState<SubBundle[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [qrCodes, setQrCodes] = useState<Record<string, string>>({});
  const [qrLoading, setQrLoading] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const list = await listSubBundles();
      setBundles(list);
    } catch {
      toast('订阅列表加载失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  const handleDelete = async (b: SubBundle) => {
    if (!window.confirm(`确定删除订阅「${b.name}」吗？删掉后客户端就拉不到了。`)) return;
    try {
      await deleteSubBundle(b.id);
      setBundles((prev) => prev.filter((x) => x.id !== b.id));
      toast('订阅已删除', 'success');
    } catch {
      toast('删除失败', 'error');
    }
  };

  const handleExpand = async (b: SubBundle) => {
    if (expandedId === b.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(b.id);
    // 展开时生成二维码
    const origin = window.location.origin;
    for (const format of Object.keys(b.formats)) {
      const key = `${b.id}:${format}`;
      if (qrCodes[key]) continue;
      setQrLoading(key);
      try {
        const url = `${origin}/api/sub?id=${b.id}&format=${format}`;
        const dataUrl = await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 200 });
        setQrCodes((prev) => ({ ...prev, [key]: dataUrl }));
      } catch {
        // 单个二维码失败不影响其它
      } finally {
        setQrLoading((prev) => (prev === key ? null : prev));
      }
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`${label}已复制`, 'success');
    } catch {
      toast('复制失败，请手动复制', 'error');
    }
  };

  return (
    <section className="ios-card overflow-hidden">
      <div className="px-4 pt-4 pb-3 flex items-center gap-3">
        <div className="w-9 h-9 rounded-2xl bg-ios-blue/10 flex items-center justify-center shrink-0">
          <Link2 className="w-5 h-5 text-ios-blue" />
        </div>
        <div className="flex-1">
          <h2 className="font-bold text-base">订阅</h2>
          <p className="text-xs text-gray-500 dark:text-gray-400">一次裂变一个条目，含 4 个客户端的订阅链接和二维码</p>
        </div>
        <span className="ios-pill bg-ios-gray-2 dark:bg-[#2C2C2E] text-gray-600 dark:text-gray-300">
          {bundles.length} 个
        </span>
      </div>

      {loading ? (
        <div className="px-4 py-8 text-center text-sm text-gray-400">
          <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2" /> 加载中…
        </div>
      ) : bundles.length === 0 ? (
        <div className="px-4 py-8 text-center text-sm text-gray-400 border-t border-black/5 dark:border-white/10">
          还没有订阅。去优选池勾 IP → 裂变，生成后会出现在这里。
        </div>
      ) : (
        <div className="border-t border-black/5 dark:border-white/10">
          {bundles.map((b) => {
            const expanded = expandedId === b.id;
            const origin = window.location.origin;
            return (
              <div key={b.id} className="border-b border-black/5 dark:border-white/5 last:border-b-0">
                <div className="ios-row">
                  <button type="button" className="flex-1 text-left min-w-0" onClick={() => handleExpand(b)}>
                    <div className="font-medium text-sm truncate">{b.name || '未命名订阅'}</div>
                    <div className="text-xs text-gray-400 mt-0.5">
                      {new Date(b.createdAt).toLocaleString('zh-CN')} · {formatSize(b.size)} · {Object.keys(b.formats || {}).length} 个客户端
                    </div>
                  </button>
                  <button type="button" className="ios-btn-text" onClick={() => handleExpand(b)}>
                    {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  </button>
                  <button type="button" className="ios-btn-text text-ios-red" onClick={() => handleDelete(b)}>
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
                {expanded && (
                  <div className="px-4 pb-4 space-y-3">
                    {Object.keys(b.formats || {}).map((format) => {
                      const url = `${origin}/api/sub?id=${b.id}&format=${format}`;
                      const qrKey = `${b.id}:${format}`;
                      return (
                        <div key={format} className="rounded-ios-sm border border-black/5 dark:border-white/10 p-3">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-semibold text-sm">{FORMAT_LABELS[format] || format}</span>
                            <button
                              type="button" className="ios-btn-text ml-auto"
                              onClick={() => copyText(url, `${FORMAT_LABELS[format] || format}订阅链接`)}
                            >
                              <Copy className="w-3.5 h-3.5" /> 复制链接
                            </button>
                          </div>
                          <div className="flex items-start gap-3">
                            <p className="text-xs text-gray-500 break-all font-mono flex-1">{url}</p>
                            {qrCodes[qrKey] ? (
                              <img src={qrCodes[qrKey]} alt={`${FORMAT_LABELS[format]}订阅二维码`} className="w-20 h-20 shrink-0 rounded-lg bg-white p-1" />
                            ) : (
                              <div className="w-20 h-20 shrink-0 rounded-lg bg-ios-gray dark:bg-[#2C2C2E] flex items-center justify-center text-gray-400">
                                {qrLoading === qrKey ? <Loader2 className="w-5 h-5 animate-spin" /> : <QrCode className="w-5 h-5" />}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
