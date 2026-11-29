import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { listSubLinks, deleteSubLink, createSubLink, getSubContent, type SubLinkInfo } from '../api';
import { decodeSubscription, encodeSubscription, clashYaml, singboxLinks } from '../utils/fission';
import { useToast } from './Toast';
import { useConfirm } from './ConfirmDialog';
import { Link2, Copy, Trash2, RotateCw, ChevronDown, ChevronUp, QrCode, X } from 'lucide-react';

const FORMAT_LABEL: Record<SubLinkInfo['format'], string> = {
    v2ray: 'V2Ray / Shadowrocket',
    clash: 'Clash',
    singbox: 'sing-box',
};

/** 转格式：从一条已存订阅生成其它客户端的订阅。V2Ray / sing-box 存的是链接列表，
 * 能互相转、能转 Clash；Clash 存的是 YAML，转不回链接列表，所以不提供转出。 */
const CONVERT_TARGETS: Record<SubLinkInfo['format'], Array<{ format: 'v2ray' | 'clash' | 'singbox'; label: string }>> = {
    v2ray: [
        { format: 'clash', label: 'Clash' },
        { format: 'singbox', label: 'sing-box' },
    ],
    singbox: [
        { format: 'v2ray', label: 'V2Ray / Shadowrocket' },
        { format: 'clash', label: 'Clash' },
    ],
    clash: [],
};

