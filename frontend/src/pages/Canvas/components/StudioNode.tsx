import { useRef } from 'react';
import {
  ArrowUpOutlined, AudioOutlined, CheckOutlined, CloudUploadOutlined, DeleteOutlined,
  DownOutlined, EditOutlined, FileTextOutlined, FontSizeOutlined,
  LinkOutlined, PictureOutlined, RobotOutlined, ThunderboltOutlined, VideoCameraOutlined,
} from '@ant-design/icons';
import type { WFNode } from './WorkflowTypes';
import { NODE_META } from './WorkflowTypes';
import {
  STUDIO_IMAGE_MODELS, STUDIO_TEXT_MODELS, STUDIO_VIDEO_MODELS,
  studioNodeTitle, type StudioNodeType,
} from './StudioTypes';

interface Props {
  node: WFNode;
  index: number;
  selected: boolean;
  inMarquee: boolean;
  busy: boolean;
  cost: number;
  onChange: (id: string, patch: Partial<WFNode>) => void;
  onRemove: (id: string) => void;
  onUpload: (nodeId: string, type: StudioNodeType, file: File) => void;
  onGenerate: (node: WFNode) => void;
  onSelect: (id: string) => void;
  onSnapshot: () => void;
}

const MODELS = {
  text: STUDIO_TEXT_MODELS,
  image: STUDIO_IMAGE_MODELS,
  video: STUDIO_VIDEO_MODELS,
};

