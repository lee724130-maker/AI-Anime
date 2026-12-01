import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  Typography, Button, Tag, Spin, Input, InputNumber,
  message, Modal, Tooltip,
} from 'antd';
import {
  ArrowLeftOutlined, SaveOutlined, CheckCircleOutlined, ReloadOutlined,
  DownOutlined, RightOutlined, DeleteOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import api from '../../services/api';
import './edit-analysis.css';   // 本页质感改造样式（作用域 .ean-，详见文件头注释）

const { Title, Text } = Typography;
const { TextArea } = Input;

const ASSET_TYPES = ['characters', 'props', 'scenes'] as const;
const ASSET_LABEL: Record<string, string> = { characters: '人物', props: '物品', scenes: '场景' };
let kidSeq = 0;
// 为资产注入稳定 key（_kid），避免增删后受控输入错位导致焦点/内容漂移
const ensureAssetKeys = (r: any) => {
  for (const type of ASSET_TYPES) {
    (r.assets?.[type] || []).forEach((a: any) => {
      if (!a._kid) a._kid = `as_${Date.now()}_${kidSeq++}`;
    });
  }
  return r;
};

/** 用于 dirty 比对的稳定序列化：对象键顺序在不同来源（后端 JSON / 本地展开复制）下可能不同，
 *  直接 JSON.stringify 会误报「已修改」。这里按键排序后再比。 */
const stableStr = (v: any): string => JSON.stringify(v, (_k, val) =>
  val && typeof val === 'object' && !Array.isArray(val)
    ? Object.keys(val).sort().reduce((acc: any, k) => { acc[k] = val[k]; return acc; }, {})
    : val);

type TabKey = 'info' | 'episodes' | 'assets';
const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'info', label: '项目信息' },
  { key: 'episodes', label: '分集片段' },
  { key: 'assets', label: '资产' },
];

