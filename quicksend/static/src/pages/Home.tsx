import React, { useState, useEffect, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  Upload,
  File,
  Download,
  Trash2,
  Lock,
  Unlock,
  Copy,
  Share2,
  Wifi,
  CheckCircle,
  Shield,
  Zap,
  HelpCircle,
  ExternalLink,
  Smartphone,
  HardDrive,
  Settings,
  FolderOpen,
  X,
  LogOut,
  User,
  QrCode,
  Play,
  Eye,
  Music,
  FileText,
  Code,
  Archive,
  FileSpreadsheet,
  FileType,
  Search,
  LogIn,
  ChevronRight,
  ChevronDown,
  Plus,
  Folder,
  EyeOff,
  AlertCircle,
  Info,
  Pencil,
  Pin,
  PinOff
} from 'lucide-react';
import { QRCodeCanvas } from 'qrcode.react';
import { renderAsync } from 'docx-preview';
import * as XLSX from 'xlsx';
import Papa from 'papaparse';
import { FileItem, IpResponse, TextItem, GroupItem } from '../../types';
import { useTranslation } from 'react-i18next';
import { initTCB, recordInstall, recordDailyActive, recordFileStats } from '../utils/tcb';
import { Globe } from 'lucide-react';
import JSZip from 'jszip';

// --- Utility Functions ---

// 把原生层 LocalOnlyHotspot 的失败原因翻译成可读提示
const explainHotspotFallback = (state: string): string => {
  const code = String(state || '').replace(/^fallback:?/, '');
  let msg = '开启失败，请在系统设置中手动开启热点';
  if (code.includes('no_channel')) msg = '开启失败：热点信道被占用，请先关闭 Wi-Fi 再试';
  else if (code.includes('incompatible_mode')) msg = '开启失败：当前模式不支持热点（如投屏中）';
  else if (code.includes('tethering_disallowed')) msg = '开启失败：系统禁止开启热点';
  else if (code.includes('timeout')) msg = '开启失败：系统 12 秒无响应，请手动开启热点';
  else if (code.includes('retry_failed')) msg = '开启失败：重试仍被系统拒绝';
  else if (code.includes('permission_needed')) msg = '开启失败：缺少热点权限';
  if (code.includes('wifi_on')) msg += '（Wi-Fi 已连接）';
  return msg;
};

const formatSize = (bytes: number): string => {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

// --- 分片上传（4MB/片，3 并发，失败重试，断点续传）---
const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
const UPLOAD_CHUNK_CONCURRENCY = 3;
const UPLOAD_FILE_CONCURRENCY = 2;
const UPLOAD_MAX_RETRY = 3;

type UploadTask = {
  id: string;
  name: string;
  size: number;
  loaded: number;
  status: 'waiting' | 'uploading' | 'done' | 'error';
  message?: string;
};

// 由「文件名 + 大小 + 修改时间」算稳定 id，刷新页面后仍能识别同一文件并续传
const makeUploadId = (file: File): string => {
  const raw = `${file.name}|${file.size}|${file.lastModified}`;
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 = ((h1 ^ c) * 16777619) >>> 0;
    h2 = ((h2 * 33) ^ c) >>> 0;
  }
  return `u${h1.toString(36)}${h2.toString(36)}${file.size.toString(36)}`;
};

