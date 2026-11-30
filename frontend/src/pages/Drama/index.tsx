import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Typography, Button, Tag, Empty, Spin, Popconfirm, message } from 'antd';
import {
  PlusOutlined, FileTextOutlined, DeleteOutlined, VideoCameraOutlined,
  PictureOutlined, ThunderboltOutlined, ScissorOutlined, CheckCircleOutlined,
  ExclamationCircleOutlined, ArrowRightOutlined, ClockCircleOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import api from '../../services/api';
import './drama.css';   // 本页质感改造样式（作用域 .drama-，详见文件头注释）

const { Title } = Typography;

const API_BASE = import.meta.env.VITE_API_BASE || '';
const getUrl = (p: string | null | undefined) => (p ? (p.startsWith('http') ? p : API_BASE + p) : '');

/** 封面数据映射：后端 cover_url 会回落到分集/片段的 video_url（drama.service.ts 的封面回落链），
 *  所以它可能是 mp4。原实现当 CSS background 用 → 视频路径渲染不出任何画面。按类型分别出图/出帧。 */
const coverOf = (p: Project): { kind: 'image' | 'video' | 'none'; src: string } => {
  const src = getUrl(p.cover_url);
  if (!src) return { kind: 'none', src: '' };
  return /\.(mp4|mov|webm|m4v)(\?|#|$)/i.test(src) ? { kind: 'video', src } : { kind: 'image', src };
};

const STATUS_MAP: Record<string, { color: string; label: string }> = {
  draft:          { color: 'default', label: '草稿' },
  outline_pending: { color: 'processing', label: '待分析' },
  analysis_done:  { color: 'success', label: '已分析' },
  generating:     { color: 'processing', label: '生成中' },
  completed:      { color: 'success', label: '已完成' },
  failed:         { color: 'error', label: '失败' },
};

/** 后端 GET /api/drama/board 的 progress（与 drama.service.ts 的 DramaBoardProgress 对齐） */
interface Progress {
  episodes_total: number; episodes_done: number; episodes_stitching: number;
  episodes_failed: number; episodes_pending: number; videos_ready: number; duration_total: number;
  segments_total: number; segments_done: number; segments_running: number;
  segments_failed: number; segments_pending: number;
  assets_total: number; assets_ready: number; assets_failed: number;
  percent: number;
}
interface BoardStats {
  projects: number; by_status: Record<string, number>;
  episodes_total: number; episodes_done: number; episodes_failed: number;
  videos_ready: number; duration_total: number;
  segments_total: number; segments_done: number; segments_running: number; segments_failed: number;
  assets_total: number; assets_ready: number;
  in_progress_projects: number;
}

interface Project {
  id: number;
  title: string;
  description: string | null;
  cover_url: string | null;
  status: string;
  genre: string | null;
  episodes: number;
  duration: number | null;
  target_style?: string | null;
  target_ratio?: string | null;
  target_resolution?: string | null;
  updated_at: string;
  created_at: string;
  progress?: Progress;
  next_action?: string;
}

/** 空进度兜底：接口异常或老数据缺 progress 时，看板不能整块崩掉 */
const EMPTY_PROGRESS: Progress = {
  episodes_total: 0, episodes_done: 0, episodes_stitching: 0, episodes_failed: 0,
  episodes_pending: 0, videos_ready: 0, duration_total: 0,
  segments_total: 0, segments_done: 0, segments_running: 0, segments_failed: 0, segments_pending: 0,
  assets_total: 0, assets_ready: 0, assets_failed: 0, percent: 0,
};

const STYLE_LABEL: Record<string, string> = { anime: '动漫', realistic: '写实', guofeng: '国风', cinema: '电影感' };

/** 时长（秒）→ 人话。库里 drama_episodes.duration 存的是秒。 */
const fmtDur = (sec: number) => {
  if (!sec || sec <= 0) return '—';
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
};

/** 相对时间：看板关心的是"最近还在动的是哪个"，绝对时间反而看不出。 */
const fmtAgo = (iso: string) => {
  const d = dayjs(iso);
  if (!d.isValid()) return '—';
  const mins = dayjs().diff(d, 'minute');
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} 天前`;
  return d.format('YYYY-MM-DD');
};

/** 泳道分组：按真实聚合结果分，不按 status 字段猜。顺序即看板阅读顺序（越靠前越需要关注）。 */
type LaneKey = 'attention' | 'building' | 'pending' | 'done';
const LANES: Array<{ key: LaneKey; label: string; hint: string; tone: string; icon: React.ReactNode }> = [
  { key: 'attention', label: '需要处理', hint: '有片段或分集失败，重跑才能继续', tone: 'danger', icon: <ExclamationCircleOutlined /> },
  { key: 'building', label: '制作中', hint: '已拆分集，画面还在生成 / 合成', tone: 'info', icon: <ThunderboltOutlined /> },
  { key: 'pending', label: '待启动', hint: '还没生成分集，先跑 AI 分析或确认入库', tone: 'muted', icon: <FileTextOutlined /> },
  { key: 'done', label: '已出片', hint: '至少有一集成片可看', tone: 'success', icon: <CheckCircleOutlined /> },
];

const laneOf = (p: Project): LaneKey => {
  const g = p.progress || EMPTY_PROGRESS;
  if (g.segments_failed > 0 || g.episodes_failed > 0 || g.assets_failed > 0 || p.status === 'failed') return 'attention';
  if (g.videos_ready > 0 && g.episodes_total > 0 && g.episodes_done === g.episodes_total) return 'done';
  if (g.episodes_total === 0) return 'pending';
  return 'building';
};

/** 「下一步」按钮的落点与文案——把看板变成入口，而不是只读报表 */
const NEXT: Record<string, { label: string; href: (id: number) => string }> = {
  analyze:  { label: '开始 AI 分析', href: (id) => `/drama/${id}` },
  confirm:  { label: '确认并生成分集', href: (id) => `/drama/${id}/edit-analysis` },
  assets:   { label: '生成设定图', href: (id) => `/drama/${id}/assets` },
  segments: { label: '生成分集画面', href: (id) => `/drama/${id}/episodes` },
  stitch:   { label: '合成本集', href: (id) => `/drama/${id}/episodes` },
  watch:    { label: '查看成片', href: (id) => `/drama/${id}` },
  retry:    { label: '处理失败项', href: (id) => `/drama/${id}/episodes` },
};

/** 四段流水线：设定图 → 片段 → 合成 → 成片。
 *  比一根通用进度条信息量大得多——能直接看出卡在哪一环，这也是「制片看板」的核心视觉。 */
function Pipeline({ g, compact }: { g: Progress; compact?: boolean }) {
  const seg = (done: number, total: number) => (total > 0 ? Math.min(1, done / total) : 0);
  const steps = [
    { k: '设定图', icon: <PictureOutlined />, r: seg(g.assets_ready, g.assets_total), done: g.assets_ready, total: g.assets_total },
    { k: '片段', icon: <ThunderboltOutlined />, r: seg(g.segments_done, g.segments_total), done: g.segments_done, total: g.segments_total },
    { k: '合成', icon: <ScissorOutlined />, r: seg(g.episodes_done, g.episodes_total), done: g.episodes_done, total: g.episodes_total },
    { k: '成片', icon: <VideoCameraOutlined />, r: seg(g.videos_ready, g.episodes_total), done: g.videos_ready, total: g.episodes_total },
  ];
  const failed = g.segments_failed > 0 || g.episodes_failed > 0 || g.assets_failed > 0;
  return (
    <div className={`drama-pipe${compact ? ' drama-pipe--sm' : ''}`} data-failed={failed || undefined}>
      {steps.map((s, i) => {
        const off = s.total === 0;
        return (
          <div className="drama-pipe__step" key={s.k}
            data-on={(!off && s.r >= 1) || undefined} data-off={off || undefined}>
            <span className="drama-pipe__hd">
              <span className="drama-pipe__ico">{s.icon}</span>
              <span className="drama-pipe__k">{s.k}</span>
              {/* 没有这一环时写「未开始」而不是 0/0 —— 0/0 会被读成「做完了 0 个」 */}
              <span className="drama-pipe__n">{off ? '未开始' : `${s.done}/${s.total}`}</span>
            </span>
            <span className="drama-pipe__track">
              <span className="drama-pipe__fill" style={{ width: `${Math.round(s.r * 100)}%` }} />
            </span>
            {i < steps.length - 1 && <span className="drama-pipe__arrow" aria-hidden="true" />}
          </div>
        );
      })}
    </div>
  );
}

export default function DramaListPage() {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [projects, setProjects] = useState<Project[]>([]);
  const [stats, setStats] = useState<BoardStats | null>(null);

  const fetchBoard = () => {
    setLoading(true);
    api.get('/api/drama/board')
      .then(({ data }) => {
        const d = data?.data ?? data;
        setProjects(d?.projects || []);
        setStats(d?.stats || null);
      })
      .catch(() => message.error('项目列表加载失败'))
      .finally(() => setLoading(false));
  };

  useEffect(() => { fetchBoard(); }, []);

  const handleDelete = async (id: number) => {
    try {
      await api.delete(`/api/drama/${id}`);
      message.success('已删除');
      fetchBoard();
    } catch { message.error('删除失败'); }
  };

  const lanes = useMemo(() => {
    const m: Record<LaneKey, Project[]> = { attention: [], building: [], pending: [], done: [] };
    for (const p of projects) m[laneOf(p)].push(p);
    return m;
  }, [projects]);

  // 焦点卡 = 最近有动作、且还没彻底完成的项目；全完成时退化为最近项目
  const focus = useMemo(() => {
    const active = projects.filter(p => laneOf(p) !== 'done');
    return (active[0] || projects[0] || null);
  }, [projects]);

  return (
    <div className="drama-root">
      {/* ---------- 顶栏 ---------- */}
      <div className="drama-topbar">
        <div className="drama-topbar__lead">
          <span className="drama-topbar__icon"><VideoCameraOutlined /></span>
          <div className="drama-topbar__titles">
            <Title level={4} className="drama-topbar__title">短剧工作室</Title>
            <span className="drama-topbar__sub">按制作阶段跟踪你的 AI 短剧项目</span>
          </div>
        </div>
        <Button type="primary" size="large" className="drama-btn-new" icon={<PlusOutlined />}
          onClick={() => navigate('/drama/create')}>
          新建短剧
        </Button>
      </div>

      {loading ? (
        <div className="drama-stage"><Spin size="large" /></div>
      ) : projects.length === 0 ? (
        /* ---------- 空态：从「暂无项目」升级成带步骤说明的引导 ---------- */
        <div className="drama-stage drama-stage--empty">
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={null}>
            <span className="drama-empty__title">还没有短剧项目</span>
            <span className="drama-empty__flow">
              <i>写大纲</i><em>→</em><i>AI 拆分集与分镜</i><em>→</em><i>生成设定图</i><em>→</em><i>逐段出片</i><em>→</em><i>合成本集</i>
            </span>
            <Button type="primary" className="drama-btn-new" icon={<PlusOutlined />}
              onClick={() => navigate('/drama/create')}>
              新建第一部短剧
            </Button>
          </Empty>
        </div>
      ) : (
        <>
          {/* ---------- 统计条 ---------- */}
          {stats && (
            <div className="drama-stats" role="group" aria-label="制作总览">
              <div className="drama-stat">
                <span className="drama-stat__n">{stats.projects}</span>
                <span className="drama-stat__k">项目</span>
              </div>
              <div className="drama-stat">
                <span className="drama-stat__n">{stats.episodes_done}<i>/{stats.episodes_total}</i></span>
                <span className="drama-stat__k">分集已合成</span>
              </div>
              <div className="drama-stat">
                <span className="drama-stat__n">{stats.segments_done}<i>/{stats.segments_total}</i></span>
                <span className="drama-stat__k">片段已完成</span>
                {stats.segments_running > 0 && <span className="drama-stat__flag" data-tone="info">在跑 {stats.segments_running}</span>}
                {stats.segments_failed > 0 && <span className="drama-stat__flag" data-tone="danger">失败 {stats.segments_failed}</span>}
              </div>
              <div className="drama-stat">
                <span className="drama-stat__n">{stats.assets_ready}<i>/{stats.assets_total}</i></span>
                <span className="drama-stat__k">设定图就绪</span>
              </div>
              <div className="drama-stat">
                <span className="drama-stat__n">{stats.videos_ready}</span>
                <span className="drama-stat__k">成片</span>
              </div>
              <div className="drama-stat">
                <span className="drama-stat__n drama-stat__n--txt">{fmtDur(stats.duration_total)}</span>
                <span className="drama-stat__k">素材总时长</span>
              </div>
            </div>
          )}

          {/* ---------- 焦点卡：最近推进的项目 + 大流水线 + 下一步 ---------- */}
          {focus && (() => {
            const g = focus.progress || EMPTY_PROGRESS;
            const cv = coverOf(focus);
            const nx = NEXT[focus.next_action || 'analyze'] || NEXT.analyze;
            const s = STATUS_MAP[focus.status] || STATUS_MAP.draft;
            return (
              <section className="drama-focus" aria-label="继续创作">
                <div className="drama-focus__cover">
                  <span className="drama-focus__cover-ph"><FileTextOutlined /></span>
                  {cv.kind === 'image' && (
                    <img className="drama-focus__media" src={cv.src} alt="" loading="lazy"
                      onError={(e) => { (e.target as HTMLImageElement).style.visibility = 'hidden'; }} />
                  )}
                  {cv.kind === 'video' && (
                    <video className="drama-focus__media" src={`${cv.src}#t=0.1`} muted playsInline preload="metadata"
                      onError={(e) => { (e.target as HTMLVideoElement).style.visibility = 'hidden'; }} />
                  )}
                </div>
                <div className="drama-focus__body">
                  <div className="drama-focus__kicker">
                    <ClockCircleOutlined /> 最近推进
                    <span className="drama-focus__ago">{fmtAgo(focus.updated_at)}</span>
                  </div>
                  <button type="button" className="drama-focus__title" onClick={() => navigate(`/drama/${focus.id}`)}>
                    {focus.title}
                  </button>
                  {focus.description && <p className="drama-focus__desc">{focus.description}</p>}
                  <div className="drama-focus__tags">
                    <Tag className="drama-focus__status" color={s.color}>{s.label}</Tag>
                    {focus.genre && <span className="drama-chip"><i>题材</i>{focus.genre}</span>}
                    {focus.target_style && <span className="drama-chip"><i>风格</i>{STYLE_LABEL[focus.target_style] || focus.target_style}</span>}
                    {focus.target_ratio && <span className="drama-chip"><i>画幅</i>{focus.target_ratio}</span>}
                    {focus.target_resolution && <span className="drama-chip"><i>清晰度</i>{focus.target_resolution}</span>}
                    <span className="drama-chip"><i>目标</i>{focus.episodes} 集</span>
                  </div>
                  <Pipeline g={g} />
                  <div className="drama-focus__foot">
                    <div className="drama-focus__meter">
                      <span className="drama-focus__bar"><i style={{ width: `${g.percent}%` }} /></span>
                      <span className="drama-focus__pct">{g.percent}%</span>
                    </div>
                    <Button type="primary" className="drama-btn-new" icon={<ArrowRightOutlined />}
                      onClick={() => navigate(nx.href(focus.id))}>
                      {nx.label}
                    </Button>
                  </div>
                </div>
              </section>
            );
          })()}

          {/* ---------- 泳道 ---------- */}
          {LANES.filter(l => lanes[l.key].length > 0).map((l) => (
            <section className="drama-lane" key={l.key} aria-label={l.label}>
              <header className="drama-lane__hd">
                <span className="drama-lane__dot" data-tone={l.tone} aria-hidden="true" />
                <span className="drama-lane__ico">{l.icon}</span>
                <span className="drama-lane__label">{l.label}</span>
                <span className="drama-lane__count">{lanes[l.key].length}</span>
                <span className="drama-lane__hint">{l.hint}</span>
              </header>
              <div className="drama-lane__rail">
                {lanes[l.key].map((p) => {
                  const g = p.progress || EMPTY_PROGRESS;
                  const cv = coverOf(p);
                  const nx = NEXT[p.next_action || 'analyze'] || NEXT.analyze;
                  const s = STATUS_MAP[p.status] || STATUS_MAP.draft;
                  return (
                    <article className="drama-task" key={p.id} onClick={() => navigate(`/drama/${p.id}`)}>
                      <div className="drama-task__cover">
                        <span className="drama-task__cover-ph"><FileTextOutlined /></span>
                        {cv.kind === 'image' && (
                          <img className="drama-task__media" src={cv.src} alt="" loading="lazy"
                            onError={(e) => { (e.target as HTMLImageElement).style.visibility = 'hidden'; }} />
                        )}
                        {cv.kind === 'video' && (
                          <video className="drama-task__media" src={`${cv.src}#t=0.1`} muted playsInline preload="metadata"
                            onError={(e) => { (e.target as HTMLVideoElement).style.visibility = 'hidden'; }} />
                        )}
                        <Tag className="drama-task__status" color={s.color}>{s.label}</Tag>
                        <Popconfirm title="确定删除此项目？此操作不可恢复。"
                          onConfirm={(e) => { e?.stopPropagation(); handleDelete(p.id); }}
                          onCancel={(e) => e?.stopPropagation()}
                          okText="删除" cancelText="取消" okButtonProps={{ danger: true }}>
                          <Button className="drama-task__del" type="text" size="small" danger icon={<DeleteOutlined />}
                            aria-label="删除项目" onClick={(e) => e.stopPropagation()} />
                        </Popconfirm>
                      </div>
                      <div className="drama-task__body">
                        <span className="drama-task__name">{p.title}</span>
                        <span className="drama-task__sub">
                          {g.episodes_total > 0
                            ? `${g.episodes_done}/${g.episodes_total} 集已合成 · ${g.videos_ready} 支成片`
                            : `目标 ${p.episodes} 集 · 尚未拆分`}
                          {' · '}{fmtAgo(p.updated_at)}
                        </span>
                        <Pipeline g={g} compact />
                        <div className="drama-task__foot">
                          <span className="drama-task__pct">{g.percent}%</span>
                          <button type="button" className="drama-task__next"
                            onClick={(e) => { e.stopPropagation(); navigate(nx.href(p.id)); }}>
                            {nx.label} <ArrowRightOutlined />
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </>
      )}
    </div>
  );
}
