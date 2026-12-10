import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button, Modal, Progress, Spin, Typography, message } from 'antd';
import {
  AppstoreOutlined, ArrowLeftOutlined, AudioOutlined, CheckCircleOutlined,
  ClockCircleOutlined, CloseOutlined, CloudUploadOutlined, CrownOutlined,
  DownOutlined, DownloadOutlined, FileTextOutlined, FolderOutlined,
  HistoryOutlined, LinkOutlined, LogoutOutlined, PictureOutlined, PlayCircleOutlined,
  PlusOutlined, QuestionCircleOutlined, RobotOutlined, ScissorOutlined, SearchOutlined,
  SettingOutlined, TeamOutlined, ThunderboltOutlined, UserOutlined, VideoCameraOutlined,
  FontSizeOutlined,
} from '@ant-design/icons';
import api from '../../services/api';
import { useTheme } from '../../theme/ThemeContext';
import StudioCanvas from './components/StudioCanvas';
import {
  makeStudioNode, normalizeStudioNode, STUDIO_NODE_TYPES,
  type StudioNodeType,
} from './components/StudioTypes';
import type { WFEdge, WFNode, Workflow } from './components/WorkflowTypes';
import { NODE_META } from './components/WorkflowTypes';
import './studio.css';

const { Text } = Typography;

interface RenderStatus {
  status: string;
  progress: number;
  result_url?: string | null;
  error_msg?: string | null;
}

type PanelKey = 'add' | 'workshop' | 'assets' | 'timeline' | 'history' | null;
type ChipKey = 'search' | 'credits' | 'member' | 'profile' | null;

const RAIL: Array<{ key: Exclude<PanelKey, null> | 'cut'; icon: any; label: string }> = [
  { key: 'add', icon: <PlusOutlined />, label: '添加节点' },
  { key: 'workshop', icon: <AppstoreOutlined />, label: '创作工坊' },
  { key: 'assets', icon: <FolderOutlined />, label: '素材库' },
  { key: 'timeline', icon: <ClockCircleOutlined />, label: '时间轴' },
  { key: 'history', icon: <HistoryOutlined />, label: '历史记录' },
  { key: 'cut', icon: <ScissorOutlined />, label: '剪辑' },
];

const NODE_BUTTONS: Array<{ type: StudioNodeType; icon: any; label: string }> = [
  { type: 'text', icon: <FontSizeOutlined />, label: '文本' },
  { type: 'image', icon: <PictureOutlined />, label: '图片' },
  { type: 'video', icon: <VideoCameraOutlined />, label: '视频' },
  { type: 'audio', icon: <AudioOutlined />, label: '音频' },
  { type: 'agent', icon: <RobotOutlined />, label: 'Agent' },
];

const ASSET_FOLDERS: Array<{ label: string; type?: string; tag?: string }> = [
  { label: '全部' },
  { label: '参考素材', tag: '参考' },
  { label: '场景', type: 'scene' },
  { label: '分镜', type: 'video' },
  { label: '风格', tag: '风格' },
  { label: '角色', type: 'character' },
  { label: '文档', tag: '文档' },
  { label: '音乐', type: 'audio' },
];

const WORKSHOP_GROUPS = [
  {
    title: '视频编辑与增强',
    items: ['通用视频编辑', '局部调色', '光影重构', '视频超分', '去字幕', '剪辑', '片段重拍', '切片', '表演迁移', '视频翻译', '音画分离', '智能分离'],
  },
  { title: '图片编辑与增强', items: ['光影重构', '图片超分'] },
];

function parseProjectNodes(raw: any): { nodes: any[]; edges: any[]; schema?: string } {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw || '[]'); } catch { parsed = []; }
  }
  if (parsed && Array.isArray(parsed.nodes)) {
    return { nodes: parsed.nodes, edges: Array.isArray(parsed.edges) ? parsed.edges : [], schema: parsed.schema };
  }
  if (Array.isArray(parsed)) return { nodes: parsed, edges: [] };
  return { nodes: [], edges: [] };
}

const IMAGE_RATIO_SIZE: Record<string, [number, number]> = {
  '1:1': [1024, 1024], '16:9': [1344, 768], '9:16': [768, 1344],
  '3:4': [864, 1152], '4:3': [1152, 864], '2:3': [800, 1200],
};

function taskResultItem(outputData: any): any | null {
  let out = outputData;
  if (typeof out === 'string') {
    try { out = JSON.parse(out || 'null'); } catch { return null; }
  }
  if (Array.isArray(out)) return out.find((x) => x?.url) || null;
  if (out && typeof out === 'object') return (out.url ? out : null);
  return null;
}

function taskResultUrl(outputData: any): string | null {
  return taskResultItem(outputData)?.url || null;
}

/** 历史列表缩略图：优先 360px 缩略图，旧记录回退原图 */
function taskResultThumbUrl(outputData: any): string | null {
  const item = taskResultItem(outputData);
  return item ? (item.thumb_url || item.url) : null;
}

const apiError = (err: any, fallback = '生成失败') =>
  err?.response?.data?.message || err?.message || fallback;

function parseJsonMaybe(raw: any): any {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)); } catch { return null; }
}

function taskTime(raw: any): string {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const ASSET_TYPE_LABEL: Record<string, string> = {
  character: '角色', prop: '道具', scene: '场景', video: '视频', audio: '音频',
};

function assetMediaUrl(a: any): string {
  return String(a?.video_url || a?.image_url || a?.audio_url || '');
}

function assetNodeType(a: any): StudioNodeType {
  if (a?.type === 'video') return 'video';
  if (a?.type === 'audio') return 'audio';
  return 'image';
}

function taskNodeType(t: any): StudioNodeType {
  return t?.type === 'video' ? 'video' : 'image';
}

/** 与后端 CanvasService.buildMainChain 同规则：沿媒体节点之间的连线走主链 */
function mainChain(nodes: WFNode[], edges: WFEdge[]): WFNode[] {
  const media = nodes.filter((n) => n.type === 'image' || n.type === 'video');
  if (!media.length) return [];
  const ids = new Set(media.map((n) => n.id));
  const out = new Map<string, string[]>();
  const inc = new Map<string, string[]>();
  for (const e of edges || []) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from)!.push(e.to);
    if (!inc.has(e.to)) inc.set(e.to, []);
    inc.get(e.to)!.push(e.from);
  }
  const starts = media.filter((n) => !(inc.get(n.id) || []).some((p) => ids.has(p)));
  if (!starts.length) return [...media].sort((a, b) => (a.position?.x ?? 0) - (b.position?.x ?? 0));
  const used = new Set<string>();
  const chain: WFNode[] = [];
  const walk = (id: string) => {
    if (used.has(id)) return;
    used.add(id);
    const node = media.find((n) => n.id === id);
    if (node) chain.push(node);
    for (const next of out.get(id) || []) {
      if (ids.has(next)) { walk(next); break; }
    }
  };
  for (const s of starts) walk(s.id);
  for (const n of media) if (!used.has(n.id)) walk(n.id);
  return chain;
}