export default function StudioNode({
  node, index, selected, inMarquee, busy, cost,
  onChange, onRemove, onUpload, onGenerate, onSelect, onSnapshot,
}: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const meta = NODE_META[node.type];
  const p = node.params || {};
  const type = node.type as StudioNodeType;

  const patchParams = (patch: Record<string, any>) => {
    onChange(node.id, { params: { ...p, ...patch } });
  };
  const focusEdit = () => {
    onSelect(node.id);
    onSnapshot();
  };
  const stop = (e: React.SyntheticEvent) => {
    e.stopPropagation();
    onSelect(node.id);
  };

  const renderBody = () => {
    if (type === 'text') {
      return (
        <div className="studio-node__text-preview">
          {p.text || '双击编辑文本…'}
        </div>
      );
    }
    if (type === 'image') {
      return node.source?.url ? (
        <img className="studio-node__media" src={node.source.url} alt="图片预览" />
      ) : (
        <div className="studio-node__empty">
          <PictureOutlined className="studio-node__empty-icon" />
          <span>尝试上传生成图片</span>
          <button data-no-drag className="studio-node__upload-btn" onClick={(e) => { stop(e); fileRef.current?.click(); }}>
            <CloudUploadOutlined /> 上传图片
          </button>
        </div>
      );
    }
    if (type === 'video') {
      return node.source?.url ? (
        <video className="studio-node__media" src={node.source.url} muted playsInline preload="metadata" />
      ) : (
        <div className="studio-node__empty">
          <VideoCameraOutlined className="studio-node__empty-icon" />
          <span>尝试上传生成视频</span>
          <button data-no-drag className="studio-node__upload-btn" onClick={(e) => { stop(e); fileRef.current?.click(); }}>
            <CloudUploadOutlined /> 上传视频
          </button>
        </div>
      );
    }
    if (type === 'audio') {
      return node.source?.url ? (
        <div className="studio-node__audio-file">
          <AudioOutlined /> <span>{p.file_name || '已上传音频'}</span>
          <button data-no-drag className="studio-node__mini-del" title="移除音频" onClick={(e) => { stop(e); onChange(node.id, { source: null, params: { ...p, file_name: '' } }); }}><DeleteOutlined /></button>
        </div>
      ) : (
        <div className="studio-node__empty">
          <AudioOutlined className="studio-node__empty-icon" />
          <span>尝试上传生成音频</span>
          <button data-no-drag className="studio-node__upload-btn" onClick={(e) => { stop(e); fileRef.current?.click(); }}>
            <CloudUploadOutlined /> 上传音频
          </button>
        </div>
      );
    }
    return (
      <div className="studio-node__agent-state">
        <div className="studio-node__agent-status"><span className="studio-node__dot" />{p.status || '待开始'}</div>
        <div className="studio-node__agent-placeholder"><RobotOutlined /> 添加技能给我任务</div>
        <div className="studio-node__agent-none">无任务</div>
      </div>
    );
  };

  const renderPanel = () => {
    if (type === 'text') {
      return (
        <>
          <textarea
            data-no-drag className="studio-node__textarea studio-node__textarea--tall"
            placeholder="描述你想生成的文本…" value={p.text || ''}
            onFocus={focusEdit}
            onPointerDown={stop}
            onChange={(e) => patchParams({ text: e.target.value })}
          />
          <div className="studio-node__counter">{(p.text || '').length}/10000</div>
          <div className="studio-node__foot">
            <button data-no-drag className="studio-node__action" disabled={busy} onPointerDown={stop} onClick={() => onGenerate(node)}>
              <FontSizeOutlined /> {busy ? '生成中…' : '文本生成'} <DownOutlined />
            </button>
            <select data-no-drag className="studio-node__select" value={p.model || MODELS.text[0]}
              onFocus={focusEdit} onPointerDown={stop}
              onChange={(e) => patchParams({ model: e.target.value })}>
              {MODELS.text.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <button data-no-drag className="studio-node__send" title="生成文本" disabled={busy} onPointerDown={stop} onClick={() => onGenerate(node)}><ArrowUpOutlined /></button>
          </div>
        </>
      );
    }
    if (type === 'image') {
      return (
        <>
          <div className="studio-node__chips">
            {[['text2image', '文生图'], ['image2image', '图生图'], ['reference', '参考图']].map(([v, label]) => (
              <button key={v} data-no-drag
                className={`studio-node__chip ${p.mode === v ? 'is-active' : ''}`}
                onPointerDown={stop} onClick={() => { focusEdit(); patchParams({ mode: v }); }}>
                <PictureOutlined /> {label}
              </button>
            ))}
          </div>
          <textarea
            data-no-drag className="studio-node__textarea"
            placeholder="描述你想生成的画面…" value={p.prompt || ''}
            onFocus={focusEdit} onPointerDown={stop}
            onChange={(e) => patchParams({ prompt: e.target.value })}
          />
          <div className="studio-node__foot studio-node__foot--dense">
            <button data-no-drag className="studio-node__action" disabled={busy} onPointerDown={stop} onClick={() => onGenerate(node)}>
              <PictureOutlined /> {busy ? '生成中…' : '图片生成'} <DownOutlined />
            </button>
            <select data-no-drag className="studio-node__select" value={p.model || MODELS.image[0]}
              onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ model: e.target.value })}>
              {MODELS.image.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <select data-no-drag className="studio-node__select studio-node__select--sm" value={p.ratio || '1:1'}
              onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ ratio: e.target.value })}>
              {['1:1', '16:9', '9:16', '3:4', '4:3'].map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <select data-no-drag className="studio-node__select studio-node__select--sm" value={p.count || 1}
              onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ count: Number(e.target.value) })}>
              {[1, 2, 4].map((c) => <option key={c} value={c}>x{c}</option>)}
            </select>
            <span className="studio-node__credits"><ThunderboltOutlined /> {cost}</span>
            <button data-no-drag className="studio-node__send" title="生成图片" disabled={busy} onPointerDown={stop} onClick={() => onGenerate(node)}><ArrowUpOutlined /></button>
          </div>
        </>
      );
    }
    if (type === 'video') {
      return (
        <>
          <div className="studio-node__chips">
            {[['image2video', '图生视频'], ['text2video', '文生视频']].map(([v, label]) => (
              <button key={v} data-no-drag
                className={`studio-node__chip ${p.mode === v ? 'is-active' : ''}`}
                onPointerDown={stop} onClick={() => { focusEdit(); patchParams({ mode: v }); }}>
                <VideoCameraOutlined /> {label}
              </button>
            ))}
          </div>
          <div className="studio-node__chips studio-node__chips--top">
            <button data-no-drag className="studio-node__chip-icon" title="上传参考图" onPointerDown={stop} onClick={(e) => { stop(e); fileRef.current?.click(); }}><PictureOutlined /></button>
            <button data-no-drag className="studio-node__chip-icon" title="引用素材" onPointerDown={stop} onClick={() => onGenerate(node)}><LinkOutlined /></button>
          </div>
          <textarea
            data-no-drag className="studio-node__textarea"
            placeholder="描述您的修改或生成需求…" value={p.prompt || ''}
            onFocus={focusEdit} onPointerDown={stop}
            onChange={(e) => patchParams({ prompt: e.target.value })}
          />
          <div className="studio-node__counter">{(p.prompt || '').length}/5000</div>
          <div className="studio-node__foot studio-node__foot--dense">
            <button data-no-drag className="studio-node__action" disabled={busy} onPointerDown={stop} onClick={() => onGenerate(node)}>
              <VideoCameraOutlined /> {busy ? '生成中…' : '视频生成'} <DownOutlined />
            </button>
            <select data-no-drag className="studio-node__select" value={p.model || MODELS.video[0]}
              onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ model: e.target.value })}>
              {MODELS.video.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <select data-no-drag className="studio-node__select studio-node__select--sm" value={p.ratio || '16:9'}
              onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ ratio: e.target.value })}>
              {['16:9', '9:16', '1:1', '4:3'].map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <select data-no-drag className="studio-node__select studio-node__select--sm" value={p.seconds || 5}
              onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ seconds: Number(e.target.value) })}>
              {[5, 10].map((s) => <option key={s} value={s}>{s}S</option>)}
            </select>
            <select data-no-drag className="studio-node__select studio-node__select--sm" value={p.resolution || '720P'}
              onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ resolution: e.target.value })}>
              {['720P', '1080P'].map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <span className="studio-node__credits"><ThunderboltOutlined /> {cost}</span>
            <button data-no-drag className="studio-node__send" title="生成视频" disabled={busy} onPointerDown={stop} onClick={() => onGenerate(node)}><ArrowUpOutlined /></button>
          </div>
        </>
      );
    }
    if (type === 'audio') {
      return (
        <div className="studio-node__audio-panel">
          <div className="studio-node__audio-note">
            <AudioOutlined /> 音频节点当前仅支持上传，合成模型暂未接入
          </div>
          <button data-no-drag className="studio-node__audio-upload" onPointerDown={stop} onClick={(e) => { stop(e); fileRef.current?.click(); }}>
            <CloudUploadOutlined /> {p.file_name ? '更换音频' : '选择音频文件'}
          </button>
          {p.file_name && <div className="studio-node__audio-name"><CheckOutlined /> {p.file_name}</div>}
          <div className="studio-node__audio-hint">支持 mp3 / wav / m4a，单文件建议 ≤ 50MB</div>
        </div>
      );
    }
    return (
      <>
        <div className="studio-node__agent-head">
          <span>添加技能</span>
          <span className="studio-node__agent-badge" />
        </div>
        <div className="studio-node__chips studio-node__chips--skills">
          {[
            ['文档', <FileTextOutlined key="doc" />],
            ['图片', <PictureOutlined key="img" />],
            ['视频', <VideoCameraOutlined key="vid" />],
            ['音频', <AudioOutlined key="aud" />],
          ].map(([label, icon]) => (
            <button key={label as string} data-no-drag className="studio-node__skill" onPointerDown={stop} onClick={() => onGenerate(node)}>
              {icon}
            </button>
          ))}
        </div>
        <textarea
          data-no-drag className="studio-node__textarea studio-node__textarea--agent"
          placeholder="试试 @ 引用你的角色素材，让AI更像你的风格"
          value={p.prompt || ''} onFocus={focusEdit} onPointerDown={stop}
          onChange={(e) => patchParams({ prompt: e.target.value })}
        />
        <div className="studio-node__foot">
          <select data-no-drag className="studio-node__select" value={p.mode || 'Agent 模式'}
            onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ mode: e.target.value })}>
            {['Agent 模式', '询问'].map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <select data-no-drag className="studio-node__select studio-node__select--sm" value={p.askMode || '询问'}
            onFocus={focusEdit} onPointerDown={stop} onChange={(e) => patchParams({ askMode: e.target.value })}>
            {['询问', '直接执行'].map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <button data-no-drag className="studio-node__send" title="发送给 Agent" disabled={busy} onPointerDown={stop} onClick={() => onGenerate(node)}><ArrowUpOutlined /></button>
        </div>
      </>
    );
  };

  const accept = type === 'image' ? 'image/*' : type === 'video' ? 'video/*' : 'audio/*';

  return (
    <div
      data-node={node.id}
      className={`studio-node ${selected ? 'is-selected' : ''} ${inMarquee ? 'is-marquee' : ''}`}
      style={{ borderColor: selected ? meta.color : undefined }}
    >
      <div className="studio-node__header" style={{ background: meta.color }}>
        <span className="studio-node__header-icon">{renderHeaderIcon(type)}</span>
        <span className="studio-node__header-title">{studioNodeTitle(node, index)}</span>
        <button data-no-drag className="studio-node__header-btn" title="编辑节点" onPointerDown={stop} onClick={focusEdit}><EditOutlined /></button>
        <button data-no-drag className="studio-node__header-btn" title="删除节点" onPointerDown={stop} onClick={(e) => { e.stopPropagation(); onRemove(node.id); }}><DeleteOutlined /></button>
      </div>

      <div className="studio-node__body">{renderBody()}</div>
      <div className="studio-node__panel">{renderPanel()}</div>

      <input
        ref={fileRef} type="file" accept={accept} hidden data-no-drag
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onUpload(node.id, type, f);
          e.target.value = '';
        }}
      />
    </div>
  );
}

function renderHeaderIcon(type: StudioNodeType) {
  if (type === 'text') return <FontSizeOutlined />;
  if (type === 'image') return <PictureOutlined />;
  if (type === 'video') return <VideoCameraOutlined />;
  if (type === 'audio') return <AudioOutlined />;
  return <RobotOutlined />;
}
