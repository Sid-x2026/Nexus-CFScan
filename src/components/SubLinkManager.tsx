import { useEffect, useState } from 'react';
import { listSubLinks, deleteSubLink, type SubLinkInfo } from '../api';
import { useToast } from './Toast';
import { useConfirm } from './ConfirmDialog';
import { Link2, Copy, Trash2, RotateCw, ChevronDown, ChevronUp } from 'lucide-react';

const FORMAT_LABEL: Record<SubLinkInfo['format'], string> = {
    v2ray: 'V2Ray',
    clash: 'Clash',
    singbox: 'sing-box',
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

    const handleDelete = async (item: SubLinkInfo) => {
        const ok = await confirm(`确定要删除这条订阅吗？\n${FORMAT_LABEL[item.format]} · ${formatTime(item.createdAt)}\n删掉后这个链接就拉不到了，客户端里已导入的订阅不会自动消失，要在客户端里自己删。`, {
            confirmText: '确定删除',
        });
        if (!ok) return;
        setDeleting(item.id);
        try {
            await deleteSubLink(item.id);
            setItems((prev) => prev.filter((i) => i.id !== item.id));
            showToast('订阅已删除', 'success');
        } catch (e) {
            showToast(`删除失败：${e instanceof Error ? e.message : '未知错误'}`, 'error');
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
                                <span className="text-sm text-gray-700 dark:text-gray-200">{formatTime(item.createdAt)}</span>
                                <span className="text-xs text-gray-400 dark:text-gray-500">{formatSize(item.size)}</span>
                                <span className="flex-1" />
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
                        </div>
                    ))}
                </div>
            )}
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-3">
                每点一次「生成链接」就存一个文件，删一个链接就是删那一个文件；V2Ray、Shadowrocket、Clash、sing-box 各存各的，四个都要删就各删一次。删掉后这个链接就拉不到了，客户端里已导入的订阅不会自动消失，要在客户端里自己删。
            </p>
        </div>
    );
}
