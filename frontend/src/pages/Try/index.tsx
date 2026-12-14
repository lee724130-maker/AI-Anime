import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Input, Space, Typography, message, Progress, Tag, Empty } from 'antd';
import {
  UploadOutlined, PictureOutlined, RocketOutlined,
  LockOutlined, ReloadOutlined, CheckCircleFilled,
} from '@ant-design/icons';
import api from '../../services/api';
import './try.css';

const { Title, Paragraph, Text } = Typography;
const API_BASE = import.meta.env.VITE_API_BASE || '';
const getUrl = (p: string) => (p ? (p.startsWith('http') ? p : API_BASE + p) : '');

interface UploadedImage { id: string; dataUri: string; preview: string; name: string }
interface JobResult { status: 'processing' | 'completed' | 'failed'; progress: number; resultUrl?: string; thumbUrl?: string; error?: string }

/** 把文件压成 1024px 内的 JPEG Data URI，控制传给后端的体积 */
async function compressToDataUri(file: File): Promise<{ dataUri: string; preview: string }> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = dataUrl;
  });
  const maxSide = 1024;
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const w = Math.round(img.width * scale);
  const h = Math.round(img.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d')!.drawImage(img, 0, 0, w, h);
  const out = canvas.toDataURL('image/jpeg', 0.82);
  return { dataUri: out, preview: out };
}

export default function TryPage() {
  const navigate = useNavigate();
  const fileRef = useRef<HTMLInputElement>(null);
  const [images, setImages] = useState<UploadedImage[]>([]);
  const [prompt, setPrompt] = useState('');
  const [quota, setQuota] = useState<{ limit: number; remaining: number } | null>(null);
  const [job, setJob] = useState<JobResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    api.get('/api/demo/quota').then((r) => setQuota(r.data)).catch(() => undefined);
    return () => { if (pollRef.current) window.clearInterval(pollRef.current); };
  }, []);

  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const room = 3 - images.length;
    if (files.length > room) message.warning('免费体验最多 3 张参考图');
    try {
      const compressed = await Promise.all(files.slice(0, room).map(async (f) => {
        const { dataUri, preview } = await compressToDataUri(f);
        return { id: `${Date.now()}_${Math.random()}`, dataUri, preview, name: f.name };
      }));
      setImages((prev) => [...prev, ...compressed]);
    } catch {
      message.error('图片读取失败，请换一张试试');
    }
    if (fileRef.current) fileRef.current.value = '';
  };

  const startPoll = (id: string) => {
    if (pollRef.current) window.clearInterval(pollRef.current);
    pollRef.current = window.setInterval(async () => {
      try {
        const r = await api.get(`/api/demo/job/${id}`);
        const data: JobResult | null = r.data;
        if (!data) return;
        setJob(data);
        if (data.status === 'completed' || data.status === 'failed') {
          if (pollRef.current) window.clearInterval(pollRef.current);
          pollRef.current = null;
          api.get('/api/demo/quota').then((q) => setQuota(q.data)).catch(() => undefined);
        }
      } catch { /* 轮询失败不打扰用户，下次继续 */ }
    }, 1500);
  };

  const onGenerate = async () => {
    if (!images.length) return message.warning('请先上传 1–3 张参考图');
    if (!prompt.trim()) return message.warning('请描述你想要生成的画面');
    if (quota && quota.remaining <= 0) {
      return message.warning('今日免费次数已用完，注册后可无限创作');
    }
    setSubmitting(true);
    setJob(null);
    try {
      const r = await api.post('/api/demo/generate', {
        images: images.map((x) => x.dataUri),
        prompt: prompt.trim(),
      });
      setJob({ status: 'processing', progress: 10 });
      startPoll(r.data.jobId);
    } catch (err: any) {
      message.error(err?.response?.data?.message || err?.message || '提交失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  const reset = () => {
    setImages([]);
    setJob(null);
  };

  return (
    <div className="try-root">
      <div className="try-hero">
        <Tag color="blue" className="try-badge">免费体验 · 无需注册</Tag>
        <Title level={2}>同一个角色，换个场景</Title>
        <Paragraph type="secondary">
          上传 1–3 张角色参考图，描述你想要的画面，AI 会保留人物身份、重新生成全新场景。
          <br />每天免费体验 {quota?.limit ?? 3} 次，结果带水印。注册后可解锁高清无水印与无限创作。
        </Paragraph>
        {quota && (
          <div className="try-quota">
            <Text type="secondary">今日剩余</Text>
            <Text strong>{quota.remaining} / {quota.limit} 次</Text>
          </div>
        )}
      </div>

      <div className="try-body">
        <div className="try-panel">
          <div className="try-section-title"><PictureOutlined /> 1. 上传角色参考图</div>
          <div className="try-upload-grid">
            {images.map((img, i) => (
              <div className="try-thumb" key={img.id}>
                <img src={img.preview} alt={`参考图 ${i + 1}`} />
                <span className="try-thumb__idx">图{i + 1}</span>
                <button
                  className="try-thumb__del"
                  onClick={() => setImages((prev) => prev.filter((x) => x.id !== img.id))}
                  title="移除"
                >×</button>
              </div>
            ))}
            {images.length < 3 && (
              <div className="try-upload-btn" onClick={() => fileRef.current?.click()}>
                <UploadOutlined />
                <span>添加图片</span>
                <small>{images.length}/3</small>
              </div>
            )}
          </div>
          <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={onPick} />

          <div className="try-section-title" style={{ marginTop: 22 }}>2. 描述画面</div>
          <Input.TextArea
            rows={4}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="例如：银白色长发少女站在雪夜电车街道，暖色路灯，侧身回眸，半身特写"
            maxLength={800}
          />

          <Space style={{ marginTop: 18 }}>
            <Button
              type="primary"
              icon={<RocketOutlined />}
              loading={submitting}
              onClick={onGenerate}
              disabled={!!quota && quota.remaining <= 0}
            >
              {submitting ? '提交中…' : '免费生成'}
            </Button>
            {(images.length > 0 || job) && <Button icon={<ReloadOutlined />} onClick={reset}>清空</Button>}
          </Space>
        </div>

        <div className="try-panel try-result">
          <div className="try-section-title"><CheckCircleFilled /> 3. 生成结果</div>
          {!job && (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="上传参考图并生成，结果会显示在这里"
              style={{ marginTop: 60 }}
            />
          )}
          {job?.status === 'processing' && (
            <div className="try-progress">
              <Progress percent={job.progress} status="active" />
              <Text type="secondary">AI 正在重绘角色与新场景，通常 20–60 秒…</Text>
            </div>
          )}
          {job?.status === 'failed' && (
            <div className="try-failed">
              <Text type="danger">生成失败：{job.error}</Text>
              <Button size="small" onClick={reset} style={{ marginTop: 12 }}>重试</Button>
            </div>
          )}
          {job?.status === 'completed' && job.resultUrl && (
            <div className="try-done">
              <img className="try-result-img" src={getUrl(job.resultUrl)} alt="生成结果" />
              <div className="try-cta">
                <Text strong>喜欢这个效果？</Text>
                <Paragraph type="secondary" style={{ margin: '6px 0 12px' }}>
                  注册即可无限创作、解锁高清无水印、保存作品到你的账户。
                </Paragraph>
                <Button type="primary" block onClick={() => navigate('/register')}>
                  <LockOutlined /> 免费注册解锁全部功能
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
