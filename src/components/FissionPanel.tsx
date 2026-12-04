// Nexus-CFScan v2 裂变
// 勾 IP → 选原生节点模板 → 生成 → 直接出 4 个客户端的订阅链接 + 二维码。
// 原生节点单独保存（可自定义命名），存浏览器本地（localStorage），不进 KV（含有节点凭证）。

import { useMemo, useState } from 'react';
import {
  X, Split, Copy, Download, Plus, Trash2, Loader2, QrCode,
} from 'lucide-react';
import QRCode from 'qrcode';
import {
  fissionLinks, parseCustomAddrs, encodeSubscription, clashYaml, singboxLinks,
  linkRemark, parseLink, type FissionAddr,
} from '../utils/fission';
import { createSubBundle, type SubBundle } from '../api';
import { type PoolItem } from '../utils/pool';
import type { ToastFn } from './Discover';

const NATIVE_NODES_KEY = 'CFSCAN_V2_NATIVE_NODES';
const MAX_FISSION_LINKS = 200;

export interface NativeNode {
  id: string;
  name: string;
  link: string;
}

function loadNativeNodes(): NativeNode[] {
  try {
    const raw = localStorage.getItem(NATIVE_NODES_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveNativeNodes(nodes: NativeNode[]): void {
  try {
    localStorage.setItem(NATIVE_NODES_KEY, JSON.stringify(nodes));
  } catch {
    // 忽略存储失败
  }
}

interface FissionPanelProps {
  checked: Map<string, PoolItem>;
  onClose: () => void;
  onCreated: () => void;
  toast: ToastFn;
}

interface SubRow {
  key: string;
  label: string;
  desc: string;
  url: string;
  content: string;
  file: string;
}

export function FissionPanel({ checked, onClose, onCreated, toast }: FissionPanelProps) {
  const [source, setSource] = useState<'checked' | 'custom'>(checked.size > 0 ? 'checked' : 'custom');
  const [customText, setCustomText] = useState('');
  const [prefix, setPrefix] = useState('裂变');
  const [mode, setMode] = useState<'one' | 'all' | 'round'>('one');
  const [subName, setSubName] = useState('');
  const [nativeNodes, setNativeNodes] = useState<NativeNode[]>(() => loadNativeNodes());
  const [selectedNativeIds, setSelectedNativeIds] = useState<Set<string>>(
    () => new Set(loadNativeNodes().map((n) => n.id)),
  );
  const [addLink, setAddLink] = useState('');
  const [addName, setAddName] = useState('');
  const [generating, setGenerating] = useState(false);
  const [result, setResult] = useState<{ bundle: SubBundle; rows: SubRow[]; nodeCount: number } | null>(null);
  const [qrCodes, setQrCodes] = useState<Record<string, string>>({});

  const checkedItems = useMemo(
    () => Array.from(checked.values()).sort((a, b) => b.rating - a.rating),
    [checked],
  );

  const customParsed = useMemo(
    () => (source === 'custom' ? parseCustomAddrs(customText) : { addrs: [], invalid: [], truncated: false }),
    [source, customText],
  );

  const defaultSubName = `${prefix.trim() || '裂变'}-${new Date().toISOString().slice(0, 10)}`;

  const handleAddNative = () => {
    const link = addLink.trim();
    if (!link) { toast('请先粘贴一条节点链接', 'error'); return; }
    const parsed = parseLink(link);
    if (!parsed) { toast('节点链接解析失败，请检查格式', 'error'); return; }
    const name = addName.trim() || linkRemark(link) || `${parsed.scheme} @ ${parsed.addr}`;
    const node: NativeNode = { id: `${Date.now()}`, name, link };
    const next = [...nativeNodes, node];
    setNativeNodes(next);
    saveNativeNodes(next);
    setSelectedNativeIds((prev) => new Set([...prev, node.id]));
    setAddLink('');
    setAddName('');
    toast(`已保存原生节点「${name}」`, 'success');
  };

  const handleDeleteNative = (id: string) => {
    const next = nativeNodes.filter((n) => n.id !== id);
    setNativeNodes(next);
    saveNativeNodes(next);
    setSelectedNativeIds((prev) => {
      const s = new Set(prev);
      s.delete(id);
      return s;
    });
  };

  const handleGenerate = async () => {
    const templates = nativeNodes.filter((n) => selectedNativeIds.has(n.id));
    if (!templates.length) {
      toast('请先添加并勾选原生节点模板', 'error');
      return;
    }
    let addrs: FissionAddr[] = [];
    if (source === 'checked') {
      if (!checkedItems.length) { toast('请先在优选池里勾选要裂变的 IP', 'error'); return; }
      addrs = checkedItems.map((it) => ({
        addr: `${it.ip}:${it.port}`,
        region: it.country,
      }));
    } else {
      if (customParsed.invalid.length) {
        toast(`粘贴的地址格式不对：${customParsed.invalid.slice(0, 3).join('、')}，请改成每行一个 IP 或域名`, 'error');
        return;
      }
      if (!customParsed.addrs.length) { toast('请先在粘贴框里填优选 IP 或域名', 'error'); return; }
      addrs = customParsed.addrs;
    }
    const argoCount = templates.length;
    if (mode === 'all' && argoCount * addrs.length > MAX_FISSION_LINKS) {
      toast(`裂变后会超过 ${MAX_FISSION_LINKS} 条节点，请减少地址或改用「每协议 1 个 IP」`, 'error');
      return;
    }
    if (mode === 'round' && Math.max(addrs.length, argoCount) > MAX_FISSION_LINKS) {
      toast(`裂变后会超过 ${MAX_FISSION_LINKS} 条节点，请减少地址`, 'error');
      return;
    }
    setGenerating(true);
    try {
      const r = fissionLinks(templates.map((t) => t.link), addrs, mode, prefix.trim() || '裂变');
      if (!r.links.length) { toast('裂变结果为空', 'error'); return; }
      const clash = clashYaml(r.links);
      const sb = singboxLinks(r.links);
      const v2rayContent = encodeSubscription(r.links);
      const singboxContent = encodeSubscription(sb.links);
      const formats: Record<string, string> = {
        v2ray: v2rayContent,
        clash: clash.yaml,
        'sing-box': singboxContent,
        shadowrocket: v2rayContent,
      };
      const name = subName.trim() || defaultSubName;
      const bundle = await createSubBundle(name, formats);
      const origin = window.location.origin;
      const rows: SubRow[] = [
        { key: 'v2ray', label: 'V2Ray', desc: '通用订阅 · V2RayN 等客户端', url: `${origin}/api/sub?id=${bundle.id}&format=v2ray`, content: v2rayContent, file: `${name}-v2ray.txt` },
        { key: 'clash', label: 'Clash', desc: `YAML · Mihomo${clash.skipped > 0 ? `，已跳过 ${clash.skipped} 条不支持的节点` : ''}`, url: `${origin}/api/sub?id=${bundle.id}&format=clash`, content: clash.yaml, file: `${name}-clash.yaml` },
        { key: 'sing-box', label: 'sing-box', desc: sb.dropped > 0 ? `已去掉 ${sb.dropped} 条不支持的节点（xhttp、VLESS 加密层）` : 'vless 链接 base64，与 V2Ray 同格式', url: `${origin}/api/sub?id=${bundle.id}&format=sing-box`, content: singboxContent, file: `${name}-singbox.txt` },
        { key: 'shadowrocket', label: 'Shadowrocket', desc: 'iOS 小火箭，与 V2Ray 同一份内容', url: `${origin}/api/sub?id=${bundle.id}&format=shadowrocket`, content: v2rayContent, file: `${name}-shadowrocket.txt` },
      ];
      setResult({ bundle, rows, nodeCount: r.links.length });
      // 二维码直出
      const qrs: Record<string, string> = {};
      for (const row of rows) {
        try {
          qrs[row.key] = await QRCode.toDataURL(row.url, { errorCorrectionLevel: 'M', margin: 1, width: 200 });
        } catch {
          // 单个二维码失败不影响其它
        }
      }
      setQrCodes(qrs);
      onCreated();
      toast(`裂变完成：${r.argoCount} 个模板 × ${r.addrCount} 个地址，共 ${r.links.length} 条节点`, 'success');
    } catch (e) {
      toast(`生成订阅失败：${e instanceof Error ? e.message : '未知错误'}`, 'error');
    } finally {
      setGenerating(false);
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

  const downloadFile = (row: SubRow) => {
    const blob = new Blob([row.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = row.file;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto" onClick={onClose}>
      <div
        className="ios-card w-full max-w-2xl my-8 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 mb-4">
          <div className="w-9 h-9 rounded-2xl bg-ios-blue/10 flex items-center justify-center shrink-0">
            <Split className="w-5 h-5 text-ios-blue" />
          </div>
          <h2 className="font-bold text-base flex-1">裂变订阅</h2>
          <button type="button" className="ios-btn-text" onClick={onClose}>
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 地址来源 */}
        <div className="ios-segmented w-full mb-3">
          <button type="button" aria-pressed={source === 'checked'} onClick={() => setSource('checked')} className="flex-1">
            已选 IP（{checkedItems.length} 个）
          </button>
          <button type="button" aria-pressed={source === 'custom'} onClick={() => setSource('custom')} className="flex-1">
            粘贴 IP
          </button>
        </div>
        {source === 'checked' && (
          <p className="text-xs text-gray-500 mb-3">
            {checkedItems.length
              ? `将用这 ${checkedItems.length} 个 IP 裂变（按评级从高到低）。想换 IP 时关掉本面板回池子重新勾选。`
              : '池子里还没勾选 IP。关掉本面板，先在优选池里勾几个 IP 再来。'}
          </p>
        )}
        {source === 'custom' && (
          <div className="mb-3">
            <textarea
              value={customText}
              onChange={(e) => setCustomText(e.target.value)}
              rows={4}
              placeholder={'1.2.3.4\n1.2.3.5:2053\n# 注释会自动去掉'}
              className="ios-input resize-y font-mono text-xs"
            />
            <p className="text-xs text-gray-400 mt-1">
              每行一个 IP 或域名，可带端口；粘贴 TXT 导出格式时 # 后面的注释自动去掉。
              {customParsed.truncated && '（超过 200 个，只取前 200 个）'}
              {customParsed.invalid.length > 0 && <span className="text-ios-red"> 有 {customParsed.invalid.length} 行格式不对</span>}
            </p>
          </div>
        )}

        {/* 原生节点模板 */}
        <h3 className="text-xs font-semibold text-gray-500 tracking-wide mb-2">原生节点模板（勾选参与裂变）</h3>
        {nativeNodes.length === 0 && (
          <p className="text-xs text-gray-400 mb-3">还没有原生节点。粘贴一条节点链接，起个名字保存下来（只存浏览器本地，不进服务器）。</p>
        )}
        <div className="space-y-2 mb-3">
          {nativeNodes.map((n) => (
            <label key={n.id} className="flex items-center gap-2 rounded-ios-sm bg-ios-gray dark:bg-[#2C2C2E] px-3 py-2 cursor-pointer">
              <input
                type="checkbox"
                checked={selectedNativeIds.has(n.id)}
                onChange={(e) => {
                  const s = new Set(selectedNativeIds);
                  if (e.target.checked) s.add(n.id);
                  else s.delete(n.id);
                  setSelectedNativeIds(s);
                }}
                className="w-4 h-4 accent-[#007AFF]"
              />
              <span className="text-sm flex-1 truncate">{n.name}</span>
              <button
                type="button" className="ios-btn-text text-ios-red"
                onClick={(e) => { e.preventDefault(); handleDeleteNative(n.id); }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </label>
          ))}
        </div>
        <div className="flex gap-2 mb-4">
          <input
            value={addLink}
            onChange={(e) => setAddLink(e.target.value)}
            placeholder="粘贴一条节点链接（如 vless://…）"
            className="ios-input-sm flex-1"
          />
          <input
            value={addName}
            onChange={(e) => setAddName(e.target.value)}
            placeholder="名字（可空）"
            className="ios-input-sm w-28"
          />
          <button type="button" className="ios-btn-gray" onClick={handleAddNative}>
            <Plus className="w-4 h-4" /> 保存
          </button>
        </div>

        {/* 模式 / 前缀 / 订阅名 */}
        <div className="space-y-3 mb-4">
          <div className="flex items-center gap-3">
            <span className="text-sm w-16 shrink-0">模式</span>
            <div className="ios-segmented">
              <button type="button" aria-pressed={mode === 'one'} onClick={() => setMode('one')}>每协议 1 个 IP</button>
              <button type="button" aria-pressed={mode === 'all'} onClick={() => setMode('all')}>每协议全部 IP</button>
              <button type="button" aria-pressed={mode === 'round'} onClick={() => setMode('round')}>轮流分配</button>
            </div>
            <span className="text-xs text-gray-400">{mode === 'round' ? '轮流：每个 IP 只出一条节点，协议按顺序轮流；上限 200 条' : '全部模式上限 200 条节点'}</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-sm w-16 shrink-0">前缀</span>
            <input value={prefix} onChange={(e) => setPrefix(e.target.value)} className="ios-input-sm flex-1" />
          </div>
          <div className="flex items-center gap-3">
            <span className="text-sm w-16 shrink-0">订阅名</span>
            <input
              value={subName} onChange={(e) => setSubName(e.target.value)}
              placeholder={defaultSubName}
              className="ios-input-sm flex-1"
            />
          </div>
          <p className="text-xs text-gray-400">节点命名：前缀|地区|协议|ALPN（如 裂变|日本|VLESS XHTTP|H3；没有 ALPN 就不显示最后一段）。地区按每个 IP 的机房自动写，没有机房信息写「未知」。</p>
        </div>

        <button
          type="button" className="ios-btn-primary w-full py-3"
          onClick={handleGenerate}
          disabled={generating}
        >
          {generating ? <><Loader2 className="w-4 h-4 animate-spin" /> 生成中…</> : <><Split className="w-4 h-4" /> 生成订阅</>}
        </button>

        {/* 生成结果：4 个客户端 */}
        {result && (
          <div className="mt-5 space-y-3">
            <div className="rounded-ios-sm bg-ios-green/10 px-4 py-2.5 text-sm text-[#1f9d43]">
              已生成订阅「{result.bundle.name}」，共 {result.nodeCount} 条节点。可在下面「订阅」列表里查看、删除。
            </div>
            {result.rows.map((row) => (
              <div key={row.key} className="rounded-ios-sm border border-black/5 dark:border-white/10 p-4">
                <div className="flex items-center gap-2 mb-1">
                  <span className="font-semibold text-sm">{row.label}</span>
                  <span className="text-xs text-gray-400 flex-1">{row.desc}</span>
                  <button type="button" className="ios-btn-text" onClick={() => copyText(row.url, `${row.label}订阅链接`)}>
                    <Copy className="w-3.5 h-3.5" /> 复制链接
                  </button>
                  <button type="button" className="ios-btn-text" onClick={() => downloadFile(row)}>
                    <Download className="w-3.5 h-3.5" /> 下载
                  </button>
                </div>
                <div className="flex items-start gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-xs text-gray-500 break-all font-mono">{row.url}</p>
                  </div>
                  {qrCodes[row.key] ? (
                    <img src={qrCodes[row.key]} alt={`${row.label}订阅二维码`} className="w-24 h-24 shrink-0 rounded-lg bg-white p-1" />
                  ) : (
                    <div className="w-24 h-24 shrink-0 rounded-lg bg-ios-gray dark:bg-[#2C2C2E] flex items-center justify-center text-gray-400">
                      <QrCode className="w-6 h-6" />
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
