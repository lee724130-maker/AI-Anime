import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  Typography, Button, Tag, Spin, message, Progress, Select, Modal, Tooltip,
} from 'antd';
import {
  ArrowLeftOutlined, VideoCameraOutlined, SettingOutlined, PlayCircleOutlined,
  ScissorOutlined, CheckCircleOutlined, ExclamationCircleOutlined, ClockCircleOutlined,
  ThunderboltOutlined, UserSwitchOutlined,
} from '@ant-design/icons';
import api from '../../services/api';
import './episodes.css';   // 本页质感改造样式（作用域 .dep-，详见文件头注释）

const { Title } = Typography;

const STYLE_LABEL: Record<string, string> = { anime: '动漫', realistic: '写实' };
const STYLES = [
  { label: '动漫', value: 'anime' },
  { label: '写实', value: 'realistic' },
];
const RATIOS = [
  { label: '9:16 竖屏', value: '9:16' },
  { label: '16:9 横屏', value: '16:9' },
  { label: '1:1 方形', value: '1:1' },
  { label: '4:3 横版', value: '4:3' },
  { label: '3:4 竖版', value: '3:4' },
];
const RESOLUTIONS = ['480p', '720p', '1080p'];
const AUDIO_LANGS = [
  { label: '中文', value: 'zh' },
  { label: '英文', value: 'en' },
  { label: '日文', value: 'ja' },
];
const AUDIO_LABEL: Record<string, string> = { zh: '中文配音', en: '英文配音', ja: '日文配音' };

/** 合成状态：原来这一整块信息**完全没上屏**（episode.stitch_status / video_url 一个都没渲染），
 *  所以「哪集做完了」根本看不出来。这里补齐，并且用图标+令牌色，不再用 emoji。 */
const STITCH: Record<string, { label: string; tone: string; icon: React.ReactNode }> = {
  pending:   { label: '未合成', tone: 'muted',    icon: <ClockCircleOutlined /> },
  stitching: { label: '合成中', tone: 'info',     icon: <ScissorOutlined /> },
  completed: { label: '已合成', tone: 'success',  icon: <CheckCircleOutlined /> },
  failed:    { label: '合成失败', tone: 'danger', icon: <ExclamationCircleOutlined /> },
};

interface SegCounts { total: number; done: number; running: number; failed: number; pending: number; vids: number }
interface Episode {
  id: number; episode_no: number; title: string; summary: string | null;
  duration: number | null; project_id: number;
  style: string | null; ratio: string | null; resolution: string | null;
  audio_lang: string | null; tts_voice: string | null;
  stitch_status: string; stitch_progress_percent: number | null; stitch_progress_message: string | null;
  video_url: string | null;
  created_at: string; updated_at: string;
  segments: SegCounts; percent: number;
}
interface Stats {
  episodes_total: number; episodes_done: number; episodes_stitching: number; episodes_failed: number;
  videos_ready: number; duration_total: number;
  segments_total: number; segments_done: number; segments_running: number; segments_failed: number; segments_pending: number;
}
interface VoiceOption { id: string; name: string; gender: 'male' | 'female'; style: string }

/* 刻意不在列表里内嵌 <video>：分集列表可能十几集，逐集预流会白耗带宽；
   成片只做「入口按钮」，真正播放留在 EpisodeDetail。所以这里不需要 getUrl。 */
const fmtDur = (sec: number) => {
  if (!sec || sec <= 0) return '—';
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
};

