import { useState, useEffect, useRef } from 'react';
import { Globe, Save, Upload, ChevronDown, ChevronUp } from 'lucide-react';
import { useToast } from './Toast';
import { getThirdPartySources, saveThirdPartySources } from '../api';
import { parseDirectEntries } from '../utils/scanner';

const LINE_HEIGHT = 24;
const THIRD_DIRECT_KEY = 'THIRD_PARTY_DIRECT_ENTRIES';

/** 一行是不是链接源：http:// 或 https:// 开头 */
const isUrlLine = (line: string) => /^https?:\/\//i.test(line.trim());

/** 把合并输入框的内容拆成两份：链接源（存后端）与直接条目（存浏览器本地） */
function splitCombined(text: string): { urls: string[]; direct: string[] } {
    const urls: string[] = [];
    const direct: string[] = [];
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (isUrlLine(line)) urls.push(line);
        else direct.push(line);
    }
    return { urls, direct };
}

export function ThirdPartySource() {
    // 合并输入框：一行一个，URL 当链接源、IP/域名当直接条目，自动分辨；
    // 保存时拆开存：链接源走后端，条目存浏览器本地；打开时再合起来显示。
    const [combinedText, setCombinedText] = useState('');
    const [loading, setLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [scrollTop, setScrollTop] = useState(0);
    const taRef = useRef<HTMLTextAreaElement>(null);
    // 自定义源平时基本不动，默认收起来省地方；点一下展开，状态记在浏览器里
    const [collapsed, setCollapsed] = useState(() => {
        try { return localStorage.getItem('CF_THIRD_PARTY_COLLAPSED') !== '0'; } catch { return true; }
    });
    const fileRef = useRef<HTMLInputElement>(null);
    const { showToast } = useToast();

    useEffect(() => {
        const loadSources = async () => {
            setLoading(true);
            try {
                const data = await getThirdPartySources();
                const backendLines = Array.isArray(data) ? data : [];
                let localDirect = '';
                try { localDirect = localStorage.getItem(THIRD_DIRECT_KEY) || ''; } catch { /* 忽略 */ }
                // 合起来显示，去重（后端列表里可能已有和本地相同的直接条目）
                const seen = new Set<string>();
                const merged: string[] = [];
                for (const line of [...backendLines, ...localDirect.split('\n')]) {
                    const t = line.trim();
                    if (!t || seen.has(t)) continue;
                    seen.add(t);
                    merged.push(t);
                }
                setCombinedText(merged.join('\n'));
            } catch (error) {
                console.error('Failed to load third-party sources:', error);
            } finally {
                setLoading(false);
            }
        };
        loadSources();
    }, []);

    const handleSave = async () => {
        if (loading) return;
        setIsSaving(true);
        try {
            const { urls, direct } = splitCombined(combinedText);
            await saveThirdPartySources(urls);
            try { localStorage.setItem(THIRD_DIRECT_KEY, direct.join('\n')); } catch { /* 忽略 */ }
            showToast(`已保存：链接源 ${urls.length} 条 · 直接条目 ${direct.length} 条`, 'success');
        } catch (error) {
            console.error('Failed to save third-party sources:', error);
            showToast('保存失败', 'error');
        } finally {
            setIsSaving(false);
        }
    };

    // 行数 = 内容行数（至少 1 行，保证空内容也有一行阴影）
    const lineCount = Math.max(combinedText.split('\n').length, 1);
    const { urls: urlList, direct: directLines } = splitCombined(combinedText);
    const directCount = parseDirectEntries(directLines.join('\n')).length;

    const handleUploadFile = async (file: File | undefined) => {
        if (!file) return;
        try {
            const text = await file.text();
            const merged = [combinedText, text].filter(Boolean).join('\n');
            setCombinedText(merged);
            showToast(`已导入文件 ${file.name}，点保存后生效`, 'success');
        } catch {
            showToast('读取文件失败', 'error');
        }
    };

    return (
        <div className="bg-white dark:bg-gray-800 shadow-md rounded-lg p-6 mb-8">
            <div className="flex items-center justify-between gap-4 mb-4">
                <div className="flex items-center gap-3">
                    <Globe className="w-7 h-7 text-indigo-500" />
                    <h2 className="text-2xl font-semibold text-gray-700 dark:text-gray-200">自定义 IP 源</h2>
                </div>
                <div className="flex items-center gap-2">
                    <input
                        ref={fileRef}
                        type="file"
                        accept=".txt,.csv"
                        className="hidden"
                        onChange={(e) => { void handleUploadFile(e.target.files?.[0]); e.target.value = ''; }}
                    />
                    <button
                        onClick={() => fileRef.current?.click()}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-indigo-600 bg-indigo-100 rounded-full hover:bg-indigo-200 dark:bg-indigo-900/50 dark:text-indigo-300 dark:hover:bg-indigo-800/50 transition-colors"
                    >
                        <Upload className="w-3.5 h-3.5" />
                        本地上传 txt / csv
                    </button>
                    <button
                        onClick={handleSave}
                        disabled={isSaving || loading}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-indigo-600 bg-indigo-100 rounded-full hover:bg-indigo-200 dark:bg-indigo-900/50 dark:text-indigo-300 dark:hover:bg-indigo-800/50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        <Save className="w-3.5 h-3.5" />
                        {isSaving ? '保存中...' : '保存'}
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            const next = !collapsed;
                            setCollapsed(next);
                            try { localStorage.setItem('CF_THIRD_PARTY_COLLAPSED', next ? '1' : '0'); } catch { /* 忽略 */ }
                        }}
                        className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-gray-600 bg-gray-100 rounded-full hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600 transition-colors"
                        title={collapsed ? '展开自定义源' : '收起自定义源'}
                    >
                        {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
                        <span>{collapsed ? '展开' : '收起'}</span>
                    </button>
                </div>
            </div>
            {collapsed ? (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                    链接源 {urlList.length} 条 · 直接条目 {directCount} 条
                </p>
            ) : (
                <>
            <div className="line-editor flex rounded-md border dark:border-gray-600 overflow-hidden font-mono text-sm" style={{ height: 10 * LINE_HEIGHT + 8 }}>
                <div
                    className="gutter flex-none select-none text-right text-gray-400 dark:text-gray-500 bg-gray-50 dark:bg-gray-900/40 border-r dark:border-gray-600 pb-2 px-2 overflow-hidden"
                    aria-hidden
                >
                    <div style={{ transform: `translateY(${-scrollTop}px)` }}>
                        {Array.from({ length: lineCount }, (_, i) => (
                            <div key={i} style={{ height: LINE_HEIGHT, lineHeight: `${LINE_HEIGHT}px` }}>
                                {i + 1}
                            </div>
                        ))}
                    </div>
                </div>
                <div className="editor-area relative flex-1 overflow-hidden">
                    <div
                        className="line-shades absolute pointer-events-none"
                        aria-hidden
                        style={{ top: 0, left: 0, right: 0, bottom: 0, transform: `translateY(${-scrollTop}px)` }}
                    >
                        {Array.from({ length: lineCount }, (_, i) => (
                            <div
                                key={i}
                                className="shade-line"
                                style={{
                                    height: LINE_HEIGHT,
                                    background: i % 2 === 0 ? 'rgba(99,102,241,0.06)' : 'transparent',
                                }}
                            />
                        ))}
                    </div>
                    <textarea
                        ref={taRef}
                        value={combinedText}
                        onChange={(e) => setCombinedText(e.target.value)}
                        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
                        placeholder={'一行一个，链接和 IP 可以混着贴，自动分辨：\nhttps://api.example.com/ips\n104.16.12.34\n104.16.12.34:8443\nsaas.example.com'}
                        className="relative w-full h-full pb-2 pl-3 pr-3 border-0 bg-transparent dark:text-white focus:ring-2 focus:ring-indigo-500 outline-none resize-none overflow-auto transition-colors"
                        style={{ lineHeight: `${LINE_HEIGHT}px` }}
                        disabled={loading || isSaving}
                    />
                </div>
            </div>
            <p className="text-xs text-gray-400 dark:text-gray-500 mt-2">链接（http 开头）走后端拉取，IP / 域名当直接条目，保存时自动分开存，扫描时合起来扫。本地上传的文件内容也会追加到这里，点保存后生效。</p>
                </>
            )}
        </div>
    );
}