const putChunk = (
  uploadId: string,
  index: number,
  blob: Blob,
  onProgress: (loaded: number) => void
): Promise<void> => {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append('upload_id', uploadId);
    fd.append('index', String(index));
    fd.append('chunk', blob, 'chunk');
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload/chunk', true);
    xhr.timeout = 180000;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`分片 ${index} 失败(HTTP ${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error(`分片 ${index} 网络错误`));
    xhr.ontimeout = () => reject(new Error(`分片 ${index} 超时`));
    xhr.send(fd);
  });
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type UploadFileOptions = {
  uploader: string;
  password?: string;
  groupId: string;
  onProgress: (loaded: number) => void;
};

// 单文件分片上传：先查已收到的分片，只补传缺失部分
const uploadFileChunked = async (file: File, opts: UploadFileOptions): Promise<void> => {
  const uploadId = makeUploadId(file);
  const initRes = await fetch('/api/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_id: uploadId, filename: file.name, size: file.size }),
  });
  if (!initRes.ok) throw new Error('初始化上传失败');
  const init = await initRes.json();
  const received: number[] = Array.isArray(init.received) ? init.received : [];

  const totalChunks = Math.max(1, Math.ceil(file.size / UPLOAD_CHUNK_SIZE));
  const receivedSet = new Set(received);
  const chunkLoaded: number[] = new Array(totalChunks).fill(0);
  const chunkSizeOf = (idx: number) => Math.min(UPLOAD_CHUNK_SIZE, file.size - idx * UPLOAD_CHUNK_SIZE);
  receivedSet.forEach(idx => {
    if (idx >= 0 && idx < totalChunks) chunkLoaded[idx] = chunkSizeOf(idx);
  });
  const report = () => opts.onProgress(chunkLoaded.reduce((a, b) => a + b, 0));
  report();

  const pending: number[] = [];
  for (let i = 0; i < totalChunks; i++) {
    if (!receivedSet.has(i)) pending.push(i);
  }

  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const idx = pending[cursor++];
      const start = idx * UPLOAD_CHUNK_SIZE;
      const blob = file.slice(start, Math.min(start + UPLOAD_CHUNK_SIZE, file.size));
      let attempt = 0;
      for (;;) {
        try {
          await putChunk(uploadId, idx, blob, (loaded) => {
            chunkLoaded[idx] = Math.min(loaded, chunkSizeOf(idx));
            report();
          });
          chunkLoaded[idx] = chunkSizeOf(idx);
          report();
          break;
        } catch (err) {
          attempt += 1;
          chunkLoaded[idx] = 0;
          report();
          if (attempt >= UPLOAD_MAX_RETRY) throw err;
          await delay(1000 * attempt);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CHUNK_CONCURRENCY, pending.length) }, worker));

  const doneRes = await fetch('/api/upload/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      upload_id: uploadId,
      filename: file.name,
      size: file.size,
      uploader: opts.uploader,
      password: opts.password || '',
      group_id: opts.groupId,
    }),
  });
  if (!doneRes.ok) {
    const body = await doneRes.json().catch(() => ({} as any));
    throw new Error(body?.error || '合并分片失败');
  }
};

const formatDate = (timestamp: number): string => {
  const date = new Date(timestamp * 1000);
  const now = new Date();
  const diff = now.getTime() - date.getTime();

  // If less than 24 hours
  if (diff < 24 * 60 * 60 * 1000 && now.getDate() === date.getDate()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }

  return date.toLocaleDateString('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
};

const safeCopyText = async (text: string): Promise<boolean> => {
  try {
    if ((navigator as any).clipboard && typeof (navigator as any).clipboard.writeText === 'function') {
      await (navigator as any).clipboard.writeText(text);
      return true;
    }
  } catch { }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) return true;
  } catch { }
  try {
    window.prompt('复制到剪贴板失败，请手动复制：', text);
  } catch { }
  return false;
};

// --- Tree Helpers ---

interface GroupTreeItem extends GroupItem {
  childrenNodes: GroupTreeItem[];
  depth: number;
}

const buildGroupTree = (groups: GroupItem[]): GroupTreeItem[] => {
  const map = new Map<string, GroupTreeItem>();
  
  // Initialize map
  groups.forEach(g => {
    map.set(g.id, { ...g, childrenNodes: [], depth: 0 });
  });
  
  // Ensure root exists
  if (!map.has('root')) {
    map.set('root', { id: 'root', name: 'root', childrenNodes: [], depth: 0 });
  }
  
  // Build tree
  groups.forEach(g => {
    if (g.id === 'root') return; 
    const node = map.get(g.id)!;
    const parentId = g.parent_id || 'root';
    if (map.has(parentId)) {
        map.get(parentId)!.childrenNodes.push(node);
    } else {
        map.get('root')!.childrenNodes.push(node);
    }
  });

  // Sort children (pinned first)
  map.forEach(node => {
    node.childrenNodes.sort((a, b) => {
       if (a.is_pinned && !b.is_pinned) return -1;
       if (!a.is_pinned && b.is_pinned) return 1;
       return 0;
    });
  });

  // Calculate depth
  const setDepth = (node: GroupTreeItem, d: number) => {
    node.depth = d;
    node.childrenNodes.forEach(c => setDepth(c, d + 1));
  };
  
  const rootNode = map.get('root')!;
  setDepth(rootNode, 0);
  
  return [rootNode];
};

const flattenTree = (nodes: GroupTreeItem[]): GroupTreeItem[] => {
    let result: GroupTreeItem[] = [];
    nodes.forEach(node => {
        result.push(node);
        if (node.childrenNodes.length > 0) {
            result = result.concat(flattenTree(node.childrenNodes));
        }
    });
    return result;
};

const Toast = ({ message, type = 'info', onClose }: { message: string, type?: 'info' | 'error' | 'success', onClose: () => void }) => {
  useEffect(() => {
    const timer = setTimeout(onClose, 3000);
    return () => clearTimeout(timer);
  }, [onClose]);

  if (!message) return null;

  return createPortal(
    <div className="fixed top-8 left-1/2 -translate-x-1/2 z-[10000] animate-fade-in-down">
      <div className={`px-4 py-2 rounded-lg shadow-lg text-sm font-medium flex items-center gap-2 ${
        type === 'error' ? 'bg-red-50 text-red-600 border border-red-100' :
        type === 'success' ? 'bg-green-50 text-green-600 border border-green-100' :
        'bg-slate-800 text-white'
      }`}>
        {type === 'error' ? <AlertCircle size={16} /> :
         type === 'success' ? <CheckCircle size={16} /> :
         <Info size={16} />}
        <span>{message}</span>
      </div>
    </div>,
    document.body
  );
};

const GroupNode = ({
  node,
  files,
  expandedState,
  onToggle,
  isHost,
  dragOverId,
  onDragOver,
  onDragLeave,
  onDrop,
  onHide,
  onDeleteGroup,
  onEditGroup,
  onPinGroup,
  fileCardProps
}: any) => {
  const isRoot = node.id === 'root';
  const isExpanded = expandedState[node.id];
  const groupFiles = files.filter((f: FileItem) => (f.group_id || 'root') === node.id);
  // Always hide header for root, effectively making it "default expanded" and invisible container
  const hideHeader = isRoot;

  return (
    <div 
      className={`rounded-lg ${hideHeader ? '' : 'border border-slate-100 bg-white mb-2'} transition-all overflow-hidden`}
      onDragOver={(e) => { e.preventDefault(); onDragOver(node.id); }}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(node.id, e)}
    >
       {!hideHeader && (
          <div 
            className="group/header flex items-center justify-between px-3 py-2 select-none hover:bg-slate-50/50 transition-colors"
            style={{ paddingLeft: `${node.depth * 16 + 12}px` }}
          >
             <div className="flex items-center gap-2 overflow-hidden">
                <button 
                  onClick={(e) => { e.stopPropagation(); onToggle(node.id); }}
                  className="p-0.5 text-slate-400 hover:text-slate-600 rounded transition-colors"
                >
                   {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
                
                <div className="flex items-center gap-1.5 min-w-0">
                   <Folder size={16} className={`shrink-0 ${dragOverId === node.id ? 'text-indigo-500 fill-indigo-50' : 'text-indigo-400'}`} />
                   <span className={`text-sm font-medium truncate ${dragOverId === node.id ? 'text-indigo-700' : 'text-slate-800'}`}>
                     {node.name || '分组'}
                   </span>
                   {node.is_pinned && <Pin size={12} className="text-amber-500 rotate-45" fill="currentColor" />}
                </div>

                {isHost && !isRoot && (
                   <div className="flex items-center gap-1 ml-2 opacity-0 group-hover/header:opacity-100 transition-opacity">
                      <button 
                        onClick={(e) => { e.stopPropagation(); onEditGroup(node); }}
                        className="p-1 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded transition-colors"
                        title="编辑"
                      >
                         <Pencil size={14} />
                      </button>
                      <button 
                        onClick={(e) => { e.stopPropagation(); onPinGroup(node.id, !node.is_pinned); }}
                        className={`p-1 rounded hover:bg-slate-100 ${node.is_pinned ? 'text-amber-500' : 'text-slate-400 hover:text-slate-600'}`}
                        title={node.is_pinned ? "取消置顶" : "置顶"}
                      >
                         {node.is_pinned ? <PinOff size={14} /> : <Pin size={14} />}
                      </button>
                      <button 
                        onClick={(e) => { e.stopPropagation(); onHide(node.id, !node.hidden); }}
                        className={`p-1 rounded hover:bg-slate-100 ${node.hidden ? 'text-slate-400' : 'text-slate-400 hover:text-slate-600'}`}
                        title={node.hidden ? "显示" : "隐藏"}
                      >
                         {node.hidden ? <Eye size={14} /> : <EyeOff size={14} />}
                      </button>
                      <button 
                        onClick={(e) => { e.stopPropagation(); onDeleteGroup(node.id); }}
                        className="p-1 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition-colors"
                        title="删除"
                      >
                         <Trash2 size={14} />
                      </button>
                   </div>
                )}
             </div>
          </div>
       )}
       
       {(isExpanded || hideHeader) && (
          <div className="flex flex-col gap-2 pb-1">
             {node.childrenNodes.map((child: GroupTreeItem) => (
                <GroupNode 
                   key={child.id} 
                   node={child} 
                   files={files} 
                   expandedState={expandedState}
                   onToggle={onToggle}
                   isHost={isHost}
                   dragOverId={dragOverId}
                   onDragOver={onDragOver}
                   onDragLeave={onDragLeave}
                   onDrop={onDrop}
                   onHide={onHide}
                   onDeleteGroup={onDeleteGroup}
                   onEditGroup={onEditGroup}
                   onPinGroup={onPinGroup}
                   fileCardProps={fileCardProps}
                />
             ))}

             {groupFiles.map((file: FileItem) => (
                <div key={file.name} style={{ paddingLeft: hideHeader ? 0 : `${(node.depth + 1) * 20}px`, paddingRight: hideHeader ? 0 : '12px' }}>
                   <FileCard file={file} {...fileCardProps} />
                </div>
             ))}
          </div>
       )}
    </div>
  );
};

const GroupTree = ({ nodes, ...props }: any) => {
  return (
    <div className="flex flex-col gap-2">
      {nodes.map((node: GroupTreeItem) => (
        <GroupNode key={node.id} node={node} {...props} />
      ))}
    </div>
  );
};

// --- Components ---

const SectionHeader = ({ icon: Icon, title }: { icon: any, title: string }) => (
  <div className="flex items-center gap-2 mb-3 px-1">
    <Icon size={14} className="text-slate-500" />
    <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wider">{title}</h3>
  </div>
);

const AuthModal = ({
  isOpen,
  onClose,
  onLoginSuccess
}: {
  isOpen: boolean;
  onClose: () => void;
  onLoginSuccess: (token: string, username: string) => void;
}) => {
  const [username, setUsername] = useState(localStorage.getItem('last_username') || '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setError('');
      // If username is empty, try to load from storage again
      if (!username) setUsername(localStorage.getItem('last_username') || '');
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password.trim()) {
      setError('请输入用户名和密码');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/user/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), password: password.trim() })
      });
      const data = await res.json();
      if (res.ok) {
        onLoginSuccess(data.token, data.username);
        onClose();
        setPassword(''); // Clear password on success
      } else {
        setError(data.message || '验证失败');
      }
    } catch (err) {
      setError('网络错误');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20 backdrop-blur-sm p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-xs overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
          <h3 className="font-bold text-slate-900">登录 / 注册</h3>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-600 rounded-full hover:bg-slate-200/50 transition-colors">
            <X size={20} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">本机名称</label>
            <input
              type="text"
              value={username}
              onChange={e => setUsername(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none transition-all"
              placeholder="输入名称"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">访问密码</label>
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none transition-all"
              placeholder="设置或验证密码"
            />
          </div>
          {error && <p className="text-xs text-red-500">{error}</p>}
          <button
            type="submit"
            disabled={loading}
            className="w-full py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-sm font-medium shadow-sm transition-all disabled:opacity-50"
          >
            {loading ? '处理中...' : '登录 / 注册'}
          </button>
        </form>
      </div>
    </div>
  );
};

const QrCodeModal = ({
  isOpen,
  onClose,
  url
}: {
  isOpen: boolean;
  onClose: () => void;
  url: string | null;
}) => {
  if (!isOpen || !url) return null;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-sm animate-fade-in">
      <div 
        className="relative bg-white rounded-2xl shadow-2xl p-8 flex flex-col items-center max-w-sm w-full mx-4 animate-scale-in"
        onClick={(e) => e.stopPropagation()}
      >
        <button 
          onClick={onClose} 
          className="absolute right-4 top-4 p-2 text-slate-400 hover:text-slate-600 rounded-full hover:bg-slate-100 transition-colors"
        >
          <X size={24} />
        </button>
        
        <h3 className="text-xl font-bold text-slate-900 mb-6">扫码连接</h3>
        
        <div className="bg-white p-2 rounded-xl border border-slate-100 shadow-inner mb-6">
          <QRCodeCanvas
            id="qr-code-canvas"
            key={url}
            value={url}
            size={240}
            level={"H"}
            includeMargin={true}
          />
        </div>
        
        <div className="w-full bg-slate-50 border border-slate-200 rounded-lg p-3 text-center">
          <p className="text-sm font-mono text-slate-600 break-all select-all">
            {url}
          </p>
        </div>
        
        <p className="text-slate-400 mt-4 text-xs text-center">
          请使用手机相机或扫码应用扫描上方二维码
        </p>
      </div>
      
      {/* Click outside to close */}
      <div className="absolute inset-0 -z-10" onClick={onClose} />
    </div>,
    document.body
  );
};

// Wi-Fi 二维码（WIFI:T:WPA;S:..;P:..;;）特殊字符转义
const escapeWifiQr = (s: string) => String(s || '').replace(/([\\;,":])/g, '\\$1');

// 热点二维码：① 扫码加入热点 ② 扫码打开传输页面
const HotspotQrModal = ({
  isOpen,
  onClose,
  ssid,
  password,
  url
}: {
  isOpen: boolean;
  onClose: () => void;
  ssid: string;
  password: string;
  url: string;
}) => {
  if (!isOpen) return null;
  const wifiValue = ssid ? `WIFI:T:WPA;S:${escapeWifiQr(ssid)};P:${escapeWifiQr(password)};;` : '';

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-sm animate-fade-in">
      <div
        className="relative bg-white rounded-2xl shadow-2xl p-6 flex flex-col items-center max-w-sm w-full mx-4 max-h-[90vh] overflow-y-auto animate-scale-in"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={onClose}
          className="absolute right-3 top-3 p-2 text-slate-400 hover:text-slate-600 rounded-full hover:bg-slate-100 transition-colors"
        >
          <X size={22} />
        </button>

        <h3 className="text-lg font-bold text-slate-900 mb-1">连接热点</h3>
        <p className="text-[11px] text-slate-400 mb-4">先扫码加入热点，再扫码打开页面</p>

        <div className="w-full flex flex-col items-center gap-2">
          <span className="text-xs font-semibold text-slate-600">① 扫码加入热点</span>
          {wifiValue ? (
            <div className="bg-white p-2 rounded-xl border border-slate-100 shadow-inner">
              <QRCodeCanvas key={wifiValue} value={wifiValue} size={180} level="M" includeMargin />
            </div>
          ) : (
            <span className="text-xs text-slate-400">热点名称/密码不完整</span>
          )}
          <span className="text-[11px] text-slate-500 font-mono break-all text-center">
            {ssid || '（未知热点）'}{password ? ` / ${password}` : ''}
          </span>
        </div>

        {url && (
          <div className="w-full flex flex-col items-center gap-2 mt-4 pt-4 border-t border-slate-100">
            <span className="text-xs font-semibold text-slate-600">② 扫码打开页面</span>
            <div className="bg-white p-2 rounded-xl border border-slate-100 shadow-inner">
              <QRCodeCanvas key={url} value={url} size={180} level="M" includeMargin />
            </div>
            <span className="text-[11px] text-slate-500 font-mono break-all text-center">{url}</span>
          </div>
        )}

        <p className="text-slate-400 mt-4 text-[11px] text-center">
          用手机相机扫码即可加入热点（iOS 11+ / Android 10+）
        </p>
      </div>

      <div className="absolute inset-0 -z-10" onClick={onClose} />
    </div>,
    document.body
  );
};

// 弹窗打开时登记一个返回键处理函数；原生返回键会调用栈顶的函数
const useBackHandler = (active: boolean, onBack: () => void) => {
  useEffect(() => {
    if (!active) return;
    const w = window as any;
    w.__qsBackStack = w.__qsBackStack || [];
    w.__qsBackStack.push(onBack);
    return () => {
      const stack: Array<() => void> = w.__qsBackStack || [];
      const index = stack.lastIndexOf(onBack);
      if (index >= 0) stack.splice(index, 1);
    };
  }, [active, onBack]);
};

const UserProfileCard = ({
  ipAddress,
  username,
  isLoggedIn,
  onLogin,
  onLogout,
  isHost,
  onOpenSettings,
  version,
  build,
  accessKey,
  shareUrl,
  onRefreshIp
}: {
  ipAddress: string | null,
  username: string,
  isLoggedIn: boolean,
  onLogin: () => void,
  onLogout: () => void,
  isHost?: boolean,
  onOpenSettings?: () => void,
  version?: string,
  build?: string,
  accessKey?: string,
  shareUrl?: string,
  onRefreshIp?: () => void
}) => {
  const [copied, setCopied] = useState(false);
  const [showQrCode, setShowQrCode] = useState(false);
  const [showHotspotQr, setShowHotspotQr] = useState(false);

  useBackHandler(showQrCode, () => setShowQrCode(false));
  useBackHandler(showHotspotQr, () => setShowHotspotQr(false));

  // === Hotspot state ===
  const [hotspotStatus, setHotspotStatus] = useState<'idle' | 'starting' | 'running' | 'stopped' | 'failed' | 'redirect'>('idle');
  const [hotspotIp, setHotspotIp] = useState<string>('');
  const [hotspotSsid, setHotspotSsid] = useState<string>('');
  const [hotspotPassword, setHotspotPassword] = useState<string>('');
  const [hotspotError, setHotspotError] = useState<string>('');
  const [hotspotNeedPerm, setHotspotNeedPerm] = useState<string>('');

  // Register __quicksend JS bridge on mount
  useEffect(() => {
    const anyWindow = window as any;
    if (!anyWindow.__quicksend) {
      anyWindow.__quicksend = {
        onHotspotResult: (data: any) => {
          if (data?.error) { setHotspotStatus('failed'); setHotspotError(data.error); }
          else if (data?.need_permission) { setHotspotNeedPerm(data.need_permission); }
          else if (data?.perm_action === 'granted') { setHotspotNeedPerm(''); setHotspotError(''); }
          else if (data?.perm_action === 'denied') { setHotspotError('权限被拒绝，无法开启热点'); }
          else if (data?.redirect) { setHotspotStatus('redirect'); setHotspotError('请在系统设置中手动开启热点'); }
          else {
            setHotspotStatus(data?.status?.startsWith('ok') || data?.status?.startsWith('starting') ?
              (data?.status === 'starting' ? 'starting' : 'running') : 'idle');
            if (data?.ip) setHotspotIp(data.ip);
          }
        },
        onHotspotState: (data: any) => {
          if (data?.state === 'started') {
            setHotspotStatus('running');
            setHotspotIp(data?.ip || '');
            setHotspotSsid(data?.ssid || '');
            setHotspotPassword(data?.password || '');
            onRefreshIp?.();
          }
          else if (data?.state === 'stopped' || data?.state === 'idle') {
            setHotspotStatus('idle');
            setHotspotSsid('');
            setHotspotPassword('');
            setHotspotIp('');
            onRefreshIp?.();
          }
          else if (data?.state === 'starting') { setHotspotStatus('starting'); }
          else if (data?.state?.startsWith('failed')) { setHotspotStatus('failed'); setHotspotError(data.state); }
          // fallback: LocalOnlyHotspot 不支持/失败 → 展示具体原因（Java 层会弹框引导）
          else if (data?.state?.startsWith('fallback')) {
            setHotspotStatus('failed');
            setHotspotError(explainHotspotFallback(data.state));
          }
        },
        // 网络切换（流量 <-> Wi-Fi）后原生层会通知，重新拉取本机地址
        onNetworkChange: () => {
          onRefreshIp?.();
        }
      };
    }

    // 页面刷新后向原生层要一次热点状态，恢复卡片（仅在 APK WebView 里执行）
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      const inWebView = typeof (window as any).__QUICKSEND_BUILD__ === 'number';
      if (inWebView) {
        clearInterval(timer);
        window.location.href = 'quicksend://hotspot?action=status';
      } else if (tries >= 6) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // 热点可能被系统快捷开关关闭，运行时定时同步状态与地址
  useEffect(() => {
    if (hotspotStatus !== 'running') return;
    const timer = setInterval(() => {
      window.location.href = 'quicksend://hotspot?action=status';
    }, 3000);
    return () => clearInterval(timer);
  }, [hotspotStatus]);

  const startHotspot = () => {
    setHotspotError('');
    setHotspotNeedPerm('');
    setHotspotStatus('starting');
    window.location.href = 'quicksend://hotspot?action=start';
  };

  const stopHotspot = () => {
    setHotspotStatus('idle');
    setHotspotSsid('');
    setHotspotPassword('');
    setHotspotIp('');
    window.location.href = 'quicksend://hotspot?action=stop';
  };

  const requestHotspotPermission = () => {
    if (!hotspotNeedPerm) return;
    setHotspotNeedPerm('');
    window.location.href = `quicksend://request-permission?name=${hotspotNeedPerm}`;
  };

  // 热点开启时，顶部地址优先显示热点地址（其它设备连热点后要用这个地址）
  const hotspotUrl = hotspotIp ? `http://${hotspotIp}:5000` : '';
  const displayAddress = hotspotStatus === 'running' && hotspotUrl ? hotspotUrl : ipAddress;

  // 二维码带上访问码，扫码即可直接进入，无需再手输
  // 服务端会把访问码注入首页（window.__QS_KEY__），接口没返回 access_key 时作为兜底
  const effectiveAccessKey = accessKey || (window as any).__QS_KEY__ || '';
  const withAccessKey = (u: string) => {
    if (!u || !effectiveAccessKey) return u;
    return `${u}${u.includes('?') ? '&' : '?'}k=${effectiveAccessKey}`;
  };

  const handleCopy = () => {
    if (displayAddress) {
      safeCopyText(displayAddress).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      });
    }
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <QrCodeModal
        isOpen={showQrCode}
        onClose={() => setShowQrCode(false)}
        url={shareUrl || withAccessKey(displayAddress)}
      />
      <HotspotQrModal
        isOpen={showHotspotQr}
        onClose={() => setShowHotspotQr(false)}
        ssid={hotspotSsid}
        password={hotspotPassword}
        url={withAccessKey(hotspotUrl)}
      />
      <div className="p-4 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
            <Zap size={16} fill="currentColor" className="text-yellow-400" />
          </div>
          <div className="flex flex-col">
            <span className="font-bold text-slate-900 leading-tight">QuickSend</span>
            <span className="text-[10px] text-slate-400 leading-tight">
              v{version || '—'}
              {(() => {
                const injected = (typeof window !== 'undefined') ? (window as any).__QUICKSEND_BUILD__ : null;
                if (injected) return ` · APK-${injected}`;
                if (build) return ` · APK-${build}`;
                return '';
              })()}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {isHost && (
            <button
              onClick={onOpenSettings}
              className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-md transition-colors"
              title="设置"
            >
              <Settings size={16} />
            </button>
          )}
          <div className="flex items-center gap-1.5 px-2 py-1 bg-white border border-slate-200 rounded-md">
            <div className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse"></div>
            <span className="text-[10px] font-medium text-slate-600">Online</span>
          </div>
        </div>
      </div>

      <div className="p-4 space-y-5">
        <div>
          <label className="text-xs font-medium text-slate-500 mb-1.5 block">本机身份</label>
          <div className="flex items-center gap-2">
            <div className="relative flex-1 group">
              <div className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm text-slate-900 flex items-center justify-between">
                <span className={!username ? "text-slate-400" : ""}>{username || '未登录'}</span>
                {isLoggedIn && <span className="text-[10px] bg-green-100 text-green-600 px-1.5 py-0.5 rounded font-medium">已登录</span>}
              </div>
              <User className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
            </div>
            {isLoggedIn ? (
               <button
                onClick={onLogout}
                className="p-2 bg-slate-100 hover:bg-red-50 text-slate-600 hover:text-red-600 rounded-lg transition-colors border border-slate-200 hover:border-red-200"
                title="退出登录"
               >
                 <LogOut size={16} />
               </button>
            ) : (
              <button
                onClick={onLogin}
                className="px-3 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-medium shadow-sm transition-all whitespace-nowrap"
              >
                登录
              </button>
            )}
          </div>
        </div>

        <div>
          <label className="text-xs font-medium text-slate-500 mb-1.5 block">局域网连接地址</label>
          <div
            onClick={handleCopy}
            className="cursor-pointer flex items-center justify-between p-2.5 bg-slate-900 hover:bg-slate-800 rounded-lg transition-all active:scale-[0.99] group/ip"
          >
            <div className="flex items-center gap-3 min-w-0 overflow-hidden">
              <Wifi size={16} className={copied ? "text-green-400 shrink-0" : "text-slate-400 shrink-0"} />
              <div className="relative overflow-hidden">
                <code className="text-sm font-mono font-medium text-slate-100 whitespace-nowrap truncate group-hover/ip:overflow-visible group-hover/ip:text-clip transition-all duration-300">
                  <span className="group-hover/ip:animate-[marquee_5s_linear_infinite] inline-block">
                    {displayAddress === '' ? '未连接局域网，请连接 Wi-Fi 或开启热点' : (displayAddress || '获取中...')}
                  </span>
                </code>
              </div>
            </div>
            <div className="shrink-0 ml-2 flex items-center gap-2">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (!displayAddress) {
                    alert('当前没有局域网地址，请连接 Wi-Fi 或开启热点');
                    return;
                  }
                  setShowQrCode(true);
                }}
                className="p-1.5 text-slate-400 hover:text-white transition-colors rounded-md hover:bg-slate-700"
                title="展示二维码"
              >
                <QrCode size={16} />
              </button>
              {copied ? <CheckCircle size={16} className="text-green-400" /> : <Copy size={16} className="text-slate-400" />}
            </div>
          </div>
          <p className="text-[10px] text-slate-400 mt-2 leading-relaxed">
            {hotspotStatus === 'running'
              ? '已切换为热点地址：其他设备连上本机热点后，用此地址访问。'
              : '在同一 Wi-Fi 下的设备浏览器中输入此地址即可互传文件。'}
          </p>
          {effectiveAccessKey && (
            <div className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-500">
              <span>访问码</span>
              <span className="font-mono font-semibold tracking-[0.18em] text-slate-800">{effectiveAccessKey}</span>
              <span className="text-slate-400">其它设备访问需输入，扫码可自动带上</span>
            </div>
          )}
          <style>{`
            @keyframes marquee {
              0% { transform: translateX(0); }
              100% { transform: translateX(-100%); }
            }
          `}</style>
        </div>

        {/* === 热点模式（仅服务器端）=== */}
        {isHost && (
          <div className="pt-2 border-t border-slate-100">
            <label className="text-xs font-medium text-slate-500 mb-1.5 block">无 Wi-Fi 模式</label>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {hotspotStatus === 'running' ? (
                  <>
                    <div className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse"></div>
                    <span className="text-[11px] font-medium text-green-600 truncate max-w-[160px]">
                      热点开启{hotspotSsid ? ` · ${hotspotSsid}` : ''}
                    </span>
                  </>
                ) : hotspotStatus === 'starting' ? (
                  <>
                    <div className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></div>
                    <span className="text-[11px] font-medium text-amber-600">正在开启…</span>
                  </>
                ) : hotspotStatus === 'failed' || hotspotStatus === 'redirect' ? (
                  <>
                    <div className="w-1.5 h-1.5 rounded-full bg-red-500"></div>
                    <span className="text-[11px] font-medium text-red-600 truncate max-w-[160px]">{hotspotError}</span>
                  </>
                ) : (
                  <>
                    <div className="w-1.5 h-1.5 rounded-full bg-slate-300"></div>
                    <span className="text-[11px] font-medium text-slate-500">热点未开启</span>
                  </>
                )}
              </div>
              {hotspotStatus === 'running' || hotspotStatus === 'starting' ? (
                <button
                  onClick={stopHotspot}
                  className="px-3 py-1.5 text-[11px] font-medium bg-red-50 hover:bg-red-100 text-red-600 rounded-md transition-colors border border-red-200"
                >
                  关闭热点
                </button>
              ) : hotspotNeedPerm ? (
                <button
                  onClick={requestHotspotPermission}
                  className="px-3 py-1.5 text-[11px] font-medium bg-amber-50 hover:bg-amber-100 text-amber-600 rounded-md transition-colors border border-amber-200"
                >
                  授予权限
                </button>
              ) : (
                <button
                  onClick={startHotspot}
                  className="px-3 py-1.5 text-[11px] font-medium bg-indigo-50 hover:bg-indigo-100 text-indigo-600 rounded-md transition-colors border border-indigo-200"
                >
                  <Wifi size={12} className="inline -mt-0.5 mr-1" />
                  一键开热点
                </button>
              )}
            </div>
            {(hotspotStatus === 'running') && (
              <div className="text-[10px] text-slate-400 mt-1.5 leading-relaxed space-y-0.5">
                {(hotspotSsid || hotspotPassword) && (
                  <p>
                    热点名称 <code className="font-mono text-slate-600">{hotspotSsid || '（未知）'}</code>
                    {hotspotPassword ? <> · 密码 <code className="font-mono text-slate-600">{hotspotPassword}</code></> : null}
                  </p>
                )}
                <p>
                  {hotspotIp
                    ? <>其他设备连上该热点 → 浏览器打开 <code className="font-mono">http://{hotspotIp}:5000</code></>
                    : '正在获取热点地址…'}
                </p>
                {hotspotSsid && (
                  <button
                    onClick={() => setShowHotspotQr(true)}
                    className="mt-1 inline-flex items-center gap-1 text-[10px] font-medium text-indigo-600 hover:text-indigo-700"
                  >
                    <QrCode size={11} />
                    显示连接二维码（扫码加入热点）
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

const UploadCard = ({ onUpload, onShareText = () => { }, isUploading, progress, tasks = [], isLoggedIn, onLoginRequired, groups, selectedGroupId, onChangeGroup }: { onUpload: (files: FileList | File[], password?: string, groupId?: string) => void, onShareText?: (content: string, password?: string) => void, isUploading: boolean, progress: number, tasks?: UploadTask[], isLoggedIn: boolean, onLoginRequired: () => void, groups: GroupItem[], selectedGroupId: string, onChangeGroup: (id: string) => void }) => {
  const [mode, setMode] = useState<'file' | 'text'>('file');
  const [isDragOver, setIsDragOver] = useState(false);
  const [password, setPassword] = useState('');
  const [textContent, setTextContent] = useState('');
  const [isZipping, setIsZipping] = useState(false);
  const [zipPercent, setZipPercent] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);
  const [groupId, setGroupId] = useState<string>(selectedGroupId || 'root');
  useEffect(() => { setGroupId(selectedGroupId || 'root'); }, [selectedGroupId]);

  // 在浏览器内把一批文件打成 zip（不压缩，只打包）再走分片上传
  const packAndUpload = async (items: Array<{ file: File; path: string }>, rootName: string) => {
    if (!items.length) {
      alert('文件夹是空的');
      return;
    }
    const totalSize = items.reduce((sum, it) => sum + it.file.size, 0);
    if (totalSize > 1.5 * 1024 * 1024 * 1024) {
      alert('文件夹大于 1.5GB，打包会占用大量内存，建议先在电脑上压缩成 zip 再上传');
      return;
    }
    setIsZipping(true);
    setZipPercent(0);
    try {
      const zip = new JSZip();
      items.forEach(it => zip.file(it.path, it.file));
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (meta) => {
        setZipPercent(meta.percent);
      });
      const zipFile = new window.File([blob], `${rootName || 'folder'}.zip`, { type: 'application/zip', lastModified: Date.now() });
      onUpload([zipFile], password, groupId);
    } catch (err: any) {
      alert('打包失败：' + (err?.message || '未知错误'));
    } finally {
      setIsZipping(false);
      setZipPercent(0);
    }
  };

  // 递归遍历拖入的目录（readEntries 每次最多返回 100 项，需要循环读完）
  const collectEntryFiles = async (entry: any, prefix: string, out: Array<{ file: File; path: string }>) => {
    if (!entry) return;
    if (entry.isFile) {
      const file: File = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, path: prefix + file.name });
      return;
    }
    if (!entry.isDirectory) return;
    const reader = entry.createReader();
    const readBatch = () => new Promise<any[]>((resolve, reject) => reader.readEntries(resolve, reject));
    let batch = await readBatch();
    while (batch.length) {
      for (const child of batch) {
        await collectEntryFiles(child, `${prefix}${entry.name}/`, out);
      }
      batch = await readBatch();
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    if (mode !== 'file' || isUploading || isZipping) return;
    const dt = e.dataTransfer;
    const entries = Array.from(dt.items || [])
      .map((it: any) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
      .filter(Boolean);
    const hasDir = entries.some((en: any) => en.isDirectory);
    if (hasDir) {
      const collected: Array<{ file: File; path: string }> = [];
      try {
        for (const entry of entries) await collectEntryFiles(entry, '', collected);
      } catch (err: any) {
        alert('读取拖入的文件夹失败：' + (err?.message || '未知错误'));
        return;
      }
      if (!collected.length) {
        alert('拖入的文件夹里没有文件');
        return;
      }
      const rootName = entries[0]?.name || 'folder';
      await packAndUpload(collected, rootName);
      return;
    }
    if (dt.files && dt.files.length > 0) {
      onUpload(dt.files, password, groupId);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onUpload(e.target.files, password, groupId);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  // 选择文件夹 → 浏览器内打成 zip 再走分片上传
  const handleDirSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files || []);
    if (dirInputRef.current) dirInputRef.current.value = '';
    if (!picked.length) return;
    const items = picked.map(f => ({ file: f, path: (f as any).webkitRelativePath || f.name }));
    const rootName = (((picked[0] as any).webkitRelativePath || '').split('/')[0]) || 'folder';
    await packAndUpload(items, rootName);
  };

  const shareText = () => {
    const content = textContent.trim();
    if (!content) return;
    onShareText(content, password);
    setTextContent('');
  };

  const handlePasswordChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      if (!isLoggedIn) {
          onLoginRequired();
          return;
      }
      setPassword(e.target.value);
  }

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-1">
      <div className="flex items-center gap-2 px-3 pt-3">
        <button onClick={() => setMode('file')} className={`px-2 py-1 rounded text-xs font-medium ${mode === 'file' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}`}>文件</button>
        <button onClick={() => setMode('text')} className={`px-2 py-1 rounded text-xs font-medium ${mode === 'text' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}`}>文字</button>
      </div>
      <div
        className={`relative flex flex-col items-center justify-center w-full rounded-lg transition-all duration-200 overflow-hidden mt-2 ${isUploading && mode === 'file'
          ? 'bg-slate-50 border border-slate-200 py-8'
          : isDragOver && mode === 'file'
            ? 'bg-blue-50 border-2 border-dashed border-blue-400 py-8'
            : 'bg-slate-50 border border-dashed border-slate-300 hover:border-slate-400 hover:bg-slate-100 py-6'
          }`}
        onDragOver={(e) => { e.preventDefault(); mode === 'file' && !isUploading && setIsDragOver(true); }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={handleDrop}
      >
        {mode === 'file' ? (
          (isUploading || tasks.length > 0) ? (
            <div className="w-full px-5 flex flex-col animate-fade-in">
              <div className="flex items-center justify-between mb-2">
                <p className="text-sm font-semibold text-slate-800">{isUploading ? '正在传输...' : '传输结束'}</p>
                <span className="text-xs font-mono text-slate-400">{Math.round(progress)}%</span>
              </div>
              <div className="w-full h-1.5 bg-slate-200 rounded-full overflow-hidden">
                <div
                  className="h-full bg-slate-900 transition-all duration-300 ease-out rounded-full"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <div className="w-full mt-3 max-h-44 overflow-y-auto space-y-2">
                {tasks.map(t => {
                  const pct = t.size ? Math.min(100, (t.loaded / t.size) * 100) : 100;
                  return (
                    <div key={t.id} className="text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-slate-700">{t.name}</span>
                        <span className={`shrink-0 font-mono ${t.status === 'error' ? 'text-rose-500' : t.status === 'done' ? 'text-emerald-600' : 'text-slate-400'}`}>
                          {t.status === 'done' ? '完成' : t.status === 'error' ? (t.message || '失败') : `${Math.round(pct)}%`}
                        </span>
                      </div>
                      <div className="mt-1 h-1 bg-slate-200 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${t.status === 'error' ? 'bg-rose-400' : t.status === 'done' ? 'bg-emerald-500' : 'bg-slate-800'}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="text-[10px] text-slate-400 mt-2">分片 4MB · 断点续传 · 可同时传多个文件</p>
            </div>
          ) : (
            <div className="flex flex-col items-center text-center w-full px-4">
              <div className={`w-10 h-10 mb-3 rounded-lg flex items-center justify-center transition-colors ${isDragOver ? 'bg-blue-100 text-blue-600' : 'bg-white border border-slate-200 text-slate-600 shadow-sm'}`}>
                <Upload size={20} strokeWidth={1.5} />
              </div>
              <h3 className="text-sm font-semibold text-slate-800">点击或拖拽上传</h3>
              <p className="text-xs text-slate-400 mb-5">支持大文件、断点续传、拖入文件夹自动打包</p>
      <div className="w-full space-y-2">
                <div className="relative">
                  <select
                    value={groupId}
                    onChange={(e) => { setGroupId(e.target.value); onChangeGroup(e.target.value); }}
                    className="w-full pl-3 pr-8 py-2 bg-white rounded-md border border-slate-200 focus:border-slate-400 focus:ring-1 focus:ring-slate-400 outline-none text-xs text-slate-800 appearance-none"
                  >
                    {flattenTree(buildGroupTree(groups)).map(g => (
                      <option key={g.id} value={g.id}>
                        {'\u00A0'.repeat(g.depth * 2) + (g.id === 'root' ? '根目录' : g.name)}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" size={14} />
                </div>
                <div className="relative">
                  <input
                    type="text"
                    placeholder={isLoggedIn ? "设置访问密码 (可选)" : "登录后可设置密码"}
                    value={password}
                    onChange={handlePasswordChange}
                    onClick={() => !isLoggedIn && onLoginRequired()}
                    readOnly={!isLoggedIn}
                    className={`w-full text-center px-3 py-2 bg-white rounded-md border border-slate-200 focus:border-slate-400 focus:ring-1 focus:ring-slate-400 outline-none text-xs text-slate-800 placeholder-slate-400 transition-all ${!isLoggedIn ? 'cursor-pointer bg-slate-50' : ''}`}
                  />
                  {password && <Shield className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-600" size={12} />}
                </div>
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-md text-xs font-semibold shadow-sm transition-all flex items-center justify-center gap-2"
                >
                  选择文件
                </button>
                <button
                  onClick={() => dirInputRef.current?.click()}
                  disabled={isZipping}
                  className="w-full py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-md text-xs font-semibold shadow-sm transition-all flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <Folder size={13} />
                  {isZipping ? `打包中 ${Math.round(zipPercent)}%` : '选择文件夹（自动打包 zip）'}
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleFileSelect}
              />
              <input
                ref={dirInputRef}
                type="file"
                className="hidden"
                onChange={handleDirSelect}
                {...({ webkitdirectory: '', directory: '' } as any)}
              />
            </div>
          )
        ) : (
          <div className="flex flex-col w-full px-4 gap-2">
            <textarea
              value={textContent}
              onChange={(e) => setTextContent(e.target.value)}
              placeholder="输入要分享的文字"
              className="w-full h-28 px-3 py-2 bg-white rounded-md border border-slate-200 focus:border-slate-400 focus:ring-1 focus:ring-slate-400 outline-none text-xs text-slate-800 placeholder-slate-400 transition-all"
            />
            <div className="relative">
              <input
                type="text"
                placeholder={isLoggedIn ? "设置访问密码 (可选)" : "登录后可设置密码"}
                value={password}
                onChange={handlePasswordChange}
                onClick={() => !isLoggedIn && onLoginRequired()}
                readOnly={!isLoggedIn}
                className={`w-full px-3 py-2 bg-white rounded-md border border-slate-200 focus:border-slate-400 focus:ring-1 focus:ring-slate-400 outline-none text-xs text-slate-800 placeholder-slate-400 transition-all ${!isLoggedIn ? 'cursor-pointer bg-slate-50' : ''}`}
              />
              {password && <Shield className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-600" size={12} />}
            </div>
            <button
              onClick={shareText}
              className="w-full py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-md text-xs font-semibold shadow-sm transition-all"
            >
              分享文字
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

const FileCard = ({
  file,
  currentUser,
  onDelete,
  onSetPassword,
  onPreview,
  onSetGroup,
  onDownload,
  onCopyLink,
  groups,
  isHost,
  isLoggedIn
}: {
  file: FileItem;
  currentUser: string;
  onDelete: (name: string) => void;
  onSetPassword: (name: string, isLocked: boolean) => void;
  onPreview: (file: FileItem, password?: string) => void;
  onSetGroup: (name: string) => void;
  onDownload: (file: FileItem) => void;
  onCopyLink: (file: FileItem) => void;
  groups: GroupItem[];
  isHost?: boolean;
  isLoggedIn: boolean;
}) => {
  const { showToast } = useToast();
  // isHost (本机) 始终有权限，不强制要求上传者匹配
  const isOwner = isHost || (isLoggedIn && file.uploader === currentUser);
  
  const handlePreview = () => {
    // We still need password for preview, but we can let App handle it if we pass just the file
    // But onPreview expects (file, password).
    // If we want to remove prompt from here, we should change onPreview signature or handle it in App.
    // Let's assume onPreview in App will handle the prompt if password is missing but required?
    // No, currently onPreview sets state.
    // Let's change onPreview to take just file, and App handles logic?
    // But GroupNode passes onPreview.
    // Let's keep onPreview as is for now, but we might need to lift the prompt.
    // Actually, for consistency, let's just call onPreview(file) and let App decide if it needs to prompt.
    // But onPreview in App currently just sets state.
    // I'll change onPreview to (file: FileItem) => void in props, and update App to handle the rest.
    onPreview(file);
  };

  const handleOpen = async () => {
    try {
      const res = await fetch('/api/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file.name, reveal: true })
      });
      const data = await res.json().catch(() => ({}));
      if (data.message === 'need_native_open' && data.path) {
        // Android 壳拦截：用自定义 scheme 触发 Intent
        const mime = encodeURIComponent(data.mime || '*/*');
        const p = encodeURIComponent(data.path);
        window.location.href = `quicksend://open?path=${p}&mime=${mime}`;
      } else if (res.ok) {
        showToast('已打开', 'success');
      } else {
        showToast('打开失败', 'error');
      }
    } catch (e) {
      showToast('打开失败', 'error');
    }
  };
  
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  const isImage = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext);
  const isVideo = ['mp4', 'webm', 'ogg', 'mov'].includes(ext);
  const isAudio = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(ext);
  const isPdf = ext === 'pdf';
  const isText = ['txt', 'md', 'log', 'js', 'py', 'java', 'xml', 'json', 'css', 'html', 'ts', 'tsx', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'sh', 'bat', 'ini', 'yaml', 'yml', 'sql', 'properties', 'conf'].includes(ext);
  const isZip = ['zip', 'jar'].includes(ext);
  const isOffice = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext);
  const isCsv = ext === 'csv';
  const isBin = ['bin', 'multi', 'dat', 'exe', 'dll', 'so', 'dylib'].includes(ext);
  
  const canPreview = isImage || isVideo || isAudio || isPdf || isText || isZip || isOffice || isCsv || isBin;

  return (
    <div className="group bg-white border border-slate-100 rounded-lg p-3 sm:p-4 hover:border-slate-300 hover:shadow-md transition-all duration-200 flex flex-col sm:flex-row gap-3 sm:items-center justify-between" draggable onDragStart={(e) => { try { e.dataTransfer.setData('application/json', JSON.stringify({ t: 'file', name: file.name })); e.dataTransfer.effectAllowed = 'move'; } catch {} }}>
        <div className="flex items-start gap-3 min-w-0">
        <div 
          className={`w-10 h-10 rounded bg-slate-50 border border-slate-100 text-slate-500 flex items-center justify-center shrink-0 ${canPreview ? 'cursor-pointer hover:bg-slate-100 hover:text-slate-700 transition-colors' : ''}`}
          onClick={canPreview ? handlePreview : undefined}
          title={canPreview ? "点击预览" : ""}
        >
          {isImage ? (
            <span className="text-[10px] font-bold uppercase text-slate-400">IMG</span>
          ) : isVideo ? (
            <Play size={18} strokeWidth={1.5} />
          ) : isAudio ? (
            <Music size={18} strokeWidth={1.5} />
          ) : isText ? (
             <FileText size={18} strokeWidth={1.5} />
          ) : isZip ? (
             <Archive size={18} strokeWidth={1.5} />
          ) : isOffice ? (
             <FileSpreadsheet size={18} strokeWidth={1.5} />
          ) : (
            <File size={18} strokeWidth={1.5} />
          )}
        </div>

          <div className="flex flex-col min-w-0">
            <div className="flex items-center gap-2">
              <h4 className="text-sm font-medium text-slate-900 truncate pr-2 cursor-pointer hover:text-indigo-600 transition-colors" title={file.name} onClick={canPreview ? handlePreview : undefined}>
                {file.name}
              </h4>
              {file.has_password && (
                <Lock size={12} className="text-amber-500 shrink-0" />
              )}
            </div>
          <div className="flex items-center gap-2 text-xs text-slate-500 mt-0.5">
            <span className="font-mono">{formatSize(file.size)}</span>
            <span className="w-0.5 h-0.5 rounded-full bg-slate-300"></span>
            <span>{file.uploader || '访客'}</span>
            <span className="w-0.5 h-0.5 rounded-full bg-slate-300"></span>
            <span>{formatDate(file.mtime)}</span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2 pt-2 sm:pt-0 border-t sm:border-0 border-slate-50 mt-1 sm:mt-0">
        {canPreview && (
          <button
            onClick={handlePreview}
            className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-md text-xs font-medium transition-colors"
          >
            <Eye size={14} />
            <span className="sm:hidden">预览</span>
          </button>
        )}
        
        {isHost ? (
          <button
            onClick={handleOpen}
            className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-600 rounded-md text-xs font-medium transition-colors"
            title="在文件夹中显示"
          >
            <FolderOpen size={14} />
            <span className="sm:hidden">打开</span>
          </button>
        ) : (
          <button
            onClick={() => onDownload(file)}
            className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md text-xs font-medium transition-colors"
          >
            <Download size={14} />
            <span className="sm:hidden">下载</span>
          </button>
        )}

      <div className="flex items-center gap-1">
        <button
          onClick={() => onCopyLink(file)}
          className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-50 rounded-md transition-colors"
          title="复制链接"
        >
          <Copy size={16} />
        </button>

        {isOwner && (
          <>
            <button
              onClick={() => onSetPassword(file.name, !!file.has_password)}
              className={`p-1.5 rounded-md transition-colors ${file.has_password ? 'text-amber-500 hover:bg-amber-50' : 'text-slate-400 hover:text-slate-700 hover:bg-slate-50'}`}
              title="设置密码"
            >
              {file.has_password ? <Shield size={16} /> : <Unlock size={16} />}
            </button>
            <button
              onClick={() => onDelete(file.name)}
              className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md transition-colors"
              title="删除"
            >
              <Trash2 size={16} />
            </button>
          </>
        )}
      </div>
    </div>
  </div>
);
};

const TextCard = ({
  item,
  currentUser,
  onDelete,
  onSetPassword,
  onCopy,
  isLoggedIn
}: {
  item: TextItem;
  currentUser: string;
  onDelete: (id: string) => void;
  onSetPassword: (id: string, isLocked: boolean) => void;
  onCopy: (item: TextItem) => void;
  isLoggedIn: boolean;
}) => {
  const isOwner = isLoggedIn && item.uploader === currentUser;
  const display = item.has_password ? '****' : (item.content || '');

  return (
    <div className="group bg-white border border-slate-100 rounded-lg p-3 sm:p-4 hover:border-slate-300 hover:shadow-md transition-all duration-200 flex flex-col sm:flex-row gap-3 sm:items-center justify-between">
      <div className="flex items-start gap-3 min-w-0">
        <div className="w-10 h-10 rounded bg-slate-50 border border-slate-100 text-slate-500 flex items-center justify-center shrink-0">
          <span className="text-[10px] font-bold uppercase text-slate-400">TXT</span>
        </div>
        <div className="flex flex-col min-w-0">
          <div className="flex items-center gap-2">
            <h4 className="text-sm font-medium text-slate-900 truncate pr-2" title={item.has_password ? '已加密' : (item.content || '')}>
              {display}
            </h4>
            {item.has_password && (
              <Lock size={12} className="text-amber-500 shrink-0" />
            )}
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-500 mt-0.5">
            <span>{item.uploader || '访客'}</span>
            <span className="w-0.5 h-0.5 rounded-full bg-slate-300"></span>
            <span>{formatDate(item.mtime)}</span>
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2 pt-2 sm:pt-0 border-t sm:border-0 border-slate-50 mt-1 sm:mt-0">
        <button
          onClick={() => onCopy(item)}
          className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md text-xs font-medium transition-colors"
        >
          <Copy size={14} />
          <span className="sm:hidden">复制</span>
        </button>
        {isOwner && (
          <div className="flex items-center gap-1">
            <button
              onClick={() => onSetPassword(item.id, !!item.has_password)}
              className={`p-1.5 rounded-md transition-colors ${item.has_password ? 'text-amber-500 hover:bg-amber-50' : 'text-slate-400 hover:text-slate-700 hover:bg-slate-50'}`}
              title="设置密码"
            >
              {item.has_password ? <Shield size={16} /> : <Unlock size={16} />}
            </button>
            <button
              onClick={() => onDelete(item.id)}
              className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md transition-colors"
              title="删除"
            >
              <Trash2 size={16} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

const SettingsModal = ({
  isOpen,
  onClose,
  config,
  onSave,
  onRefreshFiles,
  runMode,
  onSwitchMode
}: {
  isOpen: boolean;
  onClose: () => void;
  config: IpResponse;
  onSave: (newConfig: Partial<IpResponse>) => void;
  onRefreshFiles?: () => void;
  runMode?: string;
  onSwitchMode?: () => void;
}) => {
  const [uploadDir, setUploadDir] = useState(config.upload_dir || '');
  const [mode, setMode] = useState(config.mode || 'share');
  const [allowRemoteGroupCreate, setAllowRemoteGroupCreate] = useState<boolean>(config.allow_remote_group_create ?? true);
  const [useSourceDate, setUseSourceDate] = useState<boolean>(config.use_source_date ?? false);
  const [storage, setStorage] = useState<{ uploads_bytes: number; uploads_files: number; temp_bytes: number; temp_files: number } | null>(null);
  const [cleanBusy, setCleanBusy] = useState('');
  const [cleanMsg, setCleanMsg] = useState('');

  const fmtBytes = (n: number) => {
    if (!n) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = n;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index += 1;
    }
    return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
  };

  const loadStorage = () => {
    fetch('/api/storage')
      .then(res => res.json())
      .then(setStorage)
      .catch(() => {});
  };

  useEffect(() => {
    if (isOpen) {
      loadStorage();
      setCleanMsg('');
    }
  }, [isOpen]);

  const runCleanup = async (target: 'temp' | 'all') => {
    if (target === 'all' && !window.confirm('将删除已上传的全部文件（含文本内容），且无法恢复，确定继续？')) return;
    setCleanBusy(target);
    setCleanMsg('');
    try {
      const res = await fetch('/api/cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || '清理失败');
      setCleanMsg(`已删除 ${data.removed_files} 个文件，释放 ${fmtBytes(data.freed_bytes)}`);
      loadStorage();
      onRefreshFiles?.();
    } catch (e: any) {
      setCleanMsg(e?.message || '清理失败');
    } finally {
      setCleanBusy('');
    }
  };

  useEffect(() => {
    setUploadDir(config.upload_dir || '');
    setMode(config.mode || 'share');
    setAllowRemoteGroupCreate(config.allow_remote_group_create ?? true);
    setUseSourceDate(config.use_source_date ?? false);
  }, [config]);

  if (!isOpen) return null;

  const handleSave = () => {
    onSave({ upload_dir: uploadDir, mode, allow_remote_group_create: allowRemoteGroupCreate, use_source_date: useSourceDate });
    onClose();
  };

  const handleSelectFolder = async () => {
    try {
      const res = await fetch('/api/select-folder', { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        if (data.path) setUploadDir(data.path);
      } else {
        // Ignore cancellation
      }
    } catch (e) {
      console.error(e);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20 backdrop-blur-sm p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[90vh] flex flex-col overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50 shrink-0">
          <h3 className="font-bold text-slate-900">设置</h3>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-600 rounded-full hover:bg-slate-200/50 transition-colors">
            <X size={20} />
          </button>
        </div>
        <div className="p-6 space-y-6 overflow-y-auto flex-1">
          {/* Path */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">文件存储位置</label>
            <div className="relative">
              <input
                type="text"
                value={uploadDir}
                onChange={e => setUploadDir(e.target.value)}
                className="w-full pl-3 pr-10 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm text-slate-900 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none transition-all"
                placeholder="/path/to/uploads"
              />
              <button
                onClick={handleSelectFolder}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
                title="选择文件夹"
              >
                <FolderOpen size={18} />
              </button>
            </div>
            <p className="text-xs text-slate-500 mt-1.5 ml-1">仅本机可修改，修改后新文件将保存至此目录。</p>
          </div>

          {/* Mode */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">传输模式</label>
            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => setMode('share')}
                className={`flex items-center justify-center gap-2 px-4 py-3 rounded-xl border text-sm font-medium transition-all ${mode === 'share'
                    ? 'bg-indigo-50 border-indigo-500 text-indigo-700 ring-1 ring-indigo-500'
                    : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50'
                  }`}
              >
                <HardDrive size={18} />
                共享中心
              </button>
              <button
                onClick={() => setMode('oneway')}
                className={`flex items-center justify-center gap-2 px-4 py-3 rounded-xl border text-sm font-medium transition-all ${mode === 'oneway'
                    ? 'bg-indigo-50 border-indigo-500 text-indigo-700 ring-1 ring-indigo-500'
                    : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50'
                  }`}
              >
                <Upload size={18} />
                单向传输
              </button>
            </div>
            <p className="text-xs text-slate-500 mt-2 ml-1 leading-relaxed">
              {mode === 'share'
                ? '共享中心模式：所有设备均可查看并下载已分享的文件。'
                : '单向传输模式：其他设备仅可上传文件，不可查看已分享内容（仅本机可见）。'}
            </p>
          </div>

          {/* 运行模式（仅 APK）*/}
          {typeof window !== 'undefined' && typeof (window as any).__QUICKSEND_BUILD__ === 'number' && (
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-2">运行模式</label>
              <button
                onClick={onSwitchMode}
                className="w-full px-3 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm text-slate-700 hover:bg-slate-100 transition-colors flex items-center justify-between"
              >
                <span>
                  当前：
                  {runMode === 'client' ? '客户端模式' : runMode === 'auto' ? '自动模式' : '服务器模式'}
                </span>
                <span className="text-xs text-indigo-600 font-medium">切换…</span>
              </button>
              <p className="text-xs text-slate-500 mt-2 ml-1 leading-relaxed">
                服务器模式：本机共享文件；自动模式：本机共享并自动发现局域网其它服务器；客户端模式：连接其它服务器地址（支持扫码）。
              </p>
            </div>
          )}

          {/* Groups: Remote create setting */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">分组权限</label>
            <div 
              className="flex items-center gap-3 p-3 bg-slate-50 border border-slate-200 rounded-xl cursor-pointer hover:bg-slate-100 transition-colors"
              onClick={() => setAllowRemoteGroupCreate(v => !v)}
            >
              <div className={`w-5 h-5 rounded border flex items-center justify-center transition-colors ${allowRemoteGroupCreate ? 'bg-indigo-600 border-indigo-600' : 'bg-white border-slate-300'}`}>
                 {allowRemoteGroupCreate && <CheckCircle size={14} className="text-white" />}
              </div>
              <span className="text-sm text-slate-700">允许其他设备创建分组</span>
            </div>
            <p className="text-xs text-slate-500 mt-2 ml-1">仅本机可修改，关闭后其他设备将无法创建分组。</p>
          </div>

          {/* Keep shooting date */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">保留图片拍摄日期</label>
            <div 
              className="flex items-center gap-3 p-3 bg-slate-50 border border-slate-200 rounded-xl cursor-pointer hover:bg-slate-100 transition-colors"
              onClick={() => setUseSourceDate(v => !v)}
            >
              <div className={`w-5 h-5 rounded border flex items-center justify-center transition-colors ${useSourceDate ? 'bg-indigo-600 border-indigo-600' : 'bg-white border-slate-300'}`}>
                 {useSourceDate && <CheckCircle size={14} className="text-white" />}
              </div>
              <span className="text-sm text-slate-700">上传图片时，尝试将文件的创建日期设置为 EXIF 拍摄时间</span>
            </div>
          </div>

          {/* Storage cleanup */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">存储与清理</label>
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-600">
                <span>已上传文件</span>
                <span className="font-mono">{storage ? `${storage.uploads_files} 个 · ${fmtBytes(storage.uploads_bytes)}` : '读取中…'}</span>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-600">
                <span>未完成分片缓存</span>
                <span className="font-mono">{storage ? `${storage.temp_files} 个 · ${fmtBytes(storage.temp_bytes)}` : '读取中…'}</span>
              </div>
              <div className="flex gap-2 pt-1">
                <button
                  onClick={() => runCleanup('temp')}
                  disabled={!!cleanBusy}
                  className="flex-1 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 disabled:opacity-50 transition-colors"
                >
                  {cleanBusy === 'temp' ? '清理中…' : '清理未完成分片'}
                </button>
                <button
                  onClick={() => runCleanup('all')}
                  disabled={!!cleanBusy}
                  className="flex-1 px-3 py-2 text-xs font-medium text-red-600 bg-white border border-red-200 rounded-lg hover:bg-red-50 disabled:opacity-50 transition-colors"
                >
                  {cleanBusy === 'all' ? '清空中…' : '清空所有文件'}
                </button>
              </div>
              {cleanMsg && <p className="text-xs text-slate-500 pt-1">{cleanMsg}</p>}
            </div>
            <p className="text-xs text-slate-500 mt-2 ml-1">清理在服务端执行，手机或电脑作为服务端时均有效。</p>
          </div>
        </div>
        <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex justify-end gap-3 shrink-0">
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors">
            取消
          </button>
          <button onClick={handleSave} className="px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg shadow-sm transition-all active:scale-95">
            保存更改
          </button>
        </div>
      </div>
    </div>
  );
};

const InputModal = ({
  isOpen,
  onClose,
  title,
  placeholder,
  defaultValue = '',
  onConfirm,
  isPassword = false
}: {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  placeholder?: string;
  defaultValue?: string;
  onConfirm: (value: string) => void;
  isPassword?: boolean;
}) => {
  const [value, setValue] = useState(defaultValue);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen) {
      setValue(defaultValue);
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [isOpen, defaultValue]);

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onConfirm(value);
    onClose();
  };

  return createPortal(
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden animate-scale-in">
        <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
          <h3 className="font-semibold text-sm text-slate-800">{title}</h3>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors">
            <X size={20} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-6">
          <div className="mb-6">
            <input
              ref={inputRef}
              type={isPassword ? "password" : "text"}
              value={value}
              onChange={e => setValue(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all text-sm"
              placeholder={placeholder}
            />
          </div>
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
            >
              取消
            </button>
            <button
              type="submit"
              className="px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-sm transition-all"
            >
              确认
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

const EditGroupModal = ({
  isOpen,
  onClose,
  group,
  groups,
  onUpdate
}: {
  isOpen: boolean;
  onClose: () => void;
  group: GroupItem | null;
  groups: GroupItem[];
  onUpdate: (gid: string, name: string, parentId: string) => Promise<void>;
}) => {
  const [name, setName] = useState('');
  const [selectedParent, setSelectedParent] = useState('root');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (isOpen && group) {
      setName(group.name);
      setSelectedParent(group.parent_id || 'root');
    }
  }, [isOpen, group]);

  if (!isOpen || !group) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setLoading(true);
    try {
      await onUpdate(group.id, name.trim(), selectedParent);
      onClose();
    } finally {
      setLoading(false);
    }
  };

  // Filter out the group itself and its children to prevent cycles (basic check)
  // A robust check would traverse children, but here we just exclude self.
  // Actually, moving a group into its own child is a cycle.
  // For simplicity, let's just exclude self. The backend has cycle detection.
  const validParents = flattenTree(buildGroupTree(groups)).filter(g => g.id !== group.id);

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden animate-scale-in">
        <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
          <h3 className="font-semibold text-slate-800">编辑分组</h3>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors">
            <X size={20} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-6">
          <div className="mb-4">
            <label className="block text-sm font-medium text-slate-700 mb-1">父级分组</label>
            <select
              value={selectedParent}
              onChange={e => setSelectedParent(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
            >
               {validParents.map(g => (
                 <option key={g.id} value={g.id}>
                   {'\u00A0'.repeat(g.depth * 2) + (g.id === 'root' ? '根目录' : g.name)}
                 </option>
               ))}
            </select>
          </div>
          <div className="mb-6">
            <label className="block text-sm font-medium text-slate-700 mb-1">分组名称</label>
            <input
              autoFocus
              type="text"
              value={name}
              onChange={e => setName(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
              placeholder="输入分组名称..."
            />
          </div>
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={loading || !name.trim()}
              className="px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg shadow-sm transition-all"
            >
              {loading ? '保存中...' : '保存更改'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

const GroupCreateModal = ({
  isOpen,
  onClose,
  parentId,
  groups,
  onCreated
}: {
  isOpen: boolean;
  onClose: () => void;
  parentId: string;
  groups: GroupItem[];
  onCreated: () => void;
}) => {
  const [name, setName] = useState('');
  const [selectedParent, setSelectedParent] = useState(parentId);
  const [loading, setLoading] = useState(false);
  const { showToast } = useToast();

  useEffect(() => { setSelectedParent(parentId); }, [parentId]);

  if (!isOpen) return null;

  const parentName = parentId === 'root' ? '根目录' : (groups.find(g => g.id === parentId)?.name || '未知分组');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setLoading(true);
    try {
      const res = await fetch('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), parent_id: selectedParent })
      });
      const data = await res.json();
      if (res.ok) {
        setName('');
        onCreated();
        onClose();
      } else {
        showToast(data.error || '创建失败', 'error');
      }
    } catch {
      showToast('网络错误', 'error');
    } finally {
      setLoading(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden animate-scale-in">
        <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
          <h3 className="font-semibold text-slate-800">新建分组</h3>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors">
            <X size={20} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-6">
          <div className="mb-4">
            <label className="block text-sm font-medium text-slate-700 mb-1">父级分组</label>
            <select
              value={selectedParent}
              onChange={e => setSelectedParent(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
            >
               {flattenTree(buildGroupTree(groups)).map(g => (
                 <option key={g.id} value={g.id}>
                   {'\u00A0'.repeat(g.depth * 2) + (g.id === 'root' ? '根目录' : g.name)}
                 </option>
               ))}
            </select>
          </div>
          <div className="mb-6">
            <label className="block text-sm font-medium text-slate-700 mb-1">分组名称</label>
            <input
              autoFocus
              type="text"
              value={name}
              onChange={e => setName(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
              placeholder="输入分组名称..."
            />
          </div>
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={loading || !name.trim()}
              className="px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg shadow-sm transition-all"
            >
              {loading ? '创建中...' : '创建分组'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

const ConfirmationModal = ({
  isOpen,
  onClose,
  title,
  message,
  onConfirm,
  confirmText = '确定',
  cancelText = '取消',
  type = 'danger'
}: {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  message: string;
  onConfirm: () => void;
  confirmText?: string;
  cancelText?: string;
  type?: 'danger' | 'info';
}) => {
  if (!isOpen) return null;
  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden animate-scale-in">
        <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
          <h3 className="font-semibold text-slate-800">{title}</h3>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors">
            <X size={20} />
          </button>
        </div>
        <div className="p-6">
          <p className="text-slate-600 text-sm whitespace-pre-wrap">{message}</p>
        </div>
        <div className="px-6 py-4 bg-slate-50/50 border-t border-slate-100 flex justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
          >
            {cancelText}
          </button>
          <button
            onClick={() => { onConfirm(); onClose(); }}
            className={`px-4 py-2 text-sm font-medium text-white rounded-lg shadow-sm transition-all ${
              type === 'danger' ? 'bg-red-600 hover:bg-red-700' : 'bg-indigo-600 hover:bg-indigo-700'
            }`}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};

const DeleteGroupModal = ({
  isOpen,
  onClose,
  onConfirm
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (deleteFiles: boolean) => void;
}) => {
  const [deleteFiles, setDeleteFiles] = useState(false);

  if (!isOpen) return null;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden animate-scale-in">
        <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
          <h3 className="font-semibold text-slate-800">删除分组</h3>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors">
            <X size={20} />
          </button>
        </div>
        <div className="p-6 space-y-4">
          <p className="text-slate-600 text-sm">确定要删除该分组吗？</p>
          <div className="flex items-center gap-2">
             <input 
                type="checkbox" 
                id="delFiles" 
                checked={deleteFiles} 
                onChange={e => setDeleteFiles(e.target.checked)}
                className="w-4 h-4 text-indigo-600 rounded border-slate-300 focus:ring-indigo-500"
             />
             <label htmlFor="delFiles" className="text-sm text-slate-700 select-none">同时删除分组内的文件</label>
          </div>
          {!deleteFiles && <p className="text-xs text-slate-400">如果不勾选，文件将被移动到根目录或父级分组。</p>}
        </div>
        <div className="px-6 py-4 bg-slate-50/50 border-t border-slate-100 flex justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
          >
            取消
          </button>
          <button
            onClick={() => { onConfirm(deleteFiles); onClose(); }}
            className="px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg shadow-sm transition-all"
          >
            确定删除
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};

const PreviewModal = ({
  isOpen,
  onClose,
  file,
  password
}: {
  isOpen: boolean;
  onClose: () => void;
  file: FileItem | null;
  password?: string;
}) => {
  const [content, setContent] = useState<string | null>(null);
  const [zipFiles, setZipFiles] = useState<{name: string, size: number, date: string}[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [csvData, setCsvData] = useState<{headers: string[], rows: string[][]} | null>(null);
  const [hexData, setHexData] = useState<{offset: string, hex: string, ascii: string}[] | null>(null);
  const [externalUrl, setExternalUrl] = useState<string | null>(null);
  const [externalType, setExternalType] = useState<'html'|'pdf'|null>(null);

  useEffect(() => {
      if (!isOpen || !file) return;

      // === 关键：取消/过期保护 ===
      let didCancel = false;
      const controller = new AbortController();
      const signal = controller.signal;

      const safeSet = <T,>(setter: (v: T) => void, val: T) => {
        if (!didCancel) setter(val);
      };

      // 清理所有状态
      setContent(null);
      setZipFiles(null);
      setError(null);
      setLoading(false);
      setCsvData(null);
      setHexData(null);
      setExternalUrl(null);
      setExternalType(null);
      if (containerRef.current) containerRef.current.innerHTML = '';

      const ext = file.name.split('.').pop()?.toLowerCase() || '';
      const isText = ['txt', 'md', 'log', 'js', 'py', 'java', 'xml', 'json', 'css', 'html', 'ts', 'tsx', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'sh', 'bat', 'ini', 'yaml', 'yml', 'sql', 'properties', 'conf'].includes(ext);
      const isZip = ['zip', 'jar'].includes(ext);
      const isDocx = ext === 'docx';
      const isXlsx = ['xlsx', 'xls', 'csv'].includes(ext);
      const isCsv = ext === 'csv';
      const isBin = ['bin', 'multi', 'dat', 'exe', 'dll', 'so', 'dylib'].includes(ext);
      const isImage = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext);
      const isVideo = ['mp4', 'webm', 'ogg', 'mov'].includes(ext);
      const isAudio = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(ext);
      const isPdf = ext === 'pdf';
      const isOffice = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext);
      
      const url = `/download/${encodeURIComponent(file.name)}?preview=true` + (password ? `&password=${encodeURIComponent(password)}` : '');

      if (isText && !isCsv) {
          safeSet(setLoading, true);
          fetch(url, { signal })
             .then(r => { if (r.ok) return r.text(); throw new Error('Load failed'); })
             .then(t => safeSet(setContent, t))
             .catch(e => { if (!didCancel) safeSet(setError, e.name === 'AbortError' ? '已取消' : e.message); })
             .finally(() => { if (!didCancel) safeSet(setLoading, false); });
      } else if (isZip) {
          safeSet(setLoading, true);
          fetch('/api/zip/list', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({filename: file.name, password}), signal })
             .then(r => r.json())
             .then(data => { if (data.error) throw new Error(data.error); safeSet(setZipFiles, data.files); })
             .catch(e => { if (!didCancel) safeSet(setError, e.name === 'AbortError' ? '已取消' : e.message); })
             .finally(() => { if (!didCancel) safeSet(setLoading, false); });
      } else if (isDocx) {
          safeSet(setLoading, true);
          fetch(url, { signal })
            .then(res => res.blob())
            .then(blob => {
               if (didCancel) return;
               console.log('DOCX Preview: Blob size', blob.size);

               // === DOCX 渲染 + 15秒超时保护 ===
               let timedOut = false;
               const timeoutId = setTimeout(() => {
                 timedOut = true;
                 if (!didCancel) {
                   console.warn('DOCX renderAsync 超时');
                   safeSet(setError, '预览加载超时，建议用「打开」按钮选择其他应用查看');
                   safeSet(setLoading, false);
                   if (containerRef.current) containerRef.current.innerHTML = '';
                 }
               }, 15000);

               const doRender = () => {
                 if (didCancel || timedOut) return;
                 if (!containerRef.current) {
                   requestAnimationFrame(doRender);
                   return;
                 }
                 containerRef.current.style.display = 'block';
                 containerRef.current.style.minHeight = '300px';

                 renderAsync(blob, containerRef.current, containerRef.current, {
                     className: "docx-wrapper",
                     inWrapper: true,
                     ignoreWidth: false,
                     ignoreHeight: false,
                     ignoreFonts: true,
                     breakPages: true,
                     ignoreLastRenderedPageBreak: true,
                     experimental: false,
                     trimXmlDeclaration: true,
                     useBase64URL: false,
                     debug: false,
                 })
                 .then(() => {
                     clearTimeout(timeoutId);
                     if (!didCancel && !timedOut) {
                       console.log('DOCX Render Success');
                       safeSet(setLoading, false);
                     }
                 })
                 .catch(e => {
                     clearTimeout(timeoutId);
                     console.error('DOCX Render Error', e);
                     if (!didCancel && !timedOut) {
                       safeSet(setError, '预览失败: ' + e.message);
                       safeSet(setLoading, false);
                     }
                 });
               };
               doRender();
            })
            .catch(e => { if (!didCancel) safeSet(setError, e.name === 'AbortError' ? '已取消' : e.message); safeSet(setLoading, false); });
      } else if (isXlsx && !isCsv) {
          safeSet(setLoading, true);
          fetch(url, { signal })
            .then(res => res.arrayBuffer())
            .then(ab => {
               if (didCancel) return;
               console.log('XLSX Preview: Bytes', ab.byteLength);
               try {
                   const wb = XLSX.read(new Uint8Array(ab), {type: 'array'});
                   const wsname = wb.SheetNames[0];
                   const ws = wb.Sheets[wsname];
                   const html = XLSX.utils.sheet_to_html(ws);
                   const doRender = () => {
                     if (didCancel) return;
                     if (!containerRef.current) { requestAnimationFrame(doRender); return; }
                     containerRef.current.innerHTML = html;
                     containerRef.current.style.minHeight = '200px';
                     const table = containerRef.current.querySelector('table');
                     if (table) {
                         table.className = "w-full border-collapse text-sm";
                         table.style.width = '100%';
                         table.querySelectorAll('td, th').forEach(el => {
                             el.className = "border border-slate-300 px-2 py-1";
                         });
                     }
                     console.log('XLSX Render Success, HTML length:', html.length);
                   };
                   doRender();
                   safeSet(setLoading, false);
               } catch (err: any) {
                   console.error('XLSX Render Error', err);
                   if (!didCancel) safeSet(setError, 'Excel解析失败: ' + err.message);
                   safeSet(setLoading, false);
               }
            })
            .catch(e => { if (!didCancel) safeSet(setError, e.name === 'AbortError' ? '已取消' : e.message); safeSet(setLoading, false); });
      } else if (isCsv) {
          safeSet(setLoading, true);
          fetch(url, { signal })
            .then(res => res.text())
            .then(text => {
                if (didCancel) return;
                Papa.parse(text, {
                    complete: (results) => {
                        if (didCancel) return;
                        if (results.data && results.data.length > 0) {
                            const rows = results.data as string[][];
                            const headers = rows[0];
                            const dataRows = rows.slice(1);
                            safeSet(setCsvData, {headers, rows: dataRows});
                        } else {
                            safeSet(setError, 'CSV 文件为空');
                        }
                        safeSet(setLoading, false);
                    },
                    error: (err) => {
                        safeSet(setError, 'CSV 解析失败: ' + err.message);
                        safeSet(setLoading, false);
                    }
                });
        })
            .catch(e => { if (!didCancel) safeSet(setError, e.name === 'AbortError' ? '已取消' : '加载失败: ' + e.message); safeSet(setLoading, false); });
      } else if (isBin || !isText && !isImage && !isVideo && !isAudio && !isPdf && !isZip && !isOffice) {
          safeSet(setLoading, true);
          fetch(url, { signal })
            .then(res => res.arrayBuffer())
            .then(buffer => {
                if (didCancel) return;
                const maxBytes = 4096;
                const view = new DataView(buffer.slice(0, maxBytes));
                const rows = [];
                for (let i = 0; i < view.byteLength; i += 16) {
                    const chunk = [];
                    const ascii = [];
                    for (let j = 0; j < 16 && i + j < view.byteLength; j++) {
                        const byte = view.getUint8(i + j);
                        chunk.push(byte.toString(16).padStart(2, '0'));
                        ascii.push(byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.');
                    }
                    rows.push({
                        offset: i.toString(16).padStart(8, '0'),
                        hex: chunk.join(' ').padEnd(47, ' '),
                        ascii: ascii.join('')
                    });
                }
                safeSet(setHexData, rows);
                safeSet(setLoading, false);
            })
            .catch(e => { if (!didCancel) safeSet(setError, e.name === 'AbortError' ? '已取消' : '加载失败: ' + e.message); safeSet(setLoading, false); });
      }

      // Office (doc/ppt/pptx) via backend conversion
      if (isOffice && !isDocx && !isXlsx && !isCsv) {
          safeSet(setLoading, true);
          fetch('/api/office/preview', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ filename: file.name, password }), signal })
            .then(r => r.json())
            .then(info => {
                if (didCancel) return;
                if (info.error) throw new Error(info.error);
                safeSet(setExternalUrl, info.url);
                safeSet(setExternalType, info.type);
            })
            .catch(e => { if (!didCancel) safeSet(setError, e.name === 'AbortError' ? '已取消' : '预览转换失败: ' + e.message); })
            .finally(() => { if (!didCancel) safeSet(setLoading, false); });
      }

      // === Effect cleanup ===
      return () => {
        didCancel = true;
        controller.abort();
        if (containerRef.current) containerRef.current.innerHTML = '';
      };

  }, [isOpen, file, password]);

  if (!isOpen || !file) return null;

  const url = `/download/${encodeURIComponent(file.name)}?preview=true` + (password ? `&password=${encodeURIComponent(password)}` : '');
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  const isImage = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext);
  const isVideo = ['mp4', 'webm', 'ogg', 'mov'].includes(ext);
  const isAudio = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(ext);
  const isPdf = ext === 'pdf';
  const isCsv = ext === 'csv';
  const isText = !isCsv && ['txt', 'md', 'log', 'js', 'py', 'java', 'xml', 'json', 'css', 'html', 'ts', 'tsx', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'sh', 'bat', 'ini', 'yaml', 'yml', 'sql', 'properties', 'conf'].includes(ext);
  const isZip = ['zip', 'jar'].includes(ext);
  const isDocx = ext === 'docx';
  const isXlsx = ['xlsx', 'xls'].includes(ext);
  const isHex = hexData !== null; // If we have hex data, show it

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/90 backdrop-blur-sm animate-fade-in p-4">
      <div className="relative w-full h-full flex flex-col items-center justify-center max-w-6xl mx-auto">
        <button 
          onClick={onClose} 
          className="absolute right-4 top-4 p-2 text-white/70 hover:text-white bg-black/50 hover:bg-black/70 rounded-full transition-colors z-50"
        >
          <X size={24} />
        </button>
        
        <div className="w-full h-full flex items-center justify-center overflow-auto rounded-lg" onClick={(e) => e.stopPropagation()}>
          {loading && <div className="text-white animate-pulse">加载中...</div>}
          {error && <div className="text-red-400 bg-black/50 p-4 rounded-lg">{error}</div>}
          
          {!loading && !error && (
              <>
                  {isImage && (
                    <img 
                      src={url} 
                      alt={file.name} 
                      className="max-w-full max-h-full object-contain shadow-2xl" 
                    />
                  )}
                  
                  {isVideo && (
                    <video 
                      src={url} 
                      controls 
                      autoPlay 
                      className="max-w-full max-h-full shadow-2xl bg-black"
                    />
                  )}

                  {isAudio && (
                    <div className="bg-white p-8 rounded-2xl shadow-2xl flex flex-col items-center gap-4 min-w-[300px]">
                        <div className="w-16 h-16 bg-indigo-100 text-indigo-600 rounded-full flex items-center justify-center">
                            <Music size={32} />
                        </div>
                        <h3 className="text-lg font-medium text-slate-900 break-all text-center max-w-sm">{file.name}</h3>
                        <audio src={url} controls className="w-full" autoPlay />
                    </div>
                  )}
                  
                  {(isPdf || externalType === 'pdf') && (
                    <iframe 
                      src={externalType === 'pdf' && externalUrl ? externalUrl : url} 
                      className="w-full h-full bg-white shadow-2xl rounded-lg"
                    />
                  )}

                  {isText && content !== null && (
                      <div className="w-full h-full bg-white rounded-lg shadow-2xl overflow-auto p-6">
                          <pre className="font-mono text-sm text-slate-800 whitespace-pre-wrap break-words">{content}</pre>
                      </div>
                  )}
                  {externalType === 'html' && externalUrl && (
                      <div className="w-full h-full flex flex-col bg-white rounded-lg shadow-2xl overflow-hidden max-w-6xl h-[80vh]">
                          <div className="bg-slate-50 p-2 border-b border-slate-100 flex justify-between items-center px-4 shrink-0">
                              <div className="flex items-center gap-2 text-xs text-slate-500">
                                  <FileSpreadsheet size={14} />
                                  <span>文档预览</span>
                              </div>
                              <a 
                                href={externalUrl} 
                                download 
                                className="text-xs font-medium text-slate-700 hover:text-slate-900 bg-white border border-slate-200 px-3 py-1.5 rounded hover:bg-slate-50 transition-colors"
                              >
                                下载文件
                              </a>
                          </div>
                          <iframe src={externalUrl} className="w-full flex-1 overflow-auto bg-white" />
                      </div>
                  )}

                  {isZip && zipFiles && (
                      <div className="w-full h-full bg-white rounded-lg shadow-2xl overflow-hidden flex flex-col max-w-3xl max-h-[80vh]">
                          <div className="p-4 border-b border-slate-100 bg-slate-50 flex items-center justify-between sticky top-0">
                              <div className="flex items-center gap-2">
                                  <Archive size={18} className="text-slate-500" />
                                  <h3 className="font-medium text-slate-900">压缩包内容</h3>
                              </div>
                              <span className="text-xs text-slate-500">{zipFiles.length} 个文件</span>
                          </div>
                          <div className="overflow-auto flex-1 p-2">
                              <table className="w-full text-left text-sm">
                                  <thead className="text-xs text-slate-500 uppercase bg-slate-50 sticky top-0">
                                      <tr>
                                          <th className="px-4 py-2">文件名</th>
                                          <th className="px-4 py-2 text-right">大小</th>
                                          <th className="px-4 py-2 text-right">日期</th>
                                      </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100">
                                      {zipFiles.map((f, i) => (
                                          <tr key={i} className="hover:bg-slate-50">
                                              <td className="px-4 py-2 font-mono text-slate-700 break-all">{f.name}</td>
                                              <td className="px-4 py-2 text-right text-slate-500 whitespace-nowrap">{formatSize(f.size)}</td>
                                              <td className="px-4 py-2 text-right text-slate-500 whitespace-nowrap">{f.date}</td>
                                          </tr>
                                      ))}
                                  </tbody>
                              </table>
                          </div>
                      </div>
                  )}
                  
                  {isCsv && csvData && (
                      <div className="w-full h-full bg-white rounded-lg shadow-2xl overflow-hidden flex flex-col max-w-6xl h-[80vh]">
                           <div className="bg-slate-50 p-3 border-b border-slate-200 flex justify-between items-center">
                               <span className="text-sm font-semibold text-slate-700">CSV 预览</span>
                               <a href={url} download className="text-xs bg-white border border-slate-300 px-2 py-1 rounded hover:bg-slate-50">下载</a>
                           </div>
                           <div className="overflow-auto flex-1 p-4">
                               <table className="w-full border-collapse text-sm">
                                   <thead>
                                       <tr>
                                           {csvData.headers.map((h, i) => (
                                               <th key={i} className="border border-slate-300 bg-slate-100 px-3 py-2 text-left font-semibold text-slate-700">{h}</th>
                                           ))}
                                       </tr>
                                   </thead>
                                   <tbody>
                                       {csvData.rows.map((row, i) => (
                                           <tr key={i} className="hover:bg-slate-50">
                                               {row.map((cell, j) => (
                                                   <td key={j} className="border border-slate-300 px-3 py-2 text-slate-600">{cell}</td>
                                               ))}
                                           </tr>
                                       ))}
                                   </tbody>
                               </table>
                           </div>
                      </div>
                  )}

                  {isHex && hexData && (
                      <div className="w-full h-full bg-white rounded-lg shadow-2xl overflow-hidden flex flex-col max-w-5xl h-[80vh]">
                          <div className="bg-slate-50 p-3 border-b border-slate-200 flex justify-between items-center">
                               <div className="flex items-center gap-2">
                                   <FileType size={16} />
                                   <span className="text-sm font-semibold text-slate-700">二进制/文本预览 (前 4KB)</span>
                               </div>
                               <a href={url} download className="text-xs bg-white border border-slate-300 px-2 py-1 rounded hover:bg-slate-50">下载</a>
                           </div>
                           <div className="overflow-auto flex-1 p-4 bg-slate-900 text-slate-200 font-mono text-xs">
                               {hexData.map((row, i) => (
                                   <div key={i} className="flex gap-4 hover:bg-slate-800">
                                       <span className="text-slate-500 select-none">{row.offset}</span>
                                       <span className="text-indigo-300">{row.hex}</span>
                                       <span className="text-emerald-300 opacity-70 border-l border-slate-700 pl-4">{row.ascii}</span>
                                   </div>
                               ))}
                           </div>
                      </div>
                  )}

                  {(isDocx || isXlsx) && (
                      <div className="w-full h-full flex flex-col bg-white rounded-lg shadow-2xl overflow-hidden max-w-6xl h-[80vh]">
                          <div className="bg-slate-50 p-2 border-b border-slate-100 flex justify-between items-center px-4 shrink-0">
                              <div className="flex items-center gap-2 text-xs text-slate-500">
                                  <FileSpreadsheet size={14} />
                                  <span>文档预览</span>
                              </div>
                              <a 
                                href={url} 
                                download 
                                className="text-xs font-medium text-slate-700 hover:text-slate-900 bg-white border border-slate-200 px-3 py-1.5 rounded hover:bg-slate-50 transition-colors"
                              >
                                下载文件
                              </a>
                          </div>
                          <div 
                            ref={containerRef} 
                            className="w-full flex-1 overflow-auto bg-white p-8 docx-container" 
                            style={{ minHeight: '500px' }}
                          />
                      </div>
                  )}
              </>
          )}
        </div>
        
        <div className="absolute bottom-4 left-0 right-0 text-center pointer-events-none">
          <p className="text-white/80 text-sm bg-black/50 inline-block px-3 py-1 rounded-full backdrop-blur-md">
            {file.name}
          </p>
        </div>
      </div>
    </div>,
    document.body
  );
};

// --- Main App Component ---

const ToastContext = React.createContext<{ showToast: (msg: string, type?: 'info' | 'error' | 'success') => void }>({ showToast: () => {} });
const useToast = () => React.useContext(ToastContext);

const Home = () => {
  const { t, i18n } = useTranslation();
  const [config, setConfig] = useState<IpResponse | null>(null);
  const [toast, setToast] = useState<{ message: string, type: 'info' | 'error' | 'success' } | null>(null);
  const showToast = (message: string, type: 'info' | 'error' | 'success' = 'info') => setToast({ message, type });
  const [showSettings, setShowSettings] = useState(false);
  const [runMode, setRunMode] = useState<'server' | 'auto' | 'client'>('server');
  const [foundServer, setFoundServer] = useState('');
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [previewFile, setPreviewFile] = useState<{ file: FileItem, password?: string } | null>(null);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [texts, setTexts] = useState<TextItem[]>([]);
  const [username, setUsername] = useState<string>(localStorage.getItem('last_username') || '');
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadTasks, setUploadTasks] = useState<UploadTask[]>([]);
  const [activeTab, setActiveTab] = useState<'files' | 'text'>('files');
  const [groups, setGroups] = useState<GroupItem[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string>('root');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchInput, setSearchInput] = useState<string>('');
  const searchQueryRef = useRef(searchQuery);
  useEffect(() => { searchQueryRef.current = searchQuery; }, [searchQuery]);
  const [groupExpanded, setGroupExpanded] = useState<Record<string, boolean>>({ root: true });
  const [showGroupModal, setShowGroupModal] = useState<{open: boolean, parent: string}>({ open: false, parent: 'root' });
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);
  const [editGroupModal, setEditGroupModal] = useState<{ open: boolean; group: GroupItem | null }>({ open: false, group: null });
  const [inputModal, setInputModal] = useState<{
    open: boolean;
    title: string;
    placeholder?: string;
    defaultValue?: string;
    isPassword?: boolean;
    onConfirm: (val: string) => void;
  }>({ open: false, title: '', onConfirm: () => {} });

  const [confirmationModal, setConfirmationModal] = useState<{
    open: boolean;
    title: string;
    message: string;
    onConfirm: () => void;
    confirmText?: string;
    cancelText?: string;
    type?: 'danger' | 'info';
  }>({ open: false, title: '', message: '', onConfirm: () => {} });

  const [deleteGroupModal, setDeleteGroupModal] = useState<{
    open: boolean;
    groupId: string | null;
  }>({ open: false, groupId: null });

  // 返回键：优先关掉最近打开的弹窗
  useBackHandler(showSettings, () => setShowSettings(false));
  useBackHandler(showAuthModal, () => setShowAuthModal(false));
  useBackHandler(!!previewFile, () => setPreviewFile(null));
  useBackHandler(confirmationModal.open, () => setConfirmationModal(prev => ({ ...prev, open: false })));
  useBackHandler(deleteGroupModal.open, () => setDeleteGroupModal({ open: false, groupId: null }));
  useBackHandler(showGroupModal.open, () => setShowGroupModal({ open: false, parent: 'root' }));
  useBackHandler(editGroupModal.open, () => setEditGroupModal({ open: false, group: null }));
  useBackHandler(inputModal.open, () => setInputModal(prev => ({ ...prev, open: false })));

  // 原生返回键入口 + 定时刷新地址（部分机型不回调网络变化，双保险）
  useEffect(() => {
    const w = window as any;
    w.__quicksend = w.__quicksend || {};
    w.__quicksend.onBackPressed = () => {
      const stack: Array<() => void> = w.__qsBackStack || [];
      if (stack.length) {
        stack[stack.length - 1]();
        return 'handled';
      }
      return 'exit';
    };
    // 原生层回传的当前运行模式 / 自动发现到的服务器
    w.__quicksend.onModeInfo = (data: any) => {
      if (data?.mode === 'client' || data?.mode === 'auto' || data?.mode === 'server') {
        setRunMode(data.mode);
      }
    };
    w.__quicksend.onServerFound = (data: any) => {
      if (data?.url) setFoundServer(data.url);
    };
    // 页面加载后向原生层要一次当前模式
    const modeTimer = setTimeout(() => {
      try { window.location.href = 'quicksend://mode?action=status'; } catch { }
    }, 800);
    const timer = setInterval(() => {
      refreshIpConfig();
    }, 5000);
    return () => {
      clearTimeout(modeTimer);
      clearInterval(timer);
    };
  }, []);

  const ipAddress = (() => {
    const wl = typeof window !== 'undefined' ? window.location : null;
    const host = wl ? wl.hostname : '';
    const isLoopback = ['localhost', '127.0.0.1', '::1'].includes(host);
    if (isLoopback) {
      if (!config) return null;
      const ip = config.ip || '';
      if (!ip) return '';
      const port = config.port;
      const proto = (config as any).proto ? `${(config as any).proto}:` : (wl ? wl.protocol : 'http:');
      const bracketed = ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip;
      return `${proto}//${bracketed}${port ? `:${port}` : ''}`;
    }
    if (wl) return `${wl.protocol}//${wl.hostname}${wl.port ? `:${wl.port}` : ''}`;
    if (config) {
      const ip = config.ip || '';
      const port = config.port;
      const proto = (config as any).proto ? `${(config as any).proto}:` : 'http:';
      const bracketed = ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip;
      return `${proto}//${bracketed}${port ? `:${port}` : ''}`;
    }
    return null;
  })();
  const isHost = config?.is_host;

  const handlePreview = (file: FileItem, password?: string) => {
     if (file.has_password && !password) {
        setInputModal({
            open: true,
            title: '查看预览',
            placeholder: '该文件已加密，请输入密码',
            isPassword: true,
            onConfirm: (pwd) => setPreviewFile({ file, password: pwd })
        });
     } else {
        setPreviewFile({ file, password });
     }
  };

  // 拉取 /api/ip 并刷新顶部「局域网连接地址」（热点开/关后调用可拿到最新地址）
  const refreshIpConfig = () => {
    fetch('/api/ip')
      .then(res => res.json())
      .then((data: IpResponse) => {
        // Fix for Docker/NAS: If browser is using a non-localhost IP, use it instead of server-reported internal IP
        if (typeof window !== 'undefined' && window.location && window.location.hostname) {
            const host = window.location.hostname;
            if (host !== 'localhost' && host !== '127.0.0.1') {
                data.ip = host;
                const portStr = window.location.port;
                data.port = portStr ? parseInt(portStr, 10) : (window.location.protocol === 'https:' ? 443 : 80);
            }
        }
        setConfig(prev => {
          // 定时轮询时避免无意义的重渲染（只比较会影响展示的字段）
          if (prev
            && prev.ip === data.ip
            && prev.port === data.port
            && prev.upload_dir === data.upload_dir
            && prev.mode === data.mode
            && prev.use_source_date === data.use_source_date
            && prev.allow_remote_group_create === data.allow_remote_group_create
            && prev.access_key === data.access_key
            && prev.share_url === data.share_url) {
            return prev;
          }
          return data;
        });
      })
      .catch(console.error);
  };

  // Initialize Data and Auth
  useEffect(() => {
    initTCB();
    recordInstall();
    recordDailyActive();

    refreshIpConfig();

    // Check Token
    const token = localStorage.getItem('token');
    
    const logToServer = (msg: string) => {
      fetch('/api/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: msg })
      }).catch(() => {});
    };

    logToServer(`App mounted. Token exists: ${!!token}`);

    if (token) {
      logToServer(`Verifying token: ${token.substring(0, 8)}...`);
      fetch('/api/user/me', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      })
      .then(res => {
        logToServer(`Auth response status: ${res.status}`);
        if (res.ok) return res.json();
        if (res.status === 401) {
          // Explicitly invalid token
          logToServer("Token invalid (401), clearing.");
          localStorage.removeItem('token');
          setIsLoggedIn(false);
        }
        throw new Error(`auth failed with status ${res.status}`);
      })
      .then(data => {
        logToServer(`Auth success for user: ${data.username}`);
        setIsLoggedIn(true);
        setUsername(data.username);
        localStorage.setItem('last_username', data.username);
      })
      .catch((err) => {
        logToServer(`Auth check error: ${err}`);
        console.error("Auth check error:", err);
        // Do NOT wipe token on network errors or other failures
        // Just don't log in automatically this time
        setIsLoggedIn(false);
      });
    } else {
      logToServer("No token in localStorage");
      setIsLoggedIn(false);
    }

    const load = () => { fetchFiles(); fetchTexts(); fetchGroups(); };
    load();
    const interval = setInterval(load, 5000);
    return () => clearInterval(interval);
  }, []);

  const handleLoginSuccess = (token: string, user: string) => {
    localStorage.setItem('token', token);
    localStorage.setItem('last_username', user);
    setUsername(user);
    setIsLoggedIn(true);
    setShowAuthModal(false);
  };

  const handleLogout = async () => {
    const token = localStorage.getItem('token');
    if (token) {
      try {
        await fetch('/api/user/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token })
        });
      } catch (e) { console.error(e); }
    }
    localStorage.removeItem('token');
    setIsLoggedIn(false);
    // Keep username for "Default login last logged-in local name" display (optional)
    // But here we might want to show it in the input field when they try to login again
  };

  const handleSaveConfig = async (newConfig: Partial<IpResponse>) => {
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newConfig)
      });
      if (res.ok) {
        // refresh config
        const ipRes = await fetch('/api/ip');
        const ipData = await ipRes.json();
        setConfig(ipData);
        // reload files if path changed
        fetchFiles();
      } else {
        showToast('设置保存失败', 'error');
      }
    } catch { showToast('网络错误', 'error'); }
  };

  const fetchFiles = async (queryOverride?: string) => {
    try {
      const params = new URLSearchParams();
      const q = queryOverride !== undefined ? queryOverride : searchQueryRef.current;
      if (q.trim()) params.set('q', q.trim());
      // Removed group_id filtering to ensure all files are loaded for the tree view
      const res = await fetch(`/api/files?${params.toString()}`);
      const data = await res.json();
      data.sort((a: FileItem, b: FileItem) => (b.mtime || 0) - (a.mtime || 0));
      setFiles(prev => {
        const prevSig = JSON.stringify(prev);
        const newSig = JSON.stringify(data);
        return prevSig === newSig ? prev : data;
      });
    } catch (err) {
      console.error("Failed to load files", err);
    }
  };

  const fetchGroups = async () => {
    try {
      const res = await fetch('/api/groups');
      const data = await res.json();
      setGroups(prev => {
        const prevSig = JSON.stringify(prev);
        const newSig = JSON.stringify(data);
        return prevSig === newSig ? prev : data;
      });
      setGroupExpanded(prev => ({ root: true, ...prev }));
    } catch (err) {
      console.error('Failed to load groups', err);
    }
  };

  const fetchTexts = async () => {
    try {
      const res = await fetch('/api/texts');
      const data = await res.json();
      data.sort((a: TextItem, b: TextItem) => (b.mtime || 0) - (a.mtime || 0));
      setTexts(prev => {
        const prevSig = JSON.stringify(prev);
        const newSig = JSON.stringify(data);
        return prevSig === newSig ? prev : data;
      });
    } catch (err) {
      console.error('Failed to load texts', err);
    }
  };

  const handleUpload = async (input: FileList | File[], password?: string, groupIdOverride?: string) => {
    const list = Array.from(input || []).filter(Boolean);
    if (!list.length) return;

    const totalBytes = list.reduce((sum, f) => sum + f.size, 0);
    const loadedByFile = new Array(list.length).fill(0);
    const tasks: UploadTask[] = list.map(f => ({
      id: makeUploadId(f),
      name: f.name,
      size: f.size,
      loaded: 0,
      status: 'waiting' as const,
    }));

    setUploadTasks(tasks);
    setIsUploading(true);
    setUploadProgress(0);

    const updateOverall = () => {
      const loaded = loadedByFile.reduce((a, b) => a + b, 0);
      setUploadProgress(totalBytes ? (loaded / totalBytes) * 100 : 100);
      setUploadTasks(prev => prev.map((t, i) => ({ ...t, loaded: loadedByFile[i] })));
    };

    let successCount = 0;
    let failedCount = 0;
    let cursor = 0;
    const worker = async () => {
      while (cursor < list.length) {
        const idx = cursor++;
        const file = list[idx];
        setUploadTasks(prev => prev.map((t, i) => (i === idx ? { ...t, status: 'uploading' } : t)));
        try {
          await uploadFileChunked(file, {
            uploader: username || '访客',
            password,
            groupId: groupIdOverride || activeGroupId || 'root',
            onProgress: (loaded) => {
              loadedByFile[idx] = loaded;
              updateOverall();
            },
          });
          loadedByFile[idx] = file.size;
          successCount += 1;
          setUploadTasks(prev => prev.map((t, i) => (i === idx ? { ...t, status: 'done', loaded: file.size } : t)));
        } catch (err: any) {
          failedCount += 1;
          setUploadTasks(prev => prev.map((t, i) => (i === idx
            ? { ...t, status: 'error', loaded: loadedByFile[idx], message: err?.message || '上传失败' }
            : t)));
        }
        updateOverall();
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_FILE_CONCURRENCY, list.length) }, worker));

    setIsUploading(false);
    if (successCount) {
      recordFileStats('upload', successCount, totalBytes);
      fetchFiles();
    }
    if (failedCount) {
      showToast(`${failedCount} 个文件上传失败，重新选择同一文件可续传`, 'error');
    } else {
      showToast('上传完成', 'success');
      setTimeout(() => setUploadTasks([]), 3000);
    }
  };

  const handleShareText = async (content: string, password?: string) => {
    const formData = new FormData();
    formData.append('content', content);
    formData.append('uploader', username || '访客');
    if (password) formData.append('password', password);
    try {
      const res = await fetch('/api/texts', { method: 'POST', body: formData });
      if (res.status === 201) {
        fetchTexts();
      } else {
        showToast('分享失败', 'error');
      }
    } catch (e) { showToast('网络错误', 'error'); }
  };

  const handleDelete = (fileName: string) => {
    setConfirmationModal({
      open: true,
      title: '删除文件',
      message: `确定要删除 ${fileName} 吗?`,
      confirmText: '删除',
      type: 'danger',
      onConfirm: async () => {
        try {
          const res = await fetch(`/api/files/${encodeURIComponent(fileName)}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uploader: username })
          });
          if (res.ok) fetchFiles();
          else showToast('删除失败：可能不是该文件的上传者', 'error');
        } catch (e) { showToast('操作失败', 'error'); }
      }
    });
  };

  const handleSetPassword = async (fileName: string, isLocked: boolean) => {
    if (!isLoggedIn) {
      setShowAuthModal(true);
      return;
    }
    const title = isLocked ? '修改/清除密码' : '设置下载密码';
    const placeholder = isLocked ? '输入新密码（留空则清除）' : '输入密码';
    
    setInputModal({
        open: true,
        title,
        placeholder,
        isPassword: true,
        onConfirm: async (newPwd) => {
            const isClear = (newPwd || '').trim() === '';
            try {
              const res = await fetch(`/api/files/${encodeURIComponent(fileName)}/password`, {
                method: isClear ? 'DELETE' : 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  uploader: username,
                  ...(!isClear && { password: newPwd.trim() })
                })
              });
              if (res.ok) fetchFiles();
              else showToast('操作失败', 'error');
            } catch (e) { showToast('网络错误', 'error'); }
        }
    });
  };



  const handleDeleteText = (id: string) => {
    setConfirmationModal({
      open: true,
      title: '删除文字',
      message: '确定要删除该文字吗?',
      confirmText: '删除',
      type: 'danger',
      onConfirm: async () => {
        try {
          const res = await fetch(`/api/texts/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uploader: username })
          });
          if (res.ok) fetchTexts();
          else showToast('删除失败：可能不是该文字的上传者', 'error');
        } catch (e) { showToast('操作失败', 'error'); }
      }
    });
  };

  const handleSetTextPassword = async (id: string, isLocked: boolean) => {
    if (!isLoggedIn) {
      setShowAuthModal(true);
      return;
    }
    const title = isLocked ? '修改/清除密码' : '设置访问密码';
    const placeholder = isLocked ? '输入新密码（留空则清除）' : '输入密码';

    setInputModal({
        open: true,
        title,
        placeholder,
        isPassword: true,
        onConfirm: async (newPwd) => {
            const isClear = (newPwd || '').trim() === '';
            try {
              const res = await fetch(`/api/texts/${encodeURIComponent(id)}/password`, {
                method: isClear ? 'DELETE' : 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uploader: username, ...(!isClear && { password: newPwd.trim() }) })
              });
              if (res.ok) fetchTexts();
              else showToast('操作失败', 'error');
            } catch (e) { showToast('网络错误', 'error'); }
        }
    });
  };

  const handleEditGroup = (group: GroupItem) => {
    setEditGroupModal({ open: true, group });
  };

  const handleUpdateGroup = async (gid: string, name: string, parentId: string) => {
    try {
      const res = await fetch(`/api/groups/${gid}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, parent_id: parentId })
      });
      if (res.ok) {
        showToast('分组更新成功', 'success');
        fetchGroups();
      } else {
        const data = await res.json();
        showToast(data.error || '更新失败', 'error');
      }
    } catch {
      showToast('网络错误', 'error');
    }
  };

  const handlePinGroup = async (gid: string, isPinned: boolean) => {
    try {
      const res = await fetch(`/api/groups/${gid}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_pinned: isPinned })
      });
      if (res.ok) {
        fetchGroups();
      } else {
        showToast('操作失败', 'error');
      }
    } catch {
      showToast('网络错误', 'error');
    }
  };

  const handleDownload = (file: FileItem) => {
    recordFileStats('download', 1, file.size);
    const downloadUrl = `/download/${encodeURIComponent(file.name)}`;
    if (file.has_password) {
      setInputModal({
        open: true,
        title: '下载文件',
        placeholder: '请输入下载密码',
        isPassword: true,
        onConfirm: (pwd) => {
           window.location.href = `${downloadUrl}?password=${encodeURIComponent(pwd)}`;
        }
      });
    } else {
      window.location.href = downloadUrl;
    }
  };

  const handleCopyLink = (file: FileItem) => {
     // 最保险：直接用 config 拼 origin（后端一定返回 LAN IP + 端口）
     let origin: string;
     const wl = typeof window !== 'undefined' ? window.location : null;
     const isLoopback = wl && ['localhost', '127.0.0.1', '::1'].includes(wl.hostname);

     if (config && config.ip) {
       const proto = (config as any).proto ? `${(config as any).proto}:` : 'http:';
       const port = config.port || 5000;
       origin = `${proto}//${config.ip}:${port}`;
     } else if (wl) {
       origin = `${wl.protocol}//${wl.hostname}${wl.port ? ':' + wl.port : ''}`;
     } else {
       origin = 'http://127.0.0.1:5000';
     }
     console.log('[CopyLink] origin=', origin, 'file=', file.name);

     const downloadUrl = `/download/${encodeURIComponent(file.name)}`;
     let link = `${origin}${downloadUrl}`;
     
     if (file.has_password) {
       setInputModal({
         open: true,
         title: '复制链接',
         placeholder: '请输入用于复制的下载链接密码',
         isPassword: true,
         onConfirm: (pwd) => {
            link += `?password=${encodeURIComponent(pwd)}`;
            console.log('[CopyLink] final=', link);
            safeCopyText(link).then(() => showToast('链接已复制到剪贴板', 'success'));
         }
       });
     } else {
       console.log('[CopyLink] final=', link);
       safeCopyText(link).then(() => showToast('链接已复制到剪贴板', 'success'));
     }
  };

  const handleCopyText = (item: TextItem) => {
    const display = item.content || '';
    if (item.has_password) {
       setInputModal({
         open: true,
         title: '复制文字',
         placeholder: '该文字已设置密码，请输入密码',
         isPassword: true,
         onConfirm: async (pwd) => {
             try {
                const res = await fetch(`/api/texts/${encodeURIComponent(item.id)}?password=${encodeURIComponent(pwd)}`);
                if (!res.ok) { showToast('密码错误或复制失败', 'error'); return; }
                const data = await res.json();
                safeCopyText(data.content || '').then(() => showToast('文字已复制到剪贴板', 'success'));
             } catch { showToast('网络错误', 'error'); }
         }
       });
    } else {
       safeCopyText(display).then(() => showToast('文字已复制到剪贴板', 'success'));
    }
  };

  const groupTreeNodes = useMemo(() => buildGroupTree(groups), [groups]);

  const handleDrop = async (targetGroupId: string, e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverGroup(null);
    try {
      const t = e.dataTransfer.getData('application/json');
      const o = JSON.parse(t || '{}');
      if (o && o.t === 'file' && o.name) {
         const res = await fetch(`/api/files/${encodeURIComponent(o.name)}/group`, {
             method: 'POST',
             headers: {'Content-Type': 'application/json'},
             body: JSON.stringify({ group_id: targetGroupId })
         });
         if (res.ok) {
             setGroupExpanded(prev => ({ ...prev, [targetGroupId]: true }));
             fetchFiles();
         } else {
             showToast('移动失败', 'error');
         }
      }
    } catch (err) {
        console.error(err);
    }
  };

  const handleHideGroup = async (id: string, hidden: boolean) => {
      try { 
          const r = await fetch(`/api/groups/${encodeURIComponent(id)}/hidden`, { 
              method:'POST', 
              headers:{'Content-Type':'application/json'}, 
              body: JSON.stringify({hidden}) 
          }); 
          if (r.ok) fetchGroups(); 
      } catch {}
  };

  const handleDeleteGroup = (id: string) => {
      setDeleteGroupModal({ open: true, groupId: id });
  };

  return (
    <ToastContext.Provider value={{ showToast }}>
    <div className="min-h-screen bg-slate-50/50 text-slate-800 font-sans selection:bg-slate-200 selection:text-slate-900 pb-12">
      <AuthModal
        isOpen={showAuthModal}
        onClose={() => setShowAuthModal(false)}
        onLoginSuccess={handleLoginSuccess}
      />
      <PreviewModal
        isOpen={!!previewFile}
        onClose={() => setPreviewFile(null)}
        file={previewFile?.file || null}
        password={previewFile?.password}
      />
      <SettingsModal
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
        config={config || { ip: '', port: 0 } as IpResponse}
        onSave={handleSaveConfig}
        onRefreshFiles={fetchFiles}
        runMode={runMode}
        onSwitchMode={() => { window.location.href = 'quicksend://mode?action=choose'; }}
      />
      {foundServer && (
        <div className="sticky top-0 z-40 bg-indigo-600 text-white px-4 py-2.5 flex items-center gap-3 shadow-md">
          <span className="flex-1 text-xs sm:text-sm truncate">
            发现局域网服务器 <span className="font-mono">{foundServer}</span>
          </span>
          <button
            onClick={() => {
              try { window.location.href = `quicksend://mode?action=client&url=${encodeURIComponent(foundServer)}`; } catch { }
            }}
            className="px-3 py-1 text-xs font-medium bg-white text-indigo-700 rounded-md hover:bg-indigo-50 transition-colors"
          >
            连接
          </button>
          <button
            onClick={() => setFoundServer('')}
            className="px-3 py-1 text-xs font-medium bg-white/15 hover:bg-white/25 rounded-md transition-colors"
          >
            忽略
          </button>
        </div>
      )}
      <div className="max-w-5xl mx-auto px-4 sm:px-6 pt-6 sm:pt-12">

        <div className="flex flex-col lg:flex-row gap-8 items-start">

          {/* --- SIDEBAR (Controls) --- */}
          <aside className="w-full lg:w-72 shrink-0 flex flex-col gap-6 lg:sticky lg:top-8 animate-fade-in z-10">
            <UserProfileCard
              ipAddress={ipAddress}
              username={username}
              isLoggedIn={isLoggedIn}
              onLogin={() => setShowAuthModal(true)}
              onLogout={handleLogout}
              isHost={isHost}
              onOpenSettings={() => setShowSettings(true)}
              version={config?.version}
              build={config?.build}
              accessKey={config?.access_key}
              shareUrl={config?.share_url}
              onRefreshIp={refreshIpConfig}
            />

            <div className="space-y-3">
              <SectionHeader icon={Upload} title="文件传输" />
              <UploadCard
                onUpload={handleUpload}
                onShareText={handleShareText}
                isUploading={isUploading}
                progress={uploadProgress}
                tasks={uploadTasks}
                isLoggedIn={isLoggedIn}
                onLoginRequired={() => setShowAuthModal(true)}
                groups={groups}
                selectedGroupId={activeGroupId}
                onChangeGroup={(id) => setActiveGroupId(id)}
              />
            </div>

            

            <div className="bg-slate-100 rounded-xl p-4 border border-slate-200/50">
              <div className="flex items-center justify-between text-slate-500 mb-2">
                <div className="flex items-center gap-2">
                  <HelpCircle size={14} />
                  <span className="text-xs font-bold uppercase tracking-wider">帮助</span>
                </div>
                {config?.version && (
                    <span className="text-[10px] bg-slate-200 px-1.5 py-0.5 rounded text-slate-600">v{config.version}</span>
                )}
              </div>
              <ul className="space-y-1.5 text-xs text-slate-500 ml-1">
                <li className="flex items-center gap-2">
                  <span className="w-1 h-1 rounded-full bg-slate-400"></span>
                  同一 Wi-Fi 下设备可互传
                </li>
                <li className="flex items-center gap-2">
                  <span className="w-1 h-1 rounded-full bg-slate-400"></span>
                  上传者可管理自己的文件
                </li>
              </ul>
              <a
                href="https://npr2t23ep2.feishu.cn/wiki/NsyVwd8x2ia3xukCP8vcxSYdnc0"
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1.5 mt-3 text-xs font-medium text-slate-700 hover:text-slate-900 transition-colors"
              >
                软件更新&联系作者
                <ExternalLink size={10} />
              </a>
              {(['localhost', '127.0.0.1'].includes((typeof window !== 'undefined' && window.location && window.location.hostname) || '')) && (
                <button
                  onClick={() => {
                    setConfirmationModal({
                      open: true,
                      title: '退出程序',
                      message: '确定退出 QuickSend 吗？',
                      confirmText: '退出',
                      type: 'danger',
                      onConfirm: async () => {
                        try {
                          await fetch('/api/exit', { method: 'POST' });
                          try { window.open('', '_self'); } catch { }
                          try { window.close(); } catch { }
                          setTimeout(() => { try { window.location.replace('about:blank'); } catch { } }, 100);
                        } catch { }
                      }
                    });
                  }}
                  className="mt-3 w-full px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-50"
                >
                  退出程序（仅本机）
                </button>
              )}

              
            </div>
          </aside>

          {/* --- MAIN CONTENT (Files) --- */}
          {(!isHost && config?.mode === 'oneway') ? (
            <main className="flex-1 w-full min-w-0 flex flex-col items-center justify-center text-slate-400 py-20 bg-white rounded-2xl border border-slate-100 shadow-sm h-[calc(100vh-10rem)]">
              <Shield size={48} className="mb-4 text-slate-300" />
              <p className="font-medium text-lg text-slate-600">当前处于单向传输模式</p>
              <p className="text-sm mt-2 text-slate-500">仅支持上传文件，不可查看已分享内容</p>
            </main>
          ) : (
            <main className="flex-1 w-full min-w-0 animate-fade-in" style={{ animationDelay: '0.1s' }}>
              {/* Tab Navigation */}
              <div className="flex items-center gap-3 mb-6 border-b border-slate-200 pb-3">
                <button
                  onClick={() => setActiveTab('files')}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold transition-all ${activeTab === 'files'
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'bg-white text-slate-600 hover:bg-slate-50 border border-slate-200'
                    }`}
                >
                  <HardDrive size={16} />
                  <span>已分享文件</span>
                  <span className={`text-xs px-1.5 py-0.5 rounded ${activeTab === 'files' ? 'bg-slate-700 text-slate-200' : 'bg-slate-100 text-slate-500'
                    }`}>
                    {files.length}
                  </span>
                </button>

                <button
                  onClick={() => setActiveTab('text')}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold transition-all ${activeTab === 'text'
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'bg-white text-slate-600 hover:bg-slate-50 border border-slate-200'
                    }`}
                >
                  <Share2 size={16} />
                  <span>已分享文字</span>
                  <span className={`text-xs px-1.5 py-0.5 rounded ${activeTab === 'text' ? 'bg-slate-700 text-slate-200' : 'bg-slate-100 text-slate-500'
                    }`}>
                    {texts.length}
                  </span>
                </button>
              </div>

              {activeTab === 'files' && (
                <div className="flex items-center gap-3 mb-4">
                  <div className="relative flex-1">
                    <input
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { setSearchQuery(searchInput.trim()); fetchFiles(searchInput.trim()); } }}
                      placeholder="搜索文件（支持模糊）"
                      className="w-full pl-8 pr-8 h-9 bg-white border border-slate-200 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
                    />
                    <Search size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-slate-400" />
                    {searchInput && (
                      <button 
                        onClick={() => { setSearchInput(''); setSearchQuery(''); fetchFiles(''); }}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                  <button onClick={() => { setSearchQuery(searchInput.trim()); fetchFiles(searchInput.trim()); }} className="px-4 h-9 bg-indigo-600 hover:bg-indigo-700 text-white rounded-md text-sm font-medium shadow-sm transition-colors">确认搜索</button>

                  {(isHost || config?.allow_remote_group_create) && (
                    <button
                      onClick={() => setShowGroupModal({ open: true, parent: 'root' })}
                      className="w-9 h-9 flex items-center justify-center bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-md border border-indigo-200 transition-colors"
                      title="新建分组"
                    >
                      <Plus size={18} />
                    </button>
                  )}
                </div>
              )}

              {activeTab === 'files' && (
                <div className="flex flex-col gap-2 mb-4">
                  <GroupCreateModal
                    isOpen={showGroupModal.open}
                    onClose={() => setShowGroupModal({open:false,parent:'root'})}
                    parentId={showGroupModal.parent}
                    groups={groups}
                    onCreated={() => { fetchGroups(); }}
                  />
                  <EditGroupModal
                    isOpen={editGroupModal.open}
                    onClose={() => setEditGroupModal({ open: false, group: null })}
                    group={editGroupModal.group}
                    groups={groups}
                    onUpdate={handleUpdateGroup}
                  />
                  <DeleteGroupModal
                    isOpen={deleteGroupModal.open}
                    onClose={() => setDeleteGroupModal({ open: false, groupId: null })}
                    onConfirm={async (deleteFiles) => {
                      if (deleteGroupModal.groupId) {
                        const id = deleteGroupModal.groupId;
                        const r = await fetch(`/api/groups/${encodeURIComponent(id)}?mode=${deleteFiles ? 'delete_with_files' : 'delete_only'}`, { method: 'DELETE' });
                        if (r.ok) { fetchGroups(); fetchFiles(); }
                      }
                    }}
                  />
                  
                  <GroupTree
                     nodes={groupTreeNodes}
                     files={files}
                     expandedState={groupExpanded}
                     onToggle={(id: string) => setGroupExpanded(prev => ({ ...prev, [id]: !prev[id] }))}
                     isHost={isHost}
                     dragOverId={dragOverGroup}
                     onDragOver={setDragOverGroup}
                     onDragLeave={() => setDragOverGroup(null)}
                     onDrop={handleDrop}
                     onHide={handleHideGroup}
                     onDeleteGroup={handleDeleteGroup}
                     onEditGroup={handleEditGroup}
                     onPinGroup={handlePinGroup}
                     fileCardProps={{
                        currentUser: username,
                        onDelete: handleDelete,
                        onSetPassword: handleSetPassword,
                        onPreview: handlePreview,
                        onSetGroup: () => {},
                        onDownload: handleDownload,
                        onCopyLink: handleCopyLink,
                        groups: groups,
                        isHost: isHost,
                        isLoggedIn: isLoggedIn
                     }}
                  />
                </div>
              )}

              

              {/* Text Tab Content */}
              {activeTab === 'text' && (
                <div className="flex flex-col gap-3 pb-20">
                  {texts.map(item => (
                    <TextCard
                      key={item.id}
                      item={item}
                      currentUser={username}
                      onDelete={handleDeleteText}
                      onSetPassword={handleSetTextPassword}
                      onCopy={handleCopyText}
                      isLoggedIn={isLoggedIn}
                    />
                  ))}
                  {texts.length === 0 && (
                    <div className="text-center py-12 text-slate-400">
                      <p>暂无分享文字</p>
                    </div>
                  )}
                </div>
              )}
            </main>
          )}
        </div>
      </div>
      <InputModal
        isOpen={inputModal.open}
        onClose={() => setInputModal(prev => ({ ...prev, open: false }))}
        title={inputModal.title}
        placeholder={inputModal.placeholder}
        defaultValue={inputModal.defaultValue}
        isPassword={inputModal.isPassword}
        onConfirm={inputModal.onConfirm}
      />
      <ConfirmationModal
        isOpen={confirmationModal.open}
        onClose={() => setConfirmationModal(prev => ({ ...prev, open: false }))}
        title={confirmationModal.title}
        message={confirmationModal.message}
        onConfirm={confirmationModal.onConfirm}
        confirmText={confirmationModal.confirmText}
        cancelText={confirmationModal.cancelText}
        type={confirmationModal.type}
      />
      <Toast message={toast?.message || ''} type={toast?.type} onClose={() => setToast(null)} />
    </div>
    </ToastContext.Provider>
  );
};

export default Home;