export default function DramaEpisodesPage() {
  const navigate = useNavigate();
  const { id } = useParams();
  const [project, setProject] = useState<{ title: string } | null>(null);
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [settingsModal, setSettingsModal] = useState<{
    visible: boolean; ep: Episode | null; style: string; ratio: string;
    resolution: string; audio_lang: string; tts_voice: string;
  }>({ visible: false, ep: null, style: 'anime', ratio: '9:16', resolution: '720p', audio_lang: 'zh', tts_voice: '' });
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    api.get('/api/generate/tts-voices').then((res) => setVoices(res.data || [])).catch(() => {});
  }, []);

  // 一次请求拿全集 + 片段分桶，替掉原来「逐集再请求一次 segments」的 N+1（4 集省 4 次）
  const fetchData = async (silent = false) => {
    if (!id) return;
    if (!silent) setLoading(true);
    try {
      const { data } = await api.get(`/api/drama/${id}/episodes/board`);
      const d = data?.data ?? data;
      setProject(d?.project || null);
      setEpisodes(d?.episodes || []);
      setStats(d?.stats || null);
      return d;
    } catch (err: any) {
      if (!silent) message.error(err?.response?.data?.message || '加载分集列表失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchData(); }, [id]);

  // 有集在合成或有片段在生成时轻量轮询，避免「生成中回到本页必须手动刷新」。
  // 只在确实有活的时候开轮询，全部终态就自动停，不空转。
  useEffect(() => {
    const busy = stats ? (stats.episodes_stitching > 0 || stats.segments_running > 0) : false;
    if (!busy) return;
    timerRef.current = setInterval(() => { fetchData(true); }, 5000);
    return () => { if (timerRef.current) clearInterval(timerRef.current); timerRef.current = null; };
  }, [stats?.episodes_stitching, stats?.segments_running]);

  const openSettings = (ep: Episode) => {
    setSettingsModal({
      visible: true, ep,
      style: ep.style || 'anime',
      ratio: ep.ratio || '9:16',
      resolution: ep.resolution || '720p',
      audio_lang: ep.audio_lang && ep.audio_lang !== 'none' ? ep.audio_lang : 'zh',
      tts_voice: ep.tts_voice || '',
    });
  };

  const saveSettings = async () => {
    const { ep, style, ratio, resolution, audio_lang, tts_voice } = settingsModal;
    if (!ep) return;
    try {
      const payload: any = { style, ratio, resolution, audio_lang };
      if (tts_voice) payload.tts_voice = tts_voice;
      await api.put(`/api/drama/episodes/${ep.id}/settings`, payload);
      message.success('设置已保存');
      setSettingsModal(prev => ({ ...prev, visible: false }));
      fetchData();
    } catch (err: any) {
      message.error(err?.response?.data?.message || '保存失败');
    }
  };

  if (loading) return <div className="dep-root"><div className="dep-stage"><Spin size="large" /></div></div>;

  return (
    <div className="dep-root">
      <button type="button" className="dep-back" onClick={() => navigate(`/drama/${id}`)}>
        <ArrowLeftOutlined /> 返回项目详情
      </button>

      {/* ---------- 页头：与 Detail/Assets 同一套 --fs-2xl 面板体系，不再是裸 antd Card ---------- */}
      <div className="dep-panel">
        <div className="dep-panel__hd">
          <span className="dep-panel__icon"><VideoCameraOutlined /></span>
          <div className="dep-panel__titles">
            <Title level={4} className="dep-panel__title">分集列表 · {project?.title || '—'}</Title>
            <span className="dep-panel__sub">共 {episodes.length} 集 · 点「制作」进入片段编辑</span>
          </div>
        </div>
        {stats && (
          <div className="dep-stats" role="group" aria-label="分集总览">
            <div className="dep-stat"><span className="dep-stat__n">{stats.episodes_done}<i>/{stats.episodes_total}</i></span><span className="dep-stat__k">已合成</span></div>
            <div className="dep-stat"><span className="dep-stat__n">{stats.videos_ready}</span><span className="dep-stat__k">成片</span></div>
            <div className="dep-stat">
              <span className="dep-stat__n">{stats.segments_done}<i>/{stats.segments_total}</i></span>
              <span className="dep-stat__k">片段完成</span>
              {stats.segments_running > 0 && <span className="dep-stat__flag" data-tone="info">在跑 {stats.segments_running}</span>}
              {stats.segments_failed > 0 && <span className="dep-stat__flag" data-tone="danger">失败 {stats.segments_failed}</span>}
            </div>
            <div className="dep-stat"><span className="dep-stat__n">{stats.segments_pending}</span><span className="dep-stat__k">待生成片段</span></div>
            <div className="dep-stat"><span className="dep-stat__n dep-stat__n--txt">{fmtDur(stats.duration_total)}</span><span className="dep-stat__k">素材时长</span></div>
          </div>
        )}
      </div>

      {episodes.length === 0 ? (
        <div className="dep-stage dep-stage--empty">
          <span className="dep-empty__title">还没有分集</span>
          <span className="dep-empty__sub">回到项目页点「开始 AI 分析」，确认入库后这里会出现分集与片段</span>
          <Button type="primary" className="dep-btn-brand" onClick={() => navigate(`/drama/${id}`)}>
            去项目详情
          </Button>
        </div>
      ) : (
        <div className="dep-grid">
          {episodes.map(ep => {
            const st = STITCH[ep.stitch_status] || STITCH.pending;
            const hasVideo = !!ep.video_url;
            const s = ep.segments;
            return (
              <article className="dep-ep" key={ep.id}>
                <header className="dep-ep__hd">
                  <span className="dep-ep__no">{ep.episode_no}</span>
                  <span className="dep-ep__title">{ep.title}</span>
                  <Tag className="dep-ep__stitch" data-tone={st.tone}>{st.icon}{st.label}</Tag>
                </header>

                {/* 成片预览入口：原来 video_url 完全不渲染，已合成的集和空白集长得一模一样 */}
                {hasVideo && (
                  <button
                    type="button"
                    className="dep-ep__film"
                    onClick={() => navigate(`/drama/${id}/episodes/${ep.id}`)}
                  >
                    <span className="dep-ep__film-ico"><PlayCircleOutlined /></span>
                    <span className="dep-ep__film-txt">本集成片可看</span>
                    <span className="dep-ep__film-dur">{fmtDur(ep.duration || 0)}</span>
                  </button>
                )}

                {ep.summary && <p className="dep-ep__sum">{ep.summary}</p>}

                <div className="dep-ep__chips">
                  <span className="dep-chip"><i>风格</i>{STYLE_LABEL[ep.style || ''] || '动漫'}</span>
                  <span className="dep-chip"><i>画幅</i>{ep.ratio || '9:16'}</span>
                  <span className="dep-chip"><i>清晰度</i>{ep.resolution || '720p'}</span>
                  <span className="dep-chip"><i>配音</i>{AUDIO_LABEL[ep.audio_lang === 'none' || !ep.audio_lang ? 'zh' : ep.audio_lang] || '中文配音'}</span>
                  {/* tts_voice 可保存但原来列表不显示，设置完看不出生效没有 */}
                  <span className="dep-chip" data-on={!!ep.tts_voice || undefined}>
                    <i>音色</i>{ep.tts_voice ? (voices.find(v => v.id === ep.tts_voice)?.name || ep.tts_voice) : '默认'}
                  </span>
                </div>

                <div className="dep-ep__pipe">
                  <div className="dep-ep__segbar" title={`片段 ${s.done}/${s.total}`}>
                    {/* 失败段用红底显式占位，不再像原来那样「有失败时进度条永远不满且无任何标识」 */}
                    <span className="dep-ep__seg-done" style={{ width: `${s.total ? (s.done / s.total) * 100 : 0}%` }} />
                    <span className="dep-ep__seg-fail" style={{
                      left: `${s.total ? (s.done / s.total) * 100 : 0}%`,
                      width: `${s.total ? (s.failed / s.total) * 100 : 0}%`,
                    }} />
                  </div>
                  <div className="dep-ep__segtxt">
                    <span><ThunderboltOutlined /> 片段 {s.done}/{s.total}</span>
                    {s.running > 0 && <span data-tone="info">在跑 {s.running}</span>}
                    {s.failed > 0 && <span data-tone="danger">失败 {s.failed}</span>}
                    {s.total === 0 && <span data-tone="muted">尚无片段</span>}
                  </div>
                </div>

                <div className="dep-ep__foot">
                  <Progress
                    percent={ep.percent}
                    size="small"
                    className="dep-ep__pct"
                    status={ep.percent >= 100 ? 'success' : (s.failed > 0 || ep.stitch_status === 'failed' ? 'exception' : 'active')}
                  />
                  <div className="dep-ep__acts">
                    <Tooltip title="本集设置（风格/比例/清晰度/配音/音色）">
                      <Button type="text" size="small" icon={<SettingOutlined />} onClick={() => openSettings(ep)}>设置</Button>
                    </Tooltip>
                    <Button type="primary" size="small" className="dep-btn-brand" icon={<VideoCameraOutlined />}
                      onClick={() => navigate(`/drama/${id}/episodes/${ep.id}`)}>
                      {hasVideo ? '查看/调整' : '制作'}
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Modal
        title={<span className="dep-modal__title">本集设置{settingsModal.ep ? ` · 第${settingsModal.ep.episode_no}集` : ''}</span>}
        open={settingsModal.visible} onOk={saveSettings}
        onCancel={() => setSettingsModal(prev => ({ ...prev, visible: false }))}
        okText="保存" cancelText="取消" centered className="dep-modal"
      >
        <div className="dep-form">
          <div className="dep-form__item">
            <span className="dep-form__label">画面风格</span>
            <Select value={settingsModal.style} onChange={v => setSettingsModal(prev => ({ ...prev, style: v }))}
              className="dep-form__ctl" options={STYLES} />
          </div>
          <div className="dep-form__item">
            <span className="dep-form__label">画面比例</span>
            <Select value={settingsModal.ratio} onChange={v => setSettingsModal(prev => ({ ...prev, ratio: v }))}
              className="dep-form__ctl" options={RATIOS} />
          </div>
          <div className="dep-form__item">
            <span className="dep-form__label">清晰度</span>
            <Select value={settingsModal.resolution} onChange={v => setSettingsModal(prev => ({ ...prev, resolution: v }))}
              className="dep-form__ctl" options={RESOLUTIONS.map(r => ({ label: r, value: r }))} />
          </div>
          <div className="dep-form__item">
            <span className="dep-form__label">配音语言</span>
            <Select value={settingsModal.audio_lang} onChange={v => setSettingsModal(prev => ({ ...prev, audio_lang: v }))}
              className="dep-form__ctl" options={AUDIO_LANGS} />
          </div>
          <div className="dep-form__item">
            <span className="dep-form__label"><UserSwitchOutlined /> 配音音色</span>
            <Select value={settingsModal.tts_voice} onChange={v => setSettingsModal(prev => ({ ...prev, tts_voice: v }))}
              className="dep-form__ctl" allowClear placeholder="默认（按语言自动）"
              options={voices.map(v => ({ label: `${v.gender === 'female' ? '女' : '男'}·${v.name}（${v.style}）`, value: v.id }))} />
          </div>
        </div>
      </Modal>
    </div>
  );
}