/** 轮询单个生成任务，最多 10 分钟；完成返回任务，失败/超时抛错 */
async function waitForGenerationTask(taskId: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let ticks = 0;
    const timer = setInterval(async () => {
      ticks += 1;
      try {
        const { data } = await api.get(`/api/generate/tasks/${taskId}`);
        if (data?.status === 'completed') { clearInterval(timer); resolve(data); }
        else if (data?.status === 'failed') {
          clearInterval(timer);
          reject(new Error(data.error_msg || '生成失败，积分已按规则退还'));
        } else if (ticks >= 300) {
          clearInterval(timer);
          reject(new Error('生成超时，请到「生成历史」查看结果'));
        }
      } catch (err) {
        clearInterval(timer);
        reject(err);
      }
    }, 2000);
  });
}

export default function StudioEditor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { theme, toggleTheme } = useTheme();
  const isNew = id === 'new';

  const [name, setName] = useState('未命名项目');
  const [ratio, setRatio] = useState('9:16');
  const [resolution, setResolution] = useState('720p');
  const [workflow, setWorkflow] = useState<Workflow>({ nodes: [], edges: [], schema: 'studio' });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [projectId, setProjectId] = useState<number | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [render, setRender] = useState<RenderStatus | null>(null);
  const [credits, setCredits] = useState<number | null>(null);
  const [creditRules, setCreditRules] = useState<any>(null);
  const [busyNodeIds, setBusyNodeIds] = useState<string[]>([]);
  const [assets, setAssets] = useState<any[]>([]);
  const [assetKeyword, setAssetKeyword] = useState('');
  const [assetLoading, setAssetLoading] = useState(false);
  const [history, setHistory] = useState<any[]>([]);
  const [historyFilter, setHistoryFilter] = useState('all');
  const [historyLoading, setHistoryLoading] = useState(false);
  const [recentTasks, setRecentTasks] = useState<any[]>([]);
  const [inviteInfo, setInviteInfo] = useState<any>(null);
  const [searchType, setSearchType] = useState('all');
  const [assetTab, setAssetTab] = useState<'project' | 'library'>('library');
  const [assetFilter, setAssetFilter] = useState<{ type?: string; tag?: string; label?: string }>({});
  const [activePanel, setActivePanel] = useState<PanelKey>(null);
  const [chip, setChip] = useState<ChipKey>(null);
  const [showEdges, setShowEdges] = useState(true);
  const [searchText, setSearchText] = useState('');
  const [past, setPast] = useState<Workflow[]>([]);
  const [future, setFuture] = useState<Workflow[]>([]);
  const railUploadRef = useRef<HTMLInputElement>(null);

  const workflowRef = useRef(workflow);
  workflowRef.current = workflow;

  // ── load project ──
  useEffect(() => {
    if (isNew) { setLoading(false); return; }
    let alive = true;
    const load = async () => {
      setRender(null);
      setLoadError(null);
      try {
        const res = await api.get(`/api/canvas/projects/${id}`);
        const p = res.data;
        const parsed = parseProjectNodes(p.nodes);
        const nodes: WFNode[] = parsed.nodes.map((n: any, i: number) =>
          normalizeStudioNode({ ...n, id: String(n.id || `legacy_${i}`) } as WFNode, i),
        );
        if (!alive) return;
        setName(p.name || '未命名项目');
        setRatio(p.ratio || '9:16');
        setResolution(p.resolution || '720p');
        setProjectId(p.id);
        setWorkflow({ nodes, edges: parsed.edges || [], schema: 'studio' });
        if (['rendering', 'completed', 'failed'].includes(p.status)) {
          setRender({ status: p.status, progress: p.progress || 0, result_url: p.result_url, error_msg: p.error_msg });
        }
      } catch (err: any) {
        if (alive) setLoadError(err?.response?.data?.message || err.message || '未知错误');
      } finally {
        if (alive) setLoading(false);
      }
    };
    load();
    return () => { alive = false; };
  }, [id, isNew]);

  // ── credits (real) ──
  const fetchCredits = useCallback(() => {
    api.get('/api/user/profile')
      .then((r) => setCredits(Number(r.data?.credits ?? 0)))
      .catch(() => setCredits(null));
  }, []);
  useEffect(() => {
    fetchCredits();
    api.get('/api/generate/credit-rules')
      .then((r) => setCreditRules(r.data))
      .catch(() => setCreditRules(null));
  }, [fetchCredits]);

  /** 真实积分预估：与 backend GenerateService.estimateCreditCost 同口径 */
  const nodeCost = useCallback((node: WFNode): number => {
    if (!creditRules) return 0;
    const p = node.params || {};
    if (node.type === 'image') {
      const per = Number(creditRules.image_per_image ?? 5);
      const tier = Number(creditRules.image_size_multipliers?.['1K'] ?? 1);
      return per * tier * Math.max(1, Number(p.count) || 1);
    }
    if (node.type === 'video') {
      const res = String(p.resolution || '720P').toLowerCase();
      const key = `video_${res}_per_5s`;
      const base = Number(creditRules[key] ?? 20);
      return base * Math.max(1, Math.ceil((Number(p.seconds) || 5) / 5));
    }
    return 0;
  }, [creditRules]);

  // ── 素材库：资产库真实数据 ──
  const fetchAssets = useCallback(async () => {
    setAssetLoading(true);
    try {
      const { data } = await api.get('/api/global-assets', {
        params: {
          keyword: assetKeyword.trim() || undefined,
          type: assetFilter.type || undefined,
          tag: assetFilter.tag || undefined,
          limit: 50,
        },
      });
      setAssets(data?.items || []);
    } catch { setAssets([]); }
    setAssetLoading(false);
  }, [assetKeyword, assetFilter]);
  useEffect(() => {
    if (activePanel !== 'assets' || assetTab !== 'library') return;
    const timer = setTimeout(fetchAssets, 220);
    return () => clearTimeout(timer);
  }, [activePanel, assetTab, fetchAssets]);

  // ── 历史记录：生成任务真实数据 ──
  const fetchHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const { data } = await api.get('/api/generate/tasks', {
        params: { page: 1, limit: 40, type: historyFilter === 'all' ? '' : historyFilter },
      });
      setHistory(data?.items || []);
    } catch { setHistory([]); }
    setHistoryLoading(false);
  }, [historyFilter]);
  useEffect(() => { if (activePanel === 'history') fetchHistory(); }, [activePanel, fetchHistory]);

  // ── 积分弹窗：最近消耗（生成任务 credit_cost）+ 邀请奖励 ──
  useEffect(() => {
    if (chip !== 'credits') return;
    api.get('/api/generate/tasks', { params: { page: 1, limit: 6 } })
      .then(({ data }) => setRecentTasks(data?.items || []))
      .catch(() => setRecentTasks([]));
    api.get('/api/user/invite')
      .then(({ data }) => setInviteInfo(data))
      .catch(() => setInviteInfo(null));
  }, [chip]);

  // ── render progress poll ──
  useEffect(() => {
    if (!render || render.status !== 'rendering' || !projectId) return;
    let fails = 0;
    const timer = setInterval(async () => {
      try {
        const res = await api.get(`/api/canvas/projects/${projectId}/export`);
        fails = 0;
        setRender(res.data);
        if (res.data.status === 'completed' || res.data.status === 'failed') {
          message[res.data.status === 'completed' ? 'success' : 'error'](
            res.data.status === 'completed' ? '渲染完成' : `渲染失败：${res.data.error_msg || '未知错误'}`,
          );
          clearInterval(timer);
        }
      } catch {
        fails += 1;
        if (fails >= 3) { message.error('渲染状态获取失败，请稍后刷新'); clearInterval(timer); }
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [render?.status, projectId]);

  // ── history ──
  const takeSnapshot = useCallback(() => {
    setPast((p) => [...p.slice(-29), workflowRef.current]);
    setFuture([]);
  }, []);
  const undo = useCallback(() => {
    setPast((p) => {
      if (!p.length) return p;
      const prev = p[p.length - 1];
      setFuture((f) => [workflowRef.current, ...f].slice(0, 30));
      setWorkflow(prev);
      return p.slice(0, -1);
    });
  }, []);
  const redo = useCallback(() => {
    setFuture((f) => {
      if (!f.length) return f;
      const next = f[0];
      setPast((p) => [...p, workflowRef.current].slice(-30));
      setWorkflow(next);
      return f.slice(1);
    });
  }, []);

  // ── node operations ──
  const updateNode = useCallback((nodeId: string, patch: Partial<WFNode>) => {
    setWorkflow((wf) => ({ ...wf, nodes: wf.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)) }));
  }, []);

  const removeNode = useCallback((nodeId: string) => {
    setWorkflow((wf) => ({
      ...wf,
      nodes: wf.nodes.filter((n) => n.id !== nodeId),
      edges: wf.edges.filter((e) => e.from !== nodeId && e.to !== nodeId),
    }));
    setSelectedIds([]);
  }, []);

  const addNode = useCallback((type: StudioNodeType, pos: { x: number; y: number }): WFNode => {
    const node = makeStudioNode(type, pos);
    setWorkflow((wf) => ({ ...wf, nodes: [...wf.nodes, node] }));
    setSelectedIds([node.id]);
    setActivePanel(null);
    return node;
  }, []);

  /** 素材库 / 生成历史一键回填：新建节点 + 写入 source，回到原浮层方便连续添加 */
  const backfillNode = useCallback((opts: {
    type: StudioNodeType; url: string; kind: string;
    refId?: number; name?: string; prompt?: string;
    duration?: number; params?: Record<string, any>;
  }) => {
    const fromPanel = activePanel;
    const fresh = makeStudioNode(opts.type, { x: 0, y: 0 });
    takeSnapshot();
    const node = addNode(opts.type, {
      x: 180 + (workflow.nodes.length % 3) * 420,
      y: 110 + Math.floor(workflow.nodes.length / 3) * 400,
    });
    updateNode(node.id, {
      source: {
        kind: opts.kind,
        url: opts.url,
        ...(opts.refId !== undefined ? { ref_id: Number(opts.refId) } : {}),
      },
      duration: Number(opts.duration) > 0 ? Number(opts.duration) : fresh.duration,
      params: {
        ...fresh.params,
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
        ...(opts.name ? { file_name: opts.name } : {}),
        ...(opts.params || {}),
      },
    });
    setActivePanel(fromPanel);
    message.success(`已添加${NODE_META[opts.type]?.label || ''}节点并回填素材`);
  }, [activePanel, addNode, takeSnapshot, updateNode, workflow.nodes.length]);

  const handleUpload = useCallback(async (nodeId: string, _type: StudioNodeType, file: File) => {
    setSaving(true);
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await api.post('/api/media/upload', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      const node = workflowRef.current.nodes.find((n) => n.id === nodeId);
      updateNode(nodeId, {
        source: { kind: 'upload', url: res.data.url },
        params: { ...(node?.params || {}), file_name: res.data.original_name || file.name },
      });
      message.success('上传成功');
    } catch (err: any) {
      message.error('上传失败：' + (err?.response?.data?.message || err.message));
    } finally {
      setSaving(false);
    }
  }, [updateNode]);

  const handleGenerate = useCallback(async (node: WFNode) => {
    if (busyNodeIds.includes(node.id)) return;
    const p = node.params || {};
    const setBusy = (v: boolean) => setBusyNodeIds((ids) =>
      v ? [...ids, node.id] : ids.filter((id) => id !== node.id),
    );
    const currentParams = () => workflowRef.current.nodes.find((n) => n.id === node.id)?.params || p;

    const confirmCost = (cost: number) => new Promise<boolean>((resolve) => {
      Modal.confirm({
        title: '确认生成',
        content: (
          <div style={{ fontSize: 13, lineHeight: 1.8 }}>
            本次预计消耗 <b style={{ color: '#a855f7' }}>{cost}</b> 积分，当前可用 <b>{credits ?? '—'}</b> 分。<br />
            确认后立即提交生成任务；失败会按规则退还积分。
          </div>
        ),
        okText: '确认生成', cancelText: '取消',
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });

    const submitTask = async (endpoint: string, payload: any, cost: number) => {
      if (!(await confirmCost(cost))) return;
      setBusy(true);
      try {
        const { data } = await api.post(endpoint, payload);
        if (!data?.taskId) throw new Error('生成任务提交失败');
        message.success('生成任务已提交，正在生成…');
        const task = await waitForGenerationTask(data.taskId);
        const url = taskResultUrl(task.output_data);
        if (!url) throw new Error('生成完成但未找到结果地址');
        updateNode(node.id, {
          source: { kind: 'generated', ref_id: data.taskId, url },
          params: { ...currentParams(), task_id: data.taskId },
        });
        message.success('已生成并回填到节点');
        fetchCredits();
      } catch (err: any) {
        message.error(apiError(err));
      } finally {
        setBusy(false);
      }
    };

    try {
      if (node.type === 'text') {
        const prompt = String(p.text || '').trim();
        if (!prompt) { message.warning('请先输入要生成的内容'); return; }
        setBusy(true);
        try {
          const { data } = await api.post('/api/canvas/nodes/text', { prompt, maxChars: 10000 });
          updateNode(node.id, { params: { ...currentParams(), text: String(data.text || '') } });
          message.success('文本已生成');
        } finally { setBusy(false); }
        return;
      }

      if (node.type === 'agent') {
        const prompt = String(p.prompt || '').trim();
        if (!prompt) { message.warning('请先描述你想让 Agent 搭建的内容'); return; }
        setBusy(true);
        try {
          const { data } = await api.post('/api/canvas/agent/plan', { prompt });
          const planNodes: any[] = Array.isArray(data?.nodes) ? data.nodes : [];
          if (planNodes.length === 0) throw new Error('方案里没有可搭建的节点');
          Modal.confirm({
            title: 'Agent 搭建方案',
            width: 560,
            content: (
              <div style={{ fontSize: 13, lineHeight: 1.9 }}>
                <div>{data.summary || `已规划 ${planNodes.length} 个节点`}</div>
                <ul style={{ margin: '8px 0', paddingLeft: 20 }}>
                  {planNodes.map((n: any, i: number) => (
                    <li key={i}>{NODE_META[n.type as keyof typeof NODE_META]?.label || n.type}：{String(n.prompt || n.params?.text || '').slice(0, 60)}</li>
                  ))}
                </ul>
                <div style={{ color: '#7d8695', fontSize: 12 }}>确认后只搭建节点骨架；素材生成需再点生成并确认积分。</div>
              </div>
            ),
            okText: '确认搭建', cancelText: '再想想',
            onOk: () => {
              takeSnapshot();
              const created = planNodes.map((n: any, i: number) => {
                const base = makeStudioNode(n.type, n.position, i + Math.floor(Date.now() % 100000));
                return { ...base, params: { ...base.params, ...(n.params || {}) } };
              });
              setWorkflow((wf) => ({ ...wf, nodes: [...wf.nodes, ...created] }));
              setSelectedIds(created.map((n) => n.id));
              message.success(`已搭建 ${created.length} 个节点`);
            },
          });
        } finally { setBusy(false); }
        return;
      }

      if (node.type === 'image') {
        const prompt = String(p.prompt || '').trim();
        if (!prompt) { message.warning('请先描述你想生成的画面'); return; }
        const mode = p.mode || 'text2image';
        const [width, height] = IMAGE_RATIO_SIZE[String(p.ratio || '1:1')] || IMAGE_RATIO_SIZE['1:1'];
        if (mode === 'text2image') {
          await submitTask('/api/generate/text-to-image', {
            prompt, num_images: Number(p.count) || 1, image_size: '1K',
            width, height, model: p.model,
          }, nodeCost(node));
        } else {
          if (!node.source?.url) { message.warning('图生图 / 参考图请先上传或生成一张图片'); return; }
          await submitTask('/api/generate/image-to-image', {
            images: [node.source.url], prompt, ratio: p.ratio || '1:1', model: p.model,
          }, nodeCost(node));
        }
        return;
      }

      if (node.type === 'video') {
        const prompt = String(p.prompt || '').trim();
        if (!prompt) { message.warning('请先描述你想生成的画面'); return; }
        const mode = p.mode || 'image2video';
        const imageUrl = node.source?.url || '';
        if (mode === 'image2video' && !imageUrl) {
          message.warning('图生视频请先上传或生成一张图片'); return;
        }
        const payload: any = {
          prompt,
          ratio: p.ratio || '16:9',
          resolution: String(p.resolution || '720P').toLowerCase(),
          duration: Number(p.seconds) || 5,
        };
        const endpoint = mode === 'image2video' ? '/api/generate/image-to-video' : '/api/generate/text-to-video';
        if (mode === 'image2video') payload.image_url = imageUrl;
        await submitTask(endpoint, payload, nodeCost(node));
        return;
      }

      message.warning('该节点当前不支持生成');
    } catch (err: any) {
      message.error(apiError(err));
    }
  }, [busyNodeIds, credits, fetchCredits, nodeCost, takeSnapshot, updateNode]);

  const persist = useCallback(async (): Promise<number | null> => {
    const payload = {
      name, ratio, resolution,
      nodes: JSON.stringify(workflowRef.current),
      bgm_url: null,
    };
    if (projectId) {
      await api.put(`/api/canvas/projects/${projectId}`, payload);
      return projectId;
    }
    const res = await api.post('/api/canvas/projects', payload);
    setProjectId(res.data.id);
    return res.data.id;
  }, [name, ratio, resolution, projectId]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const pid = await persist();
      message.success('已保存');
      if (isNew && pid) navigate(`/canvas/editor/${pid}`, { replace: true });
    } catch (err: any) {
      message.error('保存失败：' + (err?.response?.data?.message || err.message));
    } finally {
      setSaving(false);
    }
  }, [isNew, navigate, persist]);

  const handleRender = useCallback(async () => {
    const usable = workflow.nodes.filter((n) =>
      (n.type === 'text' && String(n.params?.text || '').trim()) ||
      ((n.type === 'image' || n.type === 'video') && n.source?.url),
    );
    if (usable.length === 0) { message.warning('请先添加文本 / 图片 / 视频节点并填写内容'); return; }
    setSaving(true);
    try {
      const pid = await persist();
      if (isNew && pid) navigate(`/canvas/editor/${pid}`, { replace: true });
      await api.post(`/api/canvas/projects/${pid}/render`);
      setRender({ status: 'rendering', progress: 0 });
      message.success('开始渲染');
    } catch (err: any) {
      message.error('渲染启动失败：' + (err?.response?.data?.message || err.message));
    } finally {
      setSaving(false);
    }
  }, [isNew, navigate, persist, workflow.nodes]);

  // Ctrl+S
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); handleSave(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleSave]);

  const searchResults = useMemo(() => {
    const kw = searchText.trim().toLowerCase();
    let all = workflow.nodes.filter((n) => STUDIO_NODE_TYPES.includes(n.type as StudioNodeType));
    if (searchType !== 'all') all = all.filter((n) => n.type === searchType);
    if (!kw) return all;
    return all.filter((n) =>
      `${NODE_META[n.type]?.label || ''} ${n.params?.text || ''} ${n.params?.prompt || ''}`.toLowerCase().includes(kw),
    );
  }, [searchText, searchType, workflow.nodes]);

  // ── 时间轴：主链顺序与后端渲染一致，时长取节点顶层 duration ──
  const timelineChain = useMemo(
    () => mainChain(workflow.nodes, workflow.edges).filter((n) => n.source?.url),
    [workflow],
  );
  const audioClips = useMemo(
    () => workflow.nodes.filter((n) => n.type === 'audio' && n.source?.url),
    [workflow.nodes],
  );
  const clipDuration = (n: WFNode) => Math.min(15, Math.max(1, Number(n.duration) || 3));
  const timelineTotal = timelineChain.reduce((sum, n) => sum + clipDuration(n), 0);

  const changeClipDuration = useCallback((node: WFNode, delta: number) => {
    takeSnapshot();
    const next = Math.min(15, Math.max(1, Math.round((clipDuration(node) + delta) * 10) / 10));
    updateNode(node.id, { duration: next });
  }, [takeSnapshot, updateNode]);

  /** 调整主链顺序：只重建媒体节点之间的连线，保留 text/agent → media 的依赖边 */
  const reorderClip = useCallback((nodeId: string, dir: -1 | 1) => {
    const ids = timelineChain.map((n) => n.id);
    const i = ids.indexOf(nodeId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const mediaIds = new Set(workflow.nodes
      .filter((n) => n.type === 'image' || n.type === 'video')
      .map((n) => n.id));
    takeSnapshot();
    setWorkflow((wf) => ({
      ...wf,
      edges: [
        ...wf.edges.filter((e) => !(mediaIds.has(e.from) && mediaIds.has(e.to))),
        ...ids.slice(0, -1).map((from, k) => ({
          id: `studio_chain_${from}_${ids[k + 1]}`, from, to: ids[k + 1],
        })),
      ],
    }));
    message.success('片段顺序已调整');
  }, [takeSnapshot, timelineChain, workflow.nodes]);

  const railClick = (key: PanelKey | 'cut') => {
    if (key === 'cut') { navigate('/canvas/cut'); return; }
    setActivePanel((prev) => (prev === key ? null : key));
    setChip(null);
  };

  const addFromRail = (type: StudioNodeType) => {
    takeSnapshot();
    addNode(type, { x: 160 + (workflow.nodes.length % 3) * 420, y: 90 + Math.floor(workflow.nodes.length / 3) * 400 });
  };

  const uploadFromRail = async (file: File) => {
    const type: StudioNodeType = /\.(mp4|webm|mov)(\?|$)/i.test(file.name) ? 'video'
      : /\.(mp3|wav|m4a|aac|ogg|flac)(\?|$)/i.test(file.name) ? 'audio' : 'image';
    takeSnapshot();
    const node = addNode(type, { x: 180 + (workflow.nodes.length % 3) * 420, y: 110 + Math.floor(workflow.nodes.length / 3) * 400 });
    await handleUpload(node.id, type, file);
  };

  if (loading) {
    return <div className="studio-loading"><Spin size="large" /></div>;
  }
  if (loadError) {
    return (
      <div className="studio-loading">
        <div className="studio-load-error">
          <div style={{ fontSize: 36, marginBottom: 12 }}>⚠️</div>
          <Text strong>项目加载失败</Text>
          <div className="studio-load-error__msg">{loadError}</div>
          <Button onClick={() => navigate('/canvas')}>返回画布列表</Button>
        </div>
      </div>
    );
  }

  return (
    <div className={`studio-app studio-app--${theme}`}>
      {/* ── 顶部栏 ── */}
      <div className="studio-top">
        <button className="studio-top__back" title="返回画布列表" onClick={() => navigate('/canvas')}><ArrowLeftOutlined /></button>
        <input className="studio-top__name" value={name} onChange={(e) => setName(e.target.value)} placeholder="未命名项目" />
        <span className="studio-top__meta">{workflow.nodes.filter((n) => STUDIO_NODE_TYPES.includes(n.type as StudioNodeType)).length} 节点 · {workflow.edges.length} 连线</span>
        <div className="studio-top__spacer" />
        <button className={`studio-chip ${chip === 'search' ? 'is-active' : ''}`} title="搜索画布" onClick={() => setChip(chip === 'search' ? null : 'search')}><SearchOutlined /></button>
        <button className={`studio-chip studio-chip--credits ${chip === 'credits' ? 'is-active' : ''}`} onClick={() => setChip(chip === 'credits' ? null : 'credits')}>
          <ThunderboltOutlined /> {credits ?? '—'}
        </button>
        <button className={`studio-chip studio-chip--member ${chip === 'member' ? 'is-active' : ''}`} onClick={() => setChip(chip === 'member' ? null : 'member')}>Origin 会员</button>
        <button className={`studio-chip studio-chip--profile ${chip === 'profile' ? 'is-active' : ''}`} onClick={() => setChip(chip === 'profile' ? null : 'profile')}>
          <UserOutlined /> <DownOutlined />
        </button>
      </div>

      {render?.status === 'rendering' && (
        <div className="studio-render-strip"><Progress percent={render.progress || 0} status="active" size="small" strokeColor="#a855f7" /></div>
      )}
      {render?.status === 'failed' && (
        <div className="studio-render-failed">渲染失败：{render.error_msg}</div>
      )}

      <div className="studio-main">
        {/* ── 左侧竖轨 ── */}
        <div className="studio-rail">
          {RAIL.map((item) => (
            <button
              key={item.key}
              className={`studio-rail__btn ${activePanel === item.key ? 'is-active' : ''}`}
              title={item.label}
              onClick={() => railClick(item.key)}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>

        {/* ── 浮层 ── */}
        {activePanel && (
          <div className="studio-flyout">
            <div className="studio-flyout__head">
              <strong>{RAIL.find((r) => r.key === activePanel)?.label}</strong>
              <button title="关闭" onClick={() => setActivePanel(null)}><CloseOutlined /></button>
            </div>

            {activePanel === 'add' && (
              <div className="studio-flyout__body">
                <div className="studio-flyout__group">添加节点</div>
                <div className="studio-add-list">
                  {NODE_BUTTONS.map((b) => (
                    <button
                      key={b.type}
                      data-studio-add={b.type}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/json', JSON.stringify({ __studio_node: b.type }));
                        e.dataTransfer.effectAllowed = 'copy';
                      }}
                      onClick={() => addFromRail(b.type)}
                    >
                      <span style={{ color: NODE_META[b.type].color }}>{b.icon}</span> {b.label}
                    </button>
                  ))}
                </div>
                <div className="studio-flyout__group">外部来源</div>
                <button className="studio-flyout__row" onClick={() => message.info('飞书云文档接入下一阶段开放')}><LinkOutlined /> 飞书云文档</button>
                <button className="studio-flyout__row" onClick={() => message.info('飞书云盘接入下一阶段开放')}><FolderOutlined /> 飞书云盘</button>
                <div className="studio-flyout__group">上传</div>
                <button className="studio-flyout__row" onClick={() => railUploadRef.current?.click()}><CloudUploadOutlined /> 上传本地图片 / 视频</button>
              </div>
            )}

            {activePanel === 'workshop' && (
              <div className="studio-flyout__body">
                <input className="studio-flyout__search" placeholder="搜索功能" onChange={(e) => setSearchText(e.target.value)} />
                {WORKSHOP_GROUPS.map((g) => (
                  <div key={g.title} className="studio-workshop-group">
                    <div className="studio-flyout__group">{g.title}</div>
                    <div className="studio-workshop-grid">
                      {g.items
                        .filter((it) => !searchText.trim() || it.includes(searchText.trim()))
                        .map((it) => (
                          <button key={it} onClick={() => message.info(`${it}：即将支持`)}>
                            <FileTextOutlined /> {it}
                          </button>
                        ))}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {activePanel === 'assets' && (
              <div className="studio-flyout__body">
                <div className="studio-assets-tabs">
                  <button className={assetTab === 'project' ? 'is-active' : ''} onClick={() => setAssetTab('project')}>本项目</button>
                  <button className={assetTab === 'library' ? 'is-active' : ''} onClick={() => setAssetTab('library')}>资产库</button>
                </div>
                {assetTab === 'library' ? (
                  <>
                    <input
                      className="studio-flyout__search" placeholder="搜索资产名称"
                      value={assetKeyword} onChange={(e) => setAssetKeyword(e.target.value)}
                    />
                    <div className="studio-asset-folders">
                      {ASSET_FOLDERS.map((f) => (
                        <button
                          key={f.label}
                          className={assetFilter.label === f.label ? 'is-active' : ''}
                          onClick={() => setAssetFilter({ type: f.type, tag: f.tag, label: f.label })}
                        ><FolderOutlined /> {f.label}</button>
                      ))}
                    </div>
                    {assetLoading ? (
                      <div className="studio-list-state"><Spin size="small" /> 加载资产…</div>
                    ) : assets.length === 0 ? (
                      <div className="studio-list-state">暂无资产，可上传本地素材</div>
                    ) : (
                      <div className="studio-media-list">
                        {assets.map((a: any) => {
                          const url = assetMediaUrl(a);
                          const type = assetNodeType(a);
                          return (
                            <div key={a.id} className="studio-media-item" data-studio-asset={a.id}>
                              <div className="studio-media-item__thumb">
                                {type === 'image' && url ? <img src={url} alt={a.name || ''} /> :
                                  type === 'video' && url ? <video src={url} muted preload="metadata" /> :
                                    <AudioOutlined />}
                              </div>
                              <div className="studio-media-item__info">
                                <b title={a.name}>{a.name || '未命名资产'}</b>
                                <small>{ASSET_TYPE_LABEL[a.type] || a.type || '素材'}</small>
                              </div>
                              <button
                                title="回填到画布" data-asset-backfill={a.id}
                                onClick={() => url && backfillNode({
                                  type, url, kind: 'asset', refId: a.id,
                                  name: a.name, prompt: a.prompt_cn || a.prompt || '',
                                  duration: type === 'video' ? 5 : 3,
                                })}
                              ><PlusOutlined /></button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="studio-media-list">
                    {workflow.nodes.filter((n) => n.source?.url).length === 0 && (
                      <div className="studio-list-state">本项目还没有素材，先在画布上传或生成</div>
                    )}
                    {workflow.nodes.filter((n) => n.source?.url).map((n) => (
                      <button
                        key={n.id} className="studio-media-item studio-media-item--row"
                        onClick={() => { setSelectedIds([n.id]); setActivePanel(null); }}
                      >
                        <div className="studio-media-item__thumb">
                          {n.type === 'image' ? <img src={n.source!.url} alt="" /> :
                            n.type === 'video' ? <video src={n.source!.url} muted preload="metadata" /> :
                              <AudioOutlined />}
                        </div>
                        <div className="studio-media-item__info">
                          <b>{NODE_META[n.type]?.label || n.type}节点</b>
                          <small>{n.params?.file_name || n.params?.prompt || '点击定位'}</small>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
                <button className="studio-flyout__row" onClick={() => railUploadRef.current?.click()}><CloudUploadOutlined /> 上传本地图片 / 视频</button>
              </div>
            )}

            {activePanel === 'timeline' && (
              <div className="studio-flyout__body studio-flyout__body--wide">
                <div className="studio-timeline-head">
                  <strong>时间轴 · {timelineChain.length} 个片段</strong>
                  <span>总时长 {timelineTotal.toFixed(1)}s · 排序 / 时长 / 渲染</span>
                </div>
                <div className="studio-timeline-ruler">
                  {Array.from({ length: Math.max(6, Math.ceil(timelineTotal / 3) + 1) }, (_, i) => (
                    <span key={i}>00:{String(i * 3).padStart(2, '0')}</span>
                  ))}
                </div>
                <div className="studio-timeline-track studio-timeline-track--video">
                  {timelineChain.length === 0 ? (
                    <span>把图片 / 视频节点连成主链即可预览</span>
                  ) : timelineChain.map((n, i) => (
                    <div
                      key={n.id} className="studio-timeline-clip"
                      data-timeline-clip={n.id}
                      style={{ flexGrow: clipDuration(n) }}
                    >
                      <b>{i + 1}. {NODE_META[n.type]?.label || n.type}</b>
                      <small>{clipDuration(n)}s</small>
                      <div className="studio-timeline-clip__tools">
                        <button title="前移" disabled={i === 0} onClick={() => reorderClip(n.id, -1)}>←</button>
                        <button title="减少 0.5 秒" onClick={() => changeClipDuration(n, -0.5)}>−</button>
                        <button title="增加 0.5 秒" onClick={() => changeClipDuration(n, 0.5)}>＋</button>
                        <button title="后移" disabled={i === timelineChain.length - 1} onClick={() => reorderClip(n.id, 1)}>→</button>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="studio-timeline-track studio-timeline-track--audio">
                  <span className="studio-timeline-track__label">音频轨</span>
                  {audioClips.length === 0 ? <span>暂无音频，上传后在此叠加</span> : audioClips.map((n) => (
                    <span key={n.id} className="studio-timeline-audio-clip">
                      <AudioOutlined /> {n.params?.file_name || '音频'}
                    </span>
                  ))}
                </div>
                <div className="studio-timeline-actions">
                  <button onClick={handleSave} disabled={saving}>保存时间轴</button>
                  <button className="is-primary" onClick={handleRender} disabled={saving || render?.status === 'rendering'}>导出渲染</button>
                </div>
              </div>
            )}

            {activePanel === 'history' && (
              <div className="studio-flyout__body">
                <div className="studio-history-filters">
                  {([['all', '全部'], ['image', '图片'], ['video', '视频'], ['audio', '音频']] as const).map(([v, label]) => (
                    <button key={v} className={historyFilter === v ? 'is-active' : ''} onClick={() => setHistoryFilter(v)}>{label}</button>
                  ))}
                </div>
                {historyFilter === 'audio' ? (
                  <div className="studio-list-state">音频节点仅支持本地上传，暂无生成记录</div>
                ) : historyLoading ? (
                  <div className="studio-list-state"><Spin size="small" /> 加载记录…</div>
                ) : history.length === 0 ? (
                  <div className="studio-history-empty"><HistoryOutlined /><span>暂无记录</span></div>
                ) : (
                  <div className="studio-media-list">
                    {history.map((t: any) => {
                      const url = taskResultUrl(t.output_data);
                      const thumbUrl = taskResultThumbUrl(t.output_data);
                      const type = taskNodeType(t);
                      const input = parseJsonMaybe(t.input_data) || {};
                      const prompt = String(input.prompt_cn || input.prompt || '');
                      const status = { pending: '排队中', processing: '生成中', completed: '已完成', failed: '失败' }[String(t.status)] || t.status;
                      return (
                        <div key={t.id} className="studio-media-item" data-studio-history={t.id}>
                          <div className="studio-media-item__thumb">
                            {(type === 'image' ? thumbUrl : t.cover_url) ?
                              <img src={(type === 'image' ? thumbUrl : t.cover_url) as string} alt="" /> : <PlayCircleOutlined />}
                          </div>
                          <div className="studio-media-item__info">
                            <b>{type === 'image' ? '图片' : '视频'} · {status}</b>
                            <small>{taskTime(t.created_at)} · {t.credit_cost || 0} 分{prompt ? ` · ${prompt.slice(0, 20)}` : ''}</small>
                          </div>
                          <button
                            title="回填到画布" data-history-backfill={t.id} disabled={!url}
                            onClick={() => url && backfillNode({
                              type, url, kind: 'generated', refId: t.id, prompt,
                              duration: type === 'video' ? Number(input.duration) || 5 : 3,
                              params: { task_id: t.id, ratio: input.ratio, resolution: input.resolution },
                            })}
                          ><PlusOutlined /></button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ── 画布 ── */}
        <StudioCanvas
          workflow={workflow}
          selectedIds={selectedIds}
          onSelect={setSelectedIds}
          onChange={setWorkflow}
          onUpdateNode={updateNode}
          onRemove={removeNode}
          onAddNode={addNode}
          onUpload={handleUpload}
          onGenerate={handleGenerate}
          busyNodeIds={busyNodeIds}
          nodeCost={nodeCost}
          onSnapshot={takeSnapshot}
          onUndo={undo}
          onRedo={redo}
          canUndo={past.length > 0}
          canRedo={future.length > 0}
          showEdges={showEdges}
          onToggleEdges={() => setShowEdges((v) => !v)}
          mode={theme}
          onToggleTheme={toggleTheme}
          onRequestAdd={() => setActivePanel('add')}
        />

        {/* ── 右侧操作 ── */}
        <div className="studio-side-actions">
          <button title="保存" onClick={handleSave} disabled={saving}>{saving ? <Spin size="small" /> : <CheckCircleOutlined />}<span>保存</span></button>
          <button title="导出渲染" onClick={handleRender} disabled={saving || render?.status === 'rendering'}><PlayCircleOutlined /><span>渲染</span></button>
          {render?.status === 'completed' && render.result_url && (
            <button title="下载成片"><a href={render.result_url} download><DownloadOutlined /><span>下载</span></a></button>
          )}
          <button title="使用教程" onClick={() => Modal.info({
            title: '画布使用教程',
            width: 560,
            content: (
              <div style={{ lineHeight: 1.9, fontSize: 13 }}>
                左键点选 / 拖动节点；空白处拉框多选；右键拖动画布；滚轮缩放；右侧圆点拖到左侧圆点连线。<br />
                左侧「＋」添加五类节点，底部工具栏可切换选择 / 拖动 / 缩放 / 明暗 / 撤销重做。<br />
                音频节点当前仅支持上传；文本 / 图片 / 视频的生成接口将在下一阶段接入。
              </div>
            ),
          })}><QuestionCircleOutlined /><span>教程</span></button>
          <button title="旧版编辑器" onClick={() => navigate(`/canvas/legacy/${id || ''}`)}><SettingOutlined /><span>旧版</span></button>
        </div>
      </div>

      <input
        ref={railUploadRef} type="file" accept="image/*,video/*,audio/*" hidden
        onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadFromRail(f); e.target.value = ''; }}
      />

      {/* ── 右上胶囊浮层 ── */}
      {chip && (
        <div className="studio-chip-layer" onClick={() => setChip(null)}>
          <div className={`studio-chip-panel studio-chip-panel--${chip}`} onClick={(e) => e.stopPropagation()}>
            {chip === 'search' && (
              <>
                <div className="studio-chip-panel__head"><strong>搜索画布</strong><button onClick={() => setChip(null)}><CloseOutlined /></button></div>
                <input className="studio-flyout__search" placeholder="搜索节点名称…" value={searchText} onChange={(e) => setSearchText(e.target.value)} />
                <div className="studio-search-filters">
                  {([['all', '全部'], ['image', '图片'], ['video', '视频'], ['audio', '音频'], ['text', '文字']] as const).map(([v, label]) => (
                    <button key={v} className={searchType === v ? 'is-active' : ''} onClick={() => setSearchType(v)}>{label}</button>
                  ))}
                </div>
                <div className="studio-search-list">
                  {searchResults.length === 0 ? <span>未找到节点</span> : searchResults.map((n) => (
                    <button key={n.id} onClick={() => { setSelectedIds([n.id]); setChip(null); }}>
                      {NODE_META[n.type]?.label || n.type} · {n.params?.text || n.params?.prompt || '未填写'}
                    </button>
                  ))}
                </div>
              </>
            )}
            {chip === 'credits' && (
              <>
                <div className="studio-chip-panel__head"><strong>积分详情</strong><button onClick={() => setChip(null)}><CloseOutlined /></button></div>
                <div className="studio-credits-summary">
                  <div><small>当前积分</small><b>{credits ?? '—'}</b></div>
                  <Button type="primary" size="small" onClick={() => navigate('/order')}>购买积分</Button>
                </div>
                <div className="studio-credits-note">
                  图片 {creditRules?.image_per_image ?? 5} 分 / 张（1K）；视频 {creditRules?.video_720p_per_5s ?? 20} 分 / 5 秒（720P），按档位实时计算。
                </div>
                <div className="studio-credits-section">最近消耗</div>
                {recentTasks.length === 0 ? (
                  <div className="studio-list-state">暂无生成记录</div>
                ) : recentTasks.map((t: any) => (
                  <div key={t.id} className="studio-credit-row">
                    <span>{t.type === 'video' ? '视频' : '图片'} · {taskTime(t.created_at)}</span>
                    <b>-{t.credit_cost || 0}</b>
                  </div>
                ))}
                <div className="studio-credits-section">邀请奖励</div>
                <div className="studio-credit-row">
                  <span>已邀请 {inviteInfo?.invited_count ?? 0} 人 · 每人 +{inviteInfo?.reward ?? 50} 分</span>
                  <b>+{(inviteInfo?.invited_count ?? 0) * (inviteInfo?.reward ?? 50)}</b>
                </div>
                {inviteInfo?.share_url && (
                  <Button
                    size="small" block style={{ marginTop: 8 }}
                    onClick={() => {
                      const link = `${window.location.origin}${inviteInfo.share_url}`;
                      if (navigator.clipboard?.writeText) {
                        navigator.clipboard.writeText(link).then(() => message.success('邀请链接已复制'));
                      } else message.info(link);
                    }}
                  >复制邀请链接</Button>
                )}
              </>
            )}
            {chip === 'member' && (
              <>
                <div className="studio-chip-panel__head"><strong>会员方案</strong><button onClick={() => setChip(null)}><CloseOutlined /></button></div>
                <div className="studio-member-list">
                  {['Origin', 'Lite', 'Pro', 'Max', 'Ultra'].map((plan, i) => (
                    <div key={plan} className={i === 0 ? 'is-current' : ''}><CrownOutlined /> {plan}<span>{i === 0 ? '当前' : '敬请期待'}</span></div>
                  ))}
                </div>
              </>
            )}
            {chip === 'profile' && (
              <div className="studio-profile-menu">
                <div className="studio-profile-user"><UserOutlined /><span>我的账号</span></div>
                <button onClick={() => navigate('/user')}><SettingOutlined /> 账号设置</button>
                <button onClick={() => navigate('/user')}><TeamOutlined /> 团队管理</button>
                <button onClick={() => message.info('客服入口下一阶段接入')}><QuestionCircleOutlined /> 联系客服</button>
                <button onClick={() => message.info('更新日志下一阶段接入')}><FileTextOutlined /> 更新日志</button>
                <button onClick={() => navigate('/user')}><LogoutOutlined /> 退出登录</button>
              </div>
            )}
          </div>
        </div>
      )}

      {render?.status === 'completed' && render.result_url && (
        <div className="studio-result-bar">
          <Text strong>成片预览</Text>
          <video src={render.result_url} controls preload="metadata" />
          <a href={render.result_url} download><Button type="primary" size="small" icon={<DownloadOutlined />}>下载成片</Button></a>
        </div>
      )}
    </div>
  );
}