function formatTime(ts: number): string {
    if (!ts) return '-';
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatSize(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

/** 订阅管理：单独一块，列出所有已生成的订阅链接（KV 里存的快照），能复制、能删除。
 *  每点一次「生成链接」就多一个文件，删一个链接就是删 KV 里那一个 key，链接随即失效。 */
export function SubLinkManager() {
    const { showToast } = useToast();
    const { confirm } = useConfirm();
    const [items, setItems] = useState<SubLinkInfo[]>([]);
    const [loading, setLoading] = useState(false);
    const [deleting, setDeleting] = useState<string | null>(null);
    const [collapsed, setCollapsed] = useState(() => {
        try { return localStorage.getItem('CF_SUB_LIST_COLLAPSED') === '1'; } catch { return false; }
    });
    const [qrTarget, setQrTarget] = useState<SubLinkInfo | null>(null);
    const [qrUrl, setQrUrl] = useState('');
    const [qrErr, setQrErr] = useState('');
    const [converting, setConverting] = useState<string | null>(null);

    /** 转格式：拉回这条订阅的原始内容，解出节点链接，再按目标格式重新渲染、存成一条新订阅。 */
    const handleConvert = async (item: SubLinkInfo, target: 'v2ray' | 'clash' | 'singbox') => {
        const key = `${item.id}:${target}`;
        setConverting(key);
        try {
            const content = await getSubContent(item.id);
            const lines = decodeSubscription(content);
            if (lines.length === 0) {
                showToast('这条订阅里没有可转换的节点', 'error');
                return;
            }
            let rendered = '';
            let note = '';
            if (target === 'clash') {
                const r = clashYaml(lines);
                if (!r.yaml) {
                    showToast('这些节点转不成 Clash 格式（全部不支持）', 'error');
                    return;
                }
                rendered = r.yaml;
                if (r.skipped > 0) note = `，已跳过 ${r.skipped} 条不支持的节点`;
            } else if (target === 'singbox') {
                const r = singboxLinks(lines);
                if (r.links.length === 0) {
                    showToast('这些节点转不成 sing-box 格式（全部不支持）', 'error');
                    return;
                }
                rendered = encodeSubscription(r.links);
                if (r.dropped > 0) note = `，已去掉 ${r.dropped} 条不支持的节点`;
            } else {
                rendered = encodeSubscription(lines);
            }
            await createSubLink(target, rendered);
            showToast(`${FORMAT_LABEL[target]}订阅已生成${note}`, 'success');
            await loadData();
        } catch (e) {
            showToast(`转换失败：${e instanceof Error ? e.message : '未知错误'}`, 'error');
        } finally {
            setConverting(null);
        }
    };

    /** 二维码里放的是这条订阅链接本身（短地址，好扫）；客户端扫码后从链接拉订阅。 */
    const openQr = async (item: SubLinkInfo) => {
        const abs = `${window.location.origin}${item.url}`;
        setQrTarget(item);
        setQrUrl('');
        setQrErr('');
        const levels: Array<'M' | 'L'> = ['M', 'L'];
        for (const level of levels) {
            try {
                const url = await QRCode.toDataURL(abs, { errorCorrectionLevel: level, margin: 1, width: 280 });
                setQrUrl(url);
                return;
            } catch {
                // 换更低的容错级别再试
            }
        }
        setQrErr('二维码生成失败，请直接复制链接。');
    };

    const loadData = async () => {
        setLoading(true);
        try {
            const list = await listSubLinks();
            setItems(list);
        } catch (e) {
            showToast(`加载订阅列表失败：${e instanceof Error ? e.message : '未知错误'}`, 'error');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        void loadData();
        // 裂变那边刚生成一条新链接，管理列表跟着刷新
        const handler = () => { void loadData(); };
        window.addEventListener('cf:sublinks-changed', handler);
        return () => window.removeEventListener('cf:sublinks-changed', handler);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const copyLink = async (url: string) => {
        try {
            await navigator.clipboard.writeText(`${window.location.origin}${url}`);
            showToast('订阅链接已复制', 'success');
        } catch {
            showToast('复制失败，请检查浏览器权限', 'error');
        }
    };

    /** 删除：内容相同的文件是一组，整组一起删（以前 V2Ray 和 Shadowrocket 各存一份时会是 2 个文件）。 */
    const handleDelete = async (item: SubLinkInfo) => {
        const dupNote = item.count > 1 ? `\n这条订阅内容相同的文件有 ${item.count} 个，会一起删除。` : '';
        const ok = await confirm(`确定要删除这条订阅吗？\n${FORMAT_LABEL[item.format]} · ${formatTime(item.createdAt)}${dupNote}\n删掉后这个链接就拉不到了，客户端里已导入的订阅不会自动消失，要在客户端里自己删。`, {
            confirmText: '确定删除',
        });
        if (!ok) return;
        setDeleting(item.id);
        try {
            const ids = item.ids && item.ids.length > 0 ? item.ids : [item.id];
            for (const id of ids) {
                await deleteSubLink(id);
            }
            setItems((prev) => prev.filter((i) => i.id !== item.id));
            showToast('订阅已删除', 'success');
        } catch (e) {
            showToast(`删除失败：${e instanceof Error ? e.message : '未知错误'}，请点刷新看还剩几条`, 'error');
            void loadData();
        } finally {
            setDeleting(null);
        }
    };

    return (
        <div className="bg-white dark:bg-gray-800 shadow-md rounded-lg p-6 mb-8">
            <div className="flex items-center justify-between flex-wrap gap-4 mb-4">
                <div className="flex items-center gap-3">
                    <Link2 className="w-7 h-7 text-green-500" />
                    <h2 className="text-2xl font-semibold text-gray-700 dark:text-gray-200">订阅管理</h2>
                    <span className="px-2.5 py-0.5 bg-green-100 text-green-800 text-sm font-semibold rounded-full dark:bg-green-900 dark:text-green-300">{items.length} 条订阅</span>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={() => void loadData()}
                        disabled={loading}
                        className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-800 bg-blue-100 rounded-full hover:bg-blue-200 dark:bg-blue-900 dark:text-blue-300 dark:hover:bg-blue-800 transition-colors disabled:opacity-50"
                    >
                        <RotateCw className="w-3.5 h-3.5" />
                        <span>{loading ? '加载中…' : '刷新'}</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            const next = !collapsed;
                            setCollapsed(next);
                            try { localStorage.setItem('CF_SUB_LIST_COLLAPSED', next ? '1' : '0'); } catch { /* 忽略 */ }
                        }}
                        className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-gray-600 bg-gray-100 rounded-full hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600 transition-colors"
                        title={collapsed ? '展开订阅列表' : '收起订阅列表'}
                    >
                        {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
                        <span>{collapsed ? '展开' : '收起'}</span>
                    </button>
                </div>
            </div>

            {collapsed ? (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                    {items.length > 0 ? `共 ${items.length} 条订阅` : '暂无已生成的订阅'}
                </p>
            ) : loading && items.length === 0 ? (
                <p className="text-sm text-gray-500 dark:text-gray-400">加载中…</p>
            ) : items.length === 0 ? (
                <p className="text-sm text-gray-500 dark:text-gray-400">暂无已生成的订阅。去上面「裂变订阅」点「生成链接」，生成的链接会出现在这里。</p>
            ) : (
                <div className="border border-gray-200 dark:border-gray-600 rounded-lg divide-y divide-gray-200 dark:divide-gray-700">
                    {items.map((item) => (
                        <div key={item.id} className="px-3 py-2.5">
                            <div className="flex items-center gap-2 flex-wrap">
                                <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-300">
                                    {FORMAT_LABEL[item.format]}
                                </span>
                                {item.count > 1 && (
                                    <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-300" title={`内容相同的文件有 ${item.count} 个，已合并显示，删除时一起删除`}>
                                        已合并 {item.count} 条
                                    </span>
                                )}
                                <span className="text-sm text-gray-700 dark:text-gray-200">{formatTime(item.createdAt)}</span>
                                <span className="text-xs text-gray-400 dark:text-gray-500">{formatSize(item.size)}</span>
                                <span className="flex-1" />
                                <button
                                    type="button"
                                    onClick={() => void openQr(item)}
                                    className="shrink-0 flex items-center px-3 py-1.5 text-xs font-medium text-purple-800 bg-purple-100 rounded-full hover:bg-purple-200 dark:bg-purple-900 dark:text-purple-300 dark:hover:bg-purple-800 transition-colors"
                                >
                                    <QrCode className="w-3.5 h-3.5 mr-1" /> 二维码
                                </button>
                                <button
                                    type="button"
                                    onClick={() => void copyLink(item.url)}
                                    className="shrink-0 flex items-center px-3 py-1.5 text-xs font-medium text-green-800 bg-green-100 rounded-full hover:bg-green-200 dark:bg-green-900 dark:text-green-300 dark:hover:bg-green-800 transition-colors"
                                >
                                    <Copy className="w-3.5 h-3.5 mr-1" /> 复制链接
                                </button>
                                <button
                                    type="button"
                                    onClick={() => void handleDelete(item)}
                                    disabled={deleting === item.id}
                                    className="shrink-0 flex items-center px-3 py-1.5 text-xs font-medium text-red-800 bg-red-100 rounded-full hover:bg-red-200 dark:bg-red-900 dark:text-red-300 dark:hover:bg-red-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    <Trash2 className="w-3.5 h-3.5 mr-1" /> {deleting === item.id ? '删除中…' : '删除'}
                                </button>
                            </div>
                            <p className="font-mono text-xs text-gray-400 dark:text-gray-500 truncate mt-1" title={`${window.location.origin}${item.url}`}>
                                {window.location.origin}{item.url}
                            </p>
                            {CONVERT_TARGETS[item.format].length > 0 ? (
                                <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                                    <span className="text-xs text-gray-400 dark:text-gray-500">转格式：</span>
                                    {CONVERT_TARGETS[item.format].map((t) => (
                                        <button
                                            key={t.format}
                                            type="button"
                                            onClick={() => void handleConvert(item, t.format)}
                                            disabled={converting === `${item.id}:${t.format}`}
                                            className="shrink-0 flex items-center px-2.5 py-1 text-xs font-medium text-blue-800 bg-blue-100 rounded-full hover:bg-blue-200 dark:bg-blue-900 dark:text-blue-300 dark:hover:bg-blue-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                                        >
                                            {converting === `${item.id}:${t.format}` ? '生成中…' : `生成${t.label}`}
                                        </button>
                                    ))}
                                </div>
                            ) : (
                                <p className="text-xs text-gray-400 dark:text-gray-500 mt-1.5">Clash 存的是 YAML，转不回其它格式；要其它格式请从 V2Ray / sing-box 那条转。</p>
                            )}
                        </div>
                    ))}
                </div>
            )}
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-3">
                每点一次「生成链接」就存一个文件；内容相同的订阅（比如以前 V2Ray 和 Shadowrocket 各存的一份）只显示一条，删的时候整组一起删。V2Ray / Shadowrocket 共用一条，Clash、sing-box 各存各的。删掉后这个链接就拉不到了，客户端里已导入的订阅不会自动消失，要在客户端里自己删。每条订阅下面可以「转格式」，从这条直接生成其它客户端的订阅，不用重新裂变。
            </p>
            {qrTarget && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
                    onClick={() => setQrTarget(null)}
                >
                    <div
                        className="bg-white dark:bg-gray-800 rounded-lg shadow-xl p-6 w-full max-w-sm"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between mb-4">
                            <h3 className="text-lg font-semibold text-gray-700 dark:text-gray-200">
                                {FORMAT_LABEL[qrTarget.format]} 订阅二维码 · {formatTime(qrTarget.createdAt)}
                            </h3>
                            <button
                                type="button"
                                onClick={() => setQrTarget(null)}
                                className="p-1 rounded-md text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
                                aria-label="关闭"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>
                        {qrUrl ? (
                            <>
                                <img src={qrUrl} alt="订阅二维码" className="w-[280px] h-[280px] mx-auto rounded-md bg-white" />
                                <p className="text-xs text-gray-500 dark:text-gray-400 text-center mt-4">打开客户端扫码导入订阅</p>
                            </>
                        ) : qrErr ? (
                            <p className="text-sm text-red-600 dark:text-red-400 text-center py-10">{qrErr}</p>
                        ) : (
                            <p className="text-sm text-gray-500 dark:text-gray-400 text-center py-10">正在生成二维码…</p>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