export default function EditAnalysisPage() {
  const navigate = useNavigate();
  const { id } = useParams();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [regenerating, setRegenerating] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);
  const [baseline, setBaseline] = useState('');
  const [tab, setTab] = useState<TabKey>('info');
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const savedRef = useRef(false);

  const dirty = useMemo(() => !!result && stableStr(result) !== baseline, [result, baseline]);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  useEffect(() => {
    if (!id) return;
    setLoading(true);
    api.get(`/api/drama/${id}/analysis`)
      .then(({ data }) => {
        const r = ensureAssetKeys(data.structured_result || data);
        setResult(r);
        setBaseline(stableStr(r));   // 基线必须在 ensureAssetKeys 之后取，否则 _kid 注入会被算成改动
      })
      .catch(() => { message.error('加载分析结果失败'); navigate(`/drama/${id}`); })
      .finally(() => setLoading(false));
  }, [id]);

  // 🔴 本页此前**没有任何未保存保护**：改完一堆字段点返回或直接刷新会静默丢数据，
  // 底部按钮也不会变成「有未保存修改」。这是数据安全问题，优先级高于视觉改造。
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const goBack = () => {
    if (!dirtyRef.current || savedRef.current) { navigate(`/drama/${id}`); return; }
    Modal.confirm({
      title: '有未保存的修改',
      content: '你编辑的内容还没有保存，离开后会丢失。建议先点「保存草稿」。',
      okText: '保存并离开',
      cancelText: '直接离开',
      onOk: async () => {
        try {
          await api.put(`/api/drama/${id}/analysis`, { structured_result: result });
          savedRef.current = true;
          message.success('已保存');
        } catch (err: any) {
          message.error(err?.response?.data?.message || '保存失败');
        }
        navigate(`/drama/${id}`);
      },
      onCancel: () => navigate(`/drama/${id}`),
    });
  };

  const updateEpisode = (epIndex: number, field: string, value: any) => {
    const r = { ...result };
    r.episodes[epIndex] = { ...r.episodes[epIndex], [field]: value };
    setResult(r);
  };

  const updateSegment = (epIndex: number, segIndex: number, field: string, value: any) => {
    const r = { ...result };
    r.episodes[epIndex].segments[segIndex] = { ...r.episodes[epIndex].segments[segIndex], [field]: value };
    setResult(r);
  };

  const updateAsset = (type: string, index: number, field: string, value: any) => {
    const r = { ...result };
    r.assets[type][index] = { ...r.assets[type][index], [field]: value };
    setResult(r);
  };

  const addSegment = (epIndex: number) => {
    const r = { ...result };
    const segs = r.episodes[epIndex].segments || [];
    // 原来取 lastNo+1：删掉中间片段后再新增会出现 1、3、4 的序号缺口，
    // 后端按 segmentNo 落库，缺口会一路带到分镜表里。改为取当前最大值 +1。
    const maxNo = segs.reduce((m: number, s: any) => Math.max(m, Number(s.segmentNo) || 0), 0);
    r.episodes[epIndex] = {
      ...r.episodes[epIndex],
      segments: [...segs, { segmentNo: maxNo + 1, summary: '', prompt: '', prompt_cn: '', characters: [], props: [], scenes: [], duration: 5 }],
    };
    setResult(r);
  };

  const removeSegment = (epIndex: number, segIndex: number) => {
    const r = { ...result };
    r.episodes[epIndex] = {
      ...r.episodes[epIndex],
      segments: r.episodes[epIndex].segments.filter((_: any, i: number) => i !== segIndex),
    };
    setResult(r);
  };

  const regenerateSegment = async (epIndex: number, segIndex: number) => {
    if (!id) return;
    const ep = result.episodes[epIndex];
    const seg = ep.segments[segIndex];
    const key = `${epIndex}-${segIndex}`;
    setRegenerating(key);
    try {
      const { data } = await api.post(`/api/drama/${id}/regenerate-segment`, {
        episodeNo: ep.episodeNo, segmentNo: seg.segmentNo,
      });
      const r = { ...result };
      r.episodes = [...r.episodes];
      r.episodes[epIndex] = { ...ep, segments: [...ep.segments] };
      r.episodes[epIndex].segments[segIndex] = { ...data.segment };
      if (data.newAssets && Object.keys(data.newAssets).length > 0) {
        r.assets = {
          characters: [...(r.assets?.characters || [])],
          props: [...(r.assets?.props || [])],
          scenes: [...(r.assets?.scenes || [])],
        };
        for (const type of ASSET_TYPES) {
          for (const a of data.newAssets[type] || []) {
            if (!a._kid) a._kid = `as_${Date.now()}_${kidSeq++}`;
            r.assets[type].push(a);
          }
        }
      }
      setResult(r);
      message.success(`片段 ${seg.segmentNo} 已重新生成`);
    } catch (err: any) {
      message.error(err.response?.data?.message || '重新生成失败');
    }
    setRegenerating(null);
  };

  const addAsset = (type: string) => {
    const r = { ...result };
    r.assets[type] = [...(r.assets[type] || []), { _kid: `as_${Date.now()}_${kidSeq++}`, name: '', description: '', prompt: '', prompt_cn: '' }];
    setResult(r);
  };

  const removeAsset = (type: string, index: number) => {
    const r = { ...result };
    r.assets[type] = r.assets[type].filter((_: any, i: number) => i !== index);
    setResult(r);
  };

  const handleSave = async () => {
    if (!id) return;
    setSaving(true);
    try {
      await api.put(`/api/drama/${id}/analysis`, { structured_result: result });
      setBaseline(stableStr(result));   // 保存成功后把当前状态设为新基线，dirty 自然归零
      savedRef.current = true;
      message.success('已保存');
    } catch (err: any) {
      message.error(err.response?.data?.message || '保存失败');
    }
    setSaving(false);
  };

  const handleConfirm = async () => {
    if (!id) return;
    setConfirming(true);
    try {
      await api.put(`/api/drama/${id}/analysis`, { structured_result: result });
      await api.post(`/api/drama/${id}/confirm-analysis`);
      savedRef.current = true;
      message.success('已确认并生成分集和资产');
      navigate(`/drama/${id}`);
    } catch (err: any) {
      message.error(err.response?.data?.message || '确认失败');
    }
    setConfirming(false);
  };

  if (loading) return <div className="ean-root"><div className="ean-stage"><Spin size="large" /></div></div>;
  if (!result) {
    return (
      <div className="ean-root">
        <div className="ean-stage">
          <span className="ean-empty__title">暂无分析结果</span>
          <span className="ean-empty__sub">先在项目页点「开始 AI 分析」，完成后才能在这里编辑</span>
          <Button className="ean-btn-brand" type="primary" onClick={() => navigate(`/drama/${id}`)}>返回项目详情</Button>
        </div>
      </div>
    );
  }

  const episodes = result.episodes || [];
  const assetCount = ASSET_TYPES.reduce((a, t) => a + (result.assets?.[t]?.length || 0), 0);
  const segTotal = episodes.reduce((a: number, e: any) => a + (e.segments?.length || 0), 0);

  return (
    <div className="ean-root">
      <button type="button" className="ean-back" onClick={goBack}>
        <ArrowLeftOutlined /> 返回项目详情
      </button>

      <div className="ean-head">
        <div className="ean-head__titles">
          <Title level={4} className="ean-head__title">编辑剧本分析结果</Title>
          <span className="ean-head__sub">查看、修改 AI 分析结果，确认后生成分集和资产</span>
        </div>
        {/* dirty 状态常驻可见，而不是等用户丢了数据才发现 */}
        <span className="ean-head__state" data-dirty={dirty || undefined}>
          {dirty ? '● 有未保存修改' : '○ 已保存'}
        </span>
      </div>

      {/* 原生 Tabs 换成令牌化页签：内容区在暗色下不再被 index.css 的 !important 钉平 */}
      <div className="ean-tabs" role="tablist">
        {TABS.map((t) => {
          const n = t.key === 'episodes' ? episodes.length : t.key === 'assets' ? assetCount : null;
          return (
            <button
              type="button"
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              className="ean-tab"
              data-on={tab === t.key || undefined}
              onClick={() => setTab(t.key)}
            >
              {t.label}
              {n !== null && <span className="ean-tab__n">{n}</span>}
            </button>
          );
        })}
      </div>

      {tab === 'info' && (
        <div className="ean-panel">
          <div className="ean-panel__bd">
            <div className="ean-field">
              <span className="ean-field__label">标题</span>
              <Input value={result.title} onChange={(e) => setResult({ ...result, title: e.target.value })} size="large" />
            </div>
            <div className="ean-field-row">
              <div className="ean-field ean-field--grow">
                <span className="ean-field__label">题材</span>
                <Input value={result.genre} onChange={(e) => setResult({ ...result, genre: e.target.value })} />
              </div>
              <div className="ean-field ean-field--fix">
                <span className="ean-field__label">集数</span>
                <InputNumber value={result.episodeCount} onChange={(v) => setResult({ ...result, episodeCount: v })} min={1} max={99} addonAfter="集" />
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'episodes' && (
        <div className="ean-list">
          {episodes.length === 0 && (
            <div className="ean-stage"><span className="ean-empty__title">分析结果里没有分集</span></div>
          )}
          {episodes.map((ep: any, epIndex: number) => {
            const isCollapsed = collapsed.has(epIndex);
            const segs = ep.segments || [];
            return (
              <section className="ean-ep" key={ep.episodeNo}>
                <header className="ean-ep__hd">
                  <button
                    type="button"
                    className="ean-ep__toggle"
                    onClick={() => setCollapsed(prev => { const n = new Set(prev); if (n.has(epIndex)) n.delete(epIndex); else n.add(epIndex); return n; })}
                    aria-expanded={!isCollapsed}
                  >
                    {isCollapsed ? <RightOutlined /> : <DownOutlined />}
                  </button>
                  {/* 集数角标用品牌渐变，替代原 antd <Tag color="purple">（#722ed1 预设色板） */}
                  <span className="ean-ep__no">{ep.episodeNo}</span>
                  <Input value={ep.title} onChange={(e) => updateEpisode(epIndex, 'title', e.target.value)}
                    className="ean-ep__title" placeholder="集标题" />
                  <InputNumber value={ep.duration} onChange={(v) => updateEpisode(epIndex, 'duration', v)}
                    min={30} max={600} addonAfter="秒" className="ean-ep__dur" />
                  <span className="ean-ep__cnt">{segs.length} 片段</span>
                </header>
                {!isCollapsed && (
                  <>
                    <div className="ean-ep__sum">
                      <TextArea value={ep.summary} onChange={(e) => updateEpisode(epIndex, 'summary', e.target.value)}
                        rows={2} placeholder="剧情概要" />
                    </div>
                    <div className="ean-segs">
                      {segs.map((seg: any, segIndex: number) => (
                        <article className="ean-seg" key={`${seg.segmentNo}-${segIndex}`}>
                          <div className="ean-seg__hd">
                            <span className="ean-seg__no">片段 {seg.segmentNo}</span>
                            <InputNumber value={seg.duration} onChange={(v) => updateSegment(epIndex, segIndex, 'duration', v)}
                              min={1} max={15} addonAfter="秒" className="ean-seg__dur" />
                            <div className="ean-seg__acts">
                              <Tooltip title="让 AI 重写这一段（会消耗积分）">
                                <Button type="text" size="small" icon={<ReloadOutlined />}
                                  loading={regenerating === `${epIndex}-${segIndex}`}
                                  onClick={() => regenerateSegment(epIndex, segIndex)}>重写</Button>
                              </Tooltip>
                              <Button type="text" danger size="small" icon={<DeleteOutlined />}
                                onClick={() => removeSegment(epIndex, segIndex)}>删除</Button>
                            </div>
                          </div>
                          {/* 三个文本域只靠 placeholder 区分是不成立的：一旦填了内容
                              placeholder 就消失，用户再也分不清「剧情 / 英文 prompt / 中文描述」哪是哪个。
                              所以补常驻小标签，而不是继续依赖占位符。 */}
                          <div className="ean-seg__field">
                            <span className="ean-seg__flabel">剧情概述</span>
                            <TextArea value={seg.summary} onChange={(e) => updateSegment(epIndex, segIndex, 'summary', e.target.value)}
                              rows={2} placeholder="这一段发生什么" className="ean-seg__ta" />
                          </div>
                          <div className="ean-seg__field">
                            <span className="ean-seg__flabel">英文提示词 · 给 AI 生图用</span>
                            <TextArea value={seg.prompt} onChange={(e) => updateSegment(epIndex, segIndex, 'prompt', e.target.value)}
                              rows={2} placeholder="English prompt for the image model" className="ean-seg__ta" />
                          </div>
                          <div className="ean-seg__field">
                            <span className="ean-seg__flabel">中文说明 · 给你自己看</span>
                            <TextArea value={seg.prompt_cn} onChange={(e) => updateSegment(epIndex, segIndex, 'prompt_cn', e.target.value)}
                              rows={2} placeholder="对应的中文描述" className="ean-seg__ta" />
                          </div>
                          {(seg.characters?.length || seg.props?.length || seg.scenes?.length) ? (
                            <div className="ean-seg__refs">
                              {seg.characters?.length > 0 && (
                                <span className="ean-seg__refs-grp"><i>角色</i>{seg.characters.map((c: string) => <Tag key={c} className="ean-ref" data-kind="char">{c}</Tag>)}</span>
                              )}
                              {seg.props?.length > 0 && (
                                <span className="ean-seg__refs-grp"><i>物品</i>{seg.props.map((p: string) => <Tag key={p} className="ean-ref" data-kind="prop">{p}</Tag>)}</span>
                              )}
                              {seg.scenes?.length > 0 && (
                                <span className="ean-seg__refs-grp"><i>场景</i>{seg.scenes.map((s: string) => <Tag key={s} className="ean-ref" data-kind="scene">{s}</Tag>)}</span>
                              )}
                            </div>
                          ) : (
                            <div className="ean-seg__refs ean-seg__refs--none">本片段未关联角色 / 物品 / 场景</div>
                          )}
                        </article>
                      ))}
                      <Button type="dashed" size="small" icon={<ThunderboltOutlined />} onClick={() => addSegment(epIndex)} className="ean-seg__add">
                        添加片段
                      </Button>
                    </div>
                  </>
                )}
              </section>
            );
          })}
        </div>
      )}

      {tab === 'assets' && (
        <div className="ean-list">
          {assetCount === 0 && (
            <div className="ean-stage"><span className="ean-empty__title">分析结果里没有资产</span></div>
          )}
          {ASSET_TYPES.map((type) => {
            const list = result.assets?.[type] || [];
            return (
              <section className="ean-assetgrp" key={type}>
                <header className="ean-assetgrp__hd">
                  <span className="ean-assetgrp__title">{ASSET_LABEL[type]}</span>
                  <span className="ean-assetgrp__n">{list.length}</span>
                  <Button type="text" size="small" onClick={() => addAsset(type)}>+ 新增</Button>
                </header>
                {list.length === 0 ? (
                  <div className="ean-assetgrp__empty">暂无{ASSET_LABEL[type]}，点「+ 新增」补一个</div>
                ) : (
                  <div className="ean-assets">
                    {list.map((asset: any, idx: number) => (
                      <article className="ean-asset" key={asset._kid || `${type}-${idx}`}>
                        <div className="ean-asset__hd">
                          <Input value={asset.name} onChange={(e) => updateAsset(type, idx, 'name', e.target.value)}
                            placeholder="名称" className="ean-asset__name" />
                          <Button type="text" danger size="small" icon={<DeleteOutlined />}
                            onClick={() => removeAsset(type, idx)}>删除</Button>
                        </div>
                        <div className="ean-seg__field">
                          <span className="ean-seg__flabel">描述</span>
                          <TextArea value={asset.description} onChange={(e) => updateAsset(type, idx, 'description', e.target.value)}
                            rows={2} placeholder="外观/用途描述" className="ean-seg__ta" />
                        </div>
                        <div className="ean-seg__field">
                          <span className="ean-seg__flabel">英文提示词 · 给 AI 生图用</span>
                          <TextArea value={asset.prompt} onChange={(e) => updateAsset(type, idx, 'prompt', e.target.value)}
                            rows={2} placeholder="English prompt" className="ean-seg__ta" />
                        </div>
                        <div className="ean-seg__field">
                          <span className="ean-seg__flabel">中文说明 · 给你自己看</span>
                          <TextArea value={asset.prompt_cn} onChange={(e) => updateAsset(type, idx, 'prompt_cn', e.target.value)}
                            rows={2} placeholder="对应的中文描述" className="ean-seg__ta" />
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      <footer className="ean-foot">
        <Text type="secondary" className="ean-foot__meta">
          {episodes.length} 集 · {segTotal} 片段 · {assetCount} 资产
        </Text>
        <div className="ean-foot__acts">
          <Button icon={<SaveOutlined />} loading={saving} onClick={handleSave} size="large" className="ean-btn-save">
            保存草稿
          </Button>
          <Button type="primary" icon={<CheckCircleOutlined />} loading={confirming} onClick={handleConfirm} size="large" className="ean-btn-brand">
            确认并生成
          </Button>
        </div>
      </footer>
    </div>
  );
}
