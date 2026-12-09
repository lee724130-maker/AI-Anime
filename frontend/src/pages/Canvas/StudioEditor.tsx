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
import type { WFNode, Workflow } from './components/WorkflowTypes';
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
  useEffect(() => {
    api.get('/api/user/profile')
      .then((r) => setCredits(Number(r.data?.credits ?? 0)))
      .catch(() => setCredits(null));
  }, []);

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

  const handleGenerate = useCallback((node: WFNode) => {
    message.info(`${NODE_META[node.type]?.label || '该'}节点的生成接口将在下一阶段接入`);
  }, []);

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
    const all = workflow.nodes.filter((n) => STUDIO_NODE_TYPES.includes(n.type as StudioNodeType));
    if (!kw) return all;
    return all.filter((n) =>
      `${NODE_META[n.type]?.label || ''} ${n.params?.text || ''} ${n.params?.prompt || ''}`.toLowerCase().includes(kw),
    );
  }, [searchText, workflow.nodes]);

  const railClick = (key: PanelKey | 'cut') => {
    if (key === 'cut') { navigate('/editor'); return; }
    setActivePanel((prev) => (prev === key ? null : key));
    setChip(null);
  };

  const addFromRail = (type: StudioNodeType) => {
    takeSnapshot();
    addNode(type, { x: 160 + (workflow.nodes.length % 3) * 420, y: 90 + Math.floor(workflow.nodes.length / 3) * 400 });
  };

  const uploadFromRail = async (file: File) => {
    const type: StudioNodeType = /\.(mp4|webm|mov)(\?|$)/i.test(file.name) ? 'video' : 'image';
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
                <input
                  ref={railUploadRef} type="file" accept="image/*,video/*" hidden
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadFromRail(f); e.target.value = ''; }}
                />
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
                <div className="studio-assets-tabs"><button className="is-active">本项目</button><button onClick={() => message.info('资产库下一阶段接入')}>资产</button></div>
                <input className="studio-flyout__search" placeholder="搜索素材" />
                {['参考素材', '场景', '分镜', '风格', '角色', '文档', '音乐'].map((f) => (
                  <button key={f} className="studio-folder" onClick={() => message.info(`${f}：下一阶段接入`)}><FolderOutlined /> {f}</button>
                ))}
              </div>
            )}

            {activePanel === 'timeline' && (
              <div className="studio-flyout__body studio-flyout__body--wide">
                <div className="studio-timeline-head"><strong>时间轴 1</strong><span>剪辑 · 缩放 · 下载</span></div>
                <div className="studio-timeline-ruler">{['00:00', '00:03', '00:06', '00:09', '00:12', '00:15'].map((t) => <span key={t}>{t}</span>)}</div>
                <div className="studio-timeline-track"><span>＋ 视频轨</span></div>
                <div className="studio-timeline-empty">把节点连到时间轴即可预览（下一阶段接入）</div>
              </div>
            )}

            {activePanel === 'history' && (
              <div className="studio-flyout__body">
                <div className="studio-history-filters">{['全部', '图片', '视频', '音频'].map((f, i) => <button key={f} className={i === 0 ? 'is-active' : ''}>{f}</button>)}</div>
                <div className="studio-history-empty"><HistoryOutlined /><span>暂无记录</span></div>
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

      {/* ── 右上胶囊浮层 ── */}
      {chip && (
        <div className="studio-chip-layer" onClick={() => setChip(null)}>
          <div className={`studio-chip-panel studio-chip-panel--${chip}`} onClick={(e) => e.stopPropagation()}>
            {chip === 'search' && (
              <>
                <div className="studio-chip-panel__head"><strong>搜索画布</strong><button onClick={() => setChip(null)}><CloseOutlined /></button></div>
                <input className="studio-flyout__search" placeholder="搜索节点名称…" value={searchText} onChange={(e) => setSearchText(e.target.value)} />
                <div className="studio-search-filters">{['全部', '图片', '视频', '音频', '文字'].map((t, i) => <button key={t} className={i === 0 ? 'is-active' : ''}>{t}</button>)}</div>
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
                <div className="studio-credits-note">图片生成 40 分 / 张，视频生成 175 分 / 条（以实际接口为准）</div>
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
