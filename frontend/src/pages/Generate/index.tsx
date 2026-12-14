import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Form, Select, Input, Button, Tag,
  message, Upload, Typography, Space, Image, Modal, Empty, Tooltip, Alert, Progress, Switch, Segmented,
} from 'antd';
import { InboxOutlined, SendOutlined, ReloadOutlined, BulbOutlined, PictureOutlined, VideoCameraOutlined, SaveOutlined, CloseCircleOutlined, DeleteOutlined, RobotOutlined, CloseOutlined, LoadingOutlined, LeftOutlined, RightOutlined, InfoCircleOutlined, ZoomInOutlined } from '@ant-design/icons';
import api from '../../services/api';
import { useAuthStore } from '../../stores/authStore';
import { progressLabel } from '../../utils/progressLabel';
import './generate.css';   // 本页质感改造样式（作用域 .gen-root，见文件头注释）

const { TextArea } = Input;
const { Dragger } = Upload;
const { Text } = Typography;
const API_BASE = import.meta.env.VITE_API_BASE || '';
const getUrl = (p: string | null) => p ? (p.startsWith('http') ? p : API_BASE + p) : '';

const RATIO_LABELS: Record<string, string> = {
  '9:16': '竖屏', '16:9': '横屏', '1:1': '方屏', '4:3': '传统', '3:4': '海报', '21:9': '超宽',
};

/** 图片生图片：官方 agnes-image-2.1/2.5-flash 支持的全部 8 种比例，默认 3:4 */
const I2I_RATIOS = ['3:4', '9:16', '1:1', '4:3', '16:9', '2:3', '3:2', '21:9'];
/** 图片生图片：参考图上限。Agnes 图片 API 硬上限 6 张（2026-12-10 生产实测：传 7 张报 400「输入图数量不能超过 6」）。
 *  前端限到 6，避免选到第 7 张提交后被后端拒绝。 */
const I2I_MAX_IMAGES = 6;

/**
 * 参考图一致性：保持角色身份，只换场景动作。
 * - 后端复用 /api/generate/image-to-image（多参考图走 extra_body.image），不新增接口、不接新 provider、不动计费规则。
 * - 与四生图/视频模式同级的第五张卡片；独立表单状态，不与其他模式串图。
 * - 生产默认开启；如需紧急下线，构建时设 VITE_ENABLE_REF_CONSISTENCY=false 即可隐藏入口（回滚开关）。
 */
const REF_CONSISTENCY_ENABLED = import.meta.env.VITE_ENABLE_REF_CONSISTENCY !== 'false';

const IMAGE_PRESETS = [
  { label: '角色立绘', value: '一个全身角色形象，动态姿势，精致的服装细节，明亮的色彩，高品质，面部细节丰富，工作室灯光' },
  { label: '场景背景', value: '精致的场景背景，广角视角，环境细节丰富，氛围光影，色彩鲜明，高分辨率' },
  { label: '物品道具', value: '一个奇幻风格物品的特写，发光特效，精致设计，焦距清晰，细节丰富，居中构图' },
  { label: '战斗场面', value: '角色交战的动态场景，动作模糊，粒子特效，戏剧性光影，紧张氛围' },
  { label: '日常场景', value: '平静的日常生活场景，温暖的光线，柔和的色彩，舒适的氛围，背景细节丰富，日常风格' },
  { label: '风景全景', value: '令人惊叹的全景风景，壮丽的景色，丰富的色彩，大气透视，电影感构图' },
];

const VIDEO_PRESETS = [
  { label: '角色出场', value: '一个角色从右侧走入画面，镜头平滑跟随，戏剧性亮相，慢动作效果，电影感灯光' },
  { label: '动作打斗', value: '快节奏的动作场景，快速镜头切换，动态运动，打击特效，激烈的战斗编排' },
  { label: '场景推移', value: '镜头缓慢平移扫过环境细节，建立镜头，平滑过渡，氛围感，电影质感' },
  { label: '情感独白', value: '角色面部特写，背景柔焦，情感表情，镜头缓慢推进，亲密氛围' },
  { label: '追逐奔跑', value: '角色在环境中奔跑，手持镜头风格，动态运动，环境快速掠过，急促节奏' },
  { label: '转场过渡', value: '平滑的转场镜头，镜头飞过环境，无缝移动，电影感流畅，建立上下文' },
];

/** 参考图一致性专用提示词：强调"保持参考图角色身份，只换场景/动作/光线" */
/** 参考图用途：提交时按序号拼成 <Picture N> 英文分工前缀（Agnes 图生图支持） */
const REF_ROLE_OPTIONS = [
  { label: '五官 / 身份', value: 'face' },
  { label: '服装 / 配饰', value: 'outfit' },
  { label: '姿势 / 动作', value: 'pose' },
  { label: '场景 / 背景', value: 'scene' },
  { label: '风格 / 画风', value: 'style' },
  { label: '不指定', value: 'none' },
] as const;
/** P0：上传时算 SHA-256，用于检测「同一张图被上传两次并赋不同用途」。 */
async function sha256File(file: File): Promise<string> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return ''; }
}

/** P0 属性级抑制：第一句保持旧探针兼容，第二句明确该图「只能取什么 / 不能取什么」。
 *  生产 58–60 证明：同一张全身插画同时当「服装」和「姿势」时，模型会整图搬运，
 *  所以必须在提示词里逐属性封锁跨特征复制。 */
const REF_ROLE_EN: Record<string, string> = {
  face: 'the character face and identity reference. Extract ONLY facial identity from it; do NOT copy its background, outfit, pose or art style',
  outfit: 'the outfit and accessories reference. Extract ONLY garment cut, colors and accessories from it; do NOT copy the person face, pose, background or art style',
  pose: 'the pose and body gesture reference. Extract ONLY body geometry, stance, limb direction, weight shift and hand positions; do NOT copy the person face, hair, clothing, props, background or art style',
  scene: 'the background scene reference. Extract ONLY the environment or graphic pattern; if this image contains a person, IGNORE that person completely',
  style: 'the visual style reference. Extract ONLY rendering style and texture; do NOT copy its subject, outfit, pose or background',
};

/** 结构化提示词构造器：把提示词拆成 6 个维度，拼成模型易读的完整描述。
 *  原「质感+背景模板」「快速模板」的场景/质感词已并入这里的选项。 */
const STRUCT_FIELDS = [
  {
    key: 'identity', label: '身份锁定', placeholder: '默认锁定参考图角色',
    options: [
      { label: '严格锁定（推荐）', value: '严格保持参考图中人物的面部、发型、体型、服装配色与配饰细节完全一致' },
      { label: '仅锁五官', value: '保持参考图人物的五官与面部特征一致' },
      { label: '仅锁服装', value: '保持参考图人物的服装配色与配饰一致' },
    ],
  },
  {
    key: 'shot', label: '景别', placeholder: '选择取景范围',
    options: [
      { label: '头部特写', value: '大头照特写，只保留角色的头部与肩膀，面部占据画面主体' },
      { label: '半身特写', value: '半身特写，只保留角色上半身' },
      { label: '全身立绘', value: '全身立绘，展示完整身形与服装' },
      { label: '中景', value: '中景构图，角色占画面约三分之二' },
    ],
  },
  {
    key: 'scene', label: '场景', placeholder: '选择或输入场景',
    options: [
      { label: '黄昏城市天际线', value: '背景为黄昏城市天际线' },
      { label: '古风庭院', value: '背景为古风庭院与远山，晨雾' },
      { label: '雨夜霓虹街道', value: '背景为赛博朋克雨夜街道' },
      { label: '产品写真棚', value: '商业写真棚拍，纯净渐变背景' },
    ],
  },
  {
    key: 'lighting', label: '光线', placeholder: '选择光线风格',
    options: [
      { label: '电影级布光', value: '电影级布光，戏剧性光影' },
      { label: '伦勃朗式布光', value: '伦勃朗式布光，明暗对比强烈' },
      { label: '柔和自然光', value: '柔和自然光，通透干净' },
      { label: '三点布光', value: '商业摄影三点布光，柔和均匀' },
    ],
  },
  {
    key: 'texture', label: '质感', placeholder: '选择画面质感',
    options: [
      { label: '胶片颗粒', value: '电影海报级质感，胶片颗粒，色调统一，8K 超清细节' },
      { label: '皮肤纹理', value: '皮肤纹理细腻自然，高清微距细节' },
      { label: '工笔画质感', value: '工笔画质感，细腻纹理' },
      { label: '时尚杂志风', value: '时尚杂志风，高级质感' },
    ],
  },
  {
    key: 'background', label: '背景处理', placeholder: '选择背景处理方式',
    options: [
      { label: '浅景深虚化', value: '85mm 镜头浅景深，背景自然虚化' },
      { label: '场景融合', value: '人物与背景自然融合，光照方向一致' },
      { label: '干净纯色', value: '背景干净纯色，突出主体' },
      { label: '环境延伸', value: '背景环境自然延伸，空间感强' },
    ],
  },
] as const;

function PromptPresets({ presets, onSelect, smartGenerate, hasImages, smartPlan, prompt, smartPlanLoading }: {
  presets: typeof IMAGE_PRESETS;
  onSelect: (v: string) => void;
  smartGenerate?: () => void;
  hasImages?: boolean;
  smartPlan?: () => void;
  prompt?: string;
  smartPlanLoading?: boolean;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className="gen-presets">
      <div className="gen-presets__bar">
        <Button type="text" size="small" className="gen-presets__btn" data-on={show ? '1' : '0'} icon={<BulbOutlined />} onClick={() => setShow(!show)}>
          {show ? '收起' : '快速模板'}
        </Button>
        {smartGenerate && (
          <Button
            type="text"
            size="small"
            className="gen-presets__btn"
            icon={<RobotOutlined />}
            onClick={smartGenerate}
            disabled={!hasImages}
            title={hasImages ? '根据图片智能生成描述' : '请先上传或选择图片'}
          >
            根据图片描述
          </Button>
        )}
        {smartPlan && (
          <Button
            type="text"
            size="small"
            className="gen-presets__btn"
            icon={smartPlanLoading ? <LoadingOutlined /> : <RobotOutlined />}
            onClick={smartPlan}
            loading={smartPlanLoading}
            disabled={smartPlanLoading || !prompt || prompt.trim().length < 2}
            title={!prompt || prompt.trim().length < 2 ? '请先输入创意描述' : 'AI 帮你扩展成详细视频描述'}
          >
            {smartPlanLoading ? '规划中...' : 'AI 智能规划'}
          </Button>
        )}
      </div>
      {show && (
        <div className="gen-presets__chips">
          {presets.map((p) => (
            <span key={p.label} className="gen-presets__chip" onClick={() => onSelect(p.value)}>
              {p.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// 相对时间（生成历史侧栏）
function timeAgo(value: string) {
  if (!value) return '';
  const diff = Math.max(0, Date.now() - new Date(value).getTime());
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}小时前`;
  return `${Math.floor(diff / 86400000)}天前`;
}

export default function GeneratePage() {
  const [tabKey, setTabKey] = useState('text-to-image');
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 768px)').matches);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = () => setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const [loading, setLoading] = useState(false);
  const [history, setHistory] = useState<any[]>([]);
  // 结果区轮播：本次会话提交的任务 id（最新在前），关闭即移除
  const [resultIds, setResultIds] = useState<number[]>([]);
  const [currentIdx, setCurrentIdx] = useState(0);
  const navigate = useNavigate();
  const [uploadFileList, setUploadFileList] = useState<any[]>([]);
  const [saveModal, setSaveModal] = useState<{ visible: boolean; record: any; name: string; type: string; description: string; promptCn: string }>({ visible: false, record: null, name: '', type: 'character', description: '', promptCn: '' });
  // 预览弹窗（图片预览 / 视频预览，点击右侧历史或结果打开）
  const [preview, setPreview] = useState<{ task: any; item?: any } | null>(null);
  const [previewIdx, setPreviewIdx] = useState(0);
  const [planLoading, setPlanLoading] = useState(false);
  const [creditRules, setCreditRules] = useState<any>(null);
  const [voiceList, setVoiceList] = useState<any[]>([]);
  // 阶段3 3.2：队列状态，用于把「排队等待中」变成可感知的位次与预计时长
  const [queueStatus, setQueueStatus] = useState<{ active: number; pending: number; maxConcurrent: number; estimateMinutesPerTask: number; roughlyWaitMinutes: number } | null>(null);

  const voiceOptions = voiceList.map((v: any) => ({
    // 星予（qwen-audio TTS）为推荐默认音色（2026-10-21 拍板）
    label: v.id === 'xingyu' ? '星予（推荐）' : `${v.name}（${v.gender === 'female' ? '女' : '男'}·${v.style}）`,
    value: v.id,
  }));

  const [assetTab, setAssetTab] = useState<'character' | 'scene' | 'prop'>('character');
  const [assetSource, setAssetSource] = useState<'upload' | 'library'>('library');
  const [globalAssets, setGlobalAssets] = useState<any[]>([]);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [selectedLibraryAssets, setSelectedLibraryAssets] = useState<any[]>([]);
  const MAX_LIBRARY_ASSETS = 9;

  const [formTextToImage] = Form.useForm();
  const [formTextToVideo] = Form.useForm();
  const [formImageToVideo] = Form.useForm();
  const [formImageToImage] = Form.useForm();

  // 参考图点击放大：所有模式共用一套受控预览，方便用户核对上传/选择的图是否正确。
  // 缩略图 onClick 只 openImagePreview（素材库格子会 stopPropagation 避免触发选中 toggle）。
  const [imagePreview, setImagePreview] = useState<{ url: string; visible: boolean }>({ url: '', visible: false });
  const openImagePreview = (url: string) => {
    const final = getUrl(url);
    if (final) setImagePreview({ url: final, visible: true });
  };
  const closeImagePreview = () => setImagePreview((p) => ({ ...p, visible: false }));

  // 图片生图片独立状态：不与其他 tab 共享 assetSource/uploadFileList/selectedLibraryAssets，
  // 避免串图、上传回调写错表单、提交后被 doGenerate 清空等耦合（方案 §11.3）
  const [i2iAssetSource, setI2iAssetSource] = useState<'upload' | 'library'>('library');
  const [i2iUploadFileList, setI2iUploadFileList] = useState<any[]>([]);
  const [i2iSelectedAssets, setI2iSelectedAssets] = useState<any[]>([]);
  const modelImageToImage = Form.useWatch('model', formImageToImage) || 'agnes-image-2.5-flash';
  const i2iImageSizeWatch = Form.useWatch('image_size', formImageToImage) || '1K';

  // 参考图一致性：再次独立一套状态，避免与 i2i / i2v 串图
  const [formRefConsistency] = Form.useForm();
  const [refAssetSource, setRefAssetSource] = useState<'upload' | 'library'>('library');
  const [refUploadFileList, setRefUploadFileList] = useState<any[]>([]);
  const [refSelectedAssets, setRefSelectedAssets] = useState<any[]>([]);
  const modelRefConsistency = Form.useWatch('model', formRefConsistency) || 'agnes-image-2.5-flash';
  const refImageSizeWatch = Form.useWatch('image_size', formRefConsistency) || '1K';
  // 每张参考图的用途：按「来源 + 资产/文件 id」存，增删图片不会串位；
  // 提交时再按当前顺序转成 <Picture 1..N>（Agnes 图生图支持的多图引用写法）。
  const [refRoles, setRefRoles] = useState<Record<string, string>>({});
  const refRoleOptions = REF_ROLE_OPTIONS.map((o) => ({ label: o.label, value: o.value }));
  const refImageKey = (source: 'upload' | 'library', item: any) =>
    `${source}:${source === 'library' ? item.id : item.uid}`;
  // 默认第 1 张锁五官身份，其余不指定
  const refRoleOf = (source: 'upload' | 'library', item: any, index: number) =>
    refRoles[refImageKey(source, item)] || (index === 0 ? 'face' : 'none');
  const setRefRole = (source: 'upload' | 'library', item: any, role: string) =>
    setRefRoles((prev) => ({ ...prev, [refImageKey(source, item)]: role }));

  // 结构化提示词构造器：各维度值（选项 value 或用户自定义输入）
  const [structValues, setStructValues] = useState<Record<string, string>>({ identity: STRUCT_FIELDS[0].options[0].value });
  const [structOpen, setStructOpen] = useState(false);

  /** 按图片当前顺序拼 Agnes 多图分工前缀，例如：
   *  "Use <Picture 1> as the character face and identity reference. Use <Picture 2> as the outfit reference. " */
  const buildRefRolePrefix = (): string => {
    const images = refAssetSource === 'library'
      ? refSelectedAssets
      : refUploadFileList.filter((f: any) => f.status === 'done');
    const clauses: string[] = [];
    images.forEach((item: any, index: number) => {
      const role = refRoleOf(refAssetSource, item, index);
      if (role !== 'none' && REF_ROLE_EN[role]) {
        clauses.push(`Use <Picture ${index + 1}> as ${REF_ROLE_EN[role]}.`);
      }
    });
    if (!clauses.length) return '';
    // P0 全局约束：多图一致性必须锁定为「一个人、重新渲染、光影自洽」，否则模型会拼贴参考图像素。
    const globalRule = 'Generate ONE single person in the final image. Re-render the character from scratch in the target scene; do NOT paste or composite pixels from any reference. Unified lighting direction, consistent perspective and a soft contact shadow under the feet. No collage, no cutout look, no extra people.';
    return clauses.join(' ') + ' ' + globalRule + ' ';
  };

  /** 当某张参考图被指定为「场景/背景」时，提示词里不能再有要求虚化/纯色背景的描述。
   *  实测（Temp/qwenwork/studio1209/bg-lock2）：同一组图，"大头照特写+85mm浅景深背景虚化"+
   *  "以图3为背景" → 模型优先执行虚化，背景没锁住；去掉矛盾指令后图3背景完整复刻。
   *  这里在提交前剔除冲突短语（负向句如"严禁纯色背景"保留），并追加背景锁定强化。 */
  const sanitizePromptForSceneLock = (prompt: string, roles: string[], sceneDesc = ''): string => {
    if (!roles.includes('scene')) return prompt;
    const isConflict = (s: string) =>
      /虚化|浅景深|柔焦|bokeh/i.test(s) ||
      (/纯色/.test(s) && !/严禁|不要|避免|禁止|取消|不用|非纯色/.test(s)) ||
      // 剔除写死"真实场景/建筑地面植被"的背景来源从句：会让模型嫌海报不真实而换用别的图场景。
      // 按逗号切分后这些词会散成碎片（保留其建筑 / 地面 / 植被与光线氛围），故逐碎片匹配。
      /真实场景|真实环境|保留其建筑|^地面$|植被与光线|建筑、地面|空间结构|地面与墙面/.test(s);
    const cleaned = String(prompt || '')
      .split(/(?<=[。；;！？\n])/)
      .map((seg) => seg.split(/[，,]/).map((c) => c.trim()).filter(Boolean)
        .filter((c) => !isConflict(c)).join('，'))
      .filter(Boolean).join('')
      .replace(/，{2,}/g, '，').replace(/^，|，$/g, '').trim();
    // 2026-12-11 用户实测：lock 里写具体示例（蓝金海报/雨夜水岸）会让模型从「非背景」参考图里抄图案。
    // 正确做法是让用户/构造器给出所选背景图自身的描述；没有描述时只做中性自概括，绝不列示例。
    const desc = String(sceneDesc || '').trim().replace(/\s+/g, ' ').slice(0, 300);
    const common = ' Completely IGNORE the backgrounds of ALL other reference images, even if they are visually striking, graphic, poster-like, scenic or colorfully patterned. Do NOT use any pattern, poster, scenery or color scheme from an image that is not marked as background. If the background image contains a person, IGNORE that person and use only the surroundings. Place the single character naturally in this background, re-light the character to match its color temperature, keep perspective consistent and add a soft contact shadow. No pure-color or blurred background.';
    const lock = desc
      ? ` CRITICAL BACKGROUND BINDING: The marked background image shows: ${desc}. Use ONLY this described background for the final image.${common} 背景处理：被标为背景的图是：${desc}。最终只使用这个背景；其它参考图的背景一律不用，即使更醒目、更像海报或图案丰富；若图中有人物则忽略人物，只取环境或图案；按新人物重新布光并补接地阴影；不要纯色/虚化。`
      : ` CRITICAL BACKGROUND BINDING: Before drawing, silently identify the exact visible background content of the reference image marked as background in 5-10 concrete words, describing only that image's actual environment, colors, structures and layout. Then use ONLY that identified background for the final image.${common} 背景处理：先在脑中只用 5–10 个具体词概括被标为背景的那张图自身可见的环境、色彩、结构与布局，最终只使用这个概括出的背景；其它参考图的背景一律不用，即使更醒目、更像海报或图案丰富；若图中有人物则忽略人物，只取环境或图案；按新人物重新布光并补接地阴影；不要纯色/虚化。`;
    return cleaned ? `${cleaned}${/[。；;！？]$/.test(cleaned) ? '' : '。'}${lock}` : lock.trim();
  };

  /** 与 <Picture N> 同序的用途列表，传给 AI 反推接口，避免它按默认顺序乱分配角色 */
  const refRolesInOrder = (): string[] => {
    const images = refAssetSource === 'library'
      ? refSelectedAssets
      : refUploadFileList.filter((f: any) => f.status === 'done');
    return images.map((item: any, index: number) => refRoleOf(refAssetSource, item, index));
  };

  /** P0：检测同一张图被分配多个不同用途。上传图用 SHA-256（同一文件改文件名也能识别），
   *  素材库用 image_url 识别。生产 58–60 就是同一张全身图同时当「服装」和「姿势」。 */
  const refRoleWarnings = (): string[] => {
    const items = refAssetSource === 'library' ? refSelectedAssets : refUploadFileList.filter((f: any) => f.status === 'done');
    const groups = new Map<string, Array<{ idx: number; role: string }>>();
    items.forEach((item: any, idx: number) => {
      const sig = refAssetSource === 'library'
        ? `lib:${String(item.image_url || '').split('?')[0]}`
        : `up:${String(item.response?.hash || item.hash || '')}`;
      if (!sig || sig.endsWith(':')) return;
      const role = refRoleOf(refAssetSource, item, idx);
      if (role === 'none') return;
      const list = groups.get(sig) || [];
      list.push({ idx: idx + 1, role });
      groups.set(sig, list);
    });
    const warnings: string[] = [];
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const roles = Array.from(new Set(list.map((x) => x.role)));
      if (roles.length < 2) continue;
      const nums = list.map((x) => x.idx).join('、');
      const labels = roles.map((r) => refRoleOptions.find((o) => o.value === r)?.label || r).join(' / ');
      warnings.push(`第 ${nums} 张是同一张图，却分别设为「${labels}」。模型会把整张图的人物照搬，建议换成不同图片，或只保留一种用途。`);
    }
    return warnings;
  };

  /** 构造器中已选的维度，作为「生成目标」一起传给 AI 反推；未选的不传 */
  const refStructHints = (): string[] => STRUCT_FIELDS
    .map((f) => {
      const v = String(structValues[f.key] || '').trim();
      return v ? `${f.label}：${v}` : '';
    })
    .filter(Boolean);

  const buildStructuredPrompt = () => {
    const parts = STRUCT_FIELDS
      .map((f) => String(structValues[f.key] || '').trim())
      .filter(Boolean);
    if (parts.length === 0) { message.warning('请至少选择一个维度'); return; }
    const prompt = `${parts.join('，')}，高品质成片`.replace(/，，/g, '，');
    formRefConsistency.setFieldsValue({ prompt });
    message.success('已生成结构化提示词，可直接微调或生成');
  };

  // 使用 Form.useWatch 让 prompt 值变成响应式，按钮状态才能实时更新
  const promptTextToImage = Form.useWatch('prompt', formTextToImage) || '';
  const promptTextToVideo = Form.useWatch('prompt', formTextToVideo) || '';
  const promptImageToVideo = Form.useWatch('prompt', formImageToVideo) || '';

  // 预计扣费：文生图按张数、文生视频按时长×分辨率（需积分规则）
  const numImagesWatch = Form.useWatch('num_images', formTextToImage) || 1;
  const imageSizeWatch = Form.useWatch('image_size', formTextToImage) || '1K';
  // 2026-11-05：全站生图统一 Agnes，用户可在这三款之间切换
  const modelTextToImage = Form.useWatch('model', formTextToImage) || 'agnes-image-2.5-flash';
  const resolutionWatch = Form.useWatch('resolution', formTextToVideo) || '720p';
  const durationWatch = Form.useWatch('duration', formTextToVideo) || 5;
  const estimateCost = (mode: string): number | null => {
    if (!creditRules) return null;
    if (mode === 'text-to-image') {
      // Agnes 档位阶梯（1K=基础 / 2K=×2 / 3K=×4 / 4K=×8，读 credit-rules 实时值）
      const tierMult = creditRules.image_size_multipliers?.[imageSizeWatch] ?? 1;
      return creditRules.image_per_image * tierMult * numImagesWatch;
    }
    const rateKey = resolutionWatch === '1080p' ? 'video_1080p_per_5s'
      : resolutionWatch === '480p' ? 'video_480p_per_5s' : 'video_720p_per_5s';
    const rate = creditRules[rateKey] || creditRules.video_720p_per_5s || 20;
    return rate * Math.ceil(durationWatch / (creditRules.video_unit_seconds || 5));
  };

  const fetchHistory = useCallback(async (page = 1) => {
    try {
      const { data } = await api.get('/api/generate/tasks', { params: { page, limit: 20 } });
      setHistory(data.items || []);
      // 扣费发生在提交时、退款发生在后台任务失败时；顶部积分来自登录时缓存的 authStore，
      // 必须随任务状态一起刷新，否则用户会看到「成功不扣分 / 失败才变」的假象。
      void useAuthStore.getState().refreshUser();
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    fetchHistory();
    api.get('/api/generate/credit-rules').then(({ data }) => setCreditRules(data)).catch(() => setCreditRules(null));
    api.get('/api/generate/tts-voices').then(({ data }) => setVoiceList(data || [])).catch(() => setVoiceList([]));
  }, [fetchHistory]);

  // 自动轮询：有 pending/processing 任务或正在提交时，每 3 秒静默刷新。
  // 串行化：上一个请求未返回前不再发下一个（递归 setTimeout + in-flight 标志）。
  const hasActiveTask = history.some(r => r.status === 'pending' || r.status === 'processing');
  useEffect(() => {
    if (!hasActiveTask && !loading) return;
    let stopped = false;
    let inflight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (stopped || inflight) return;
      inflight = true;
      try {
        await fetchHistory();
        api.get('/api/generate/queue-status').then(({ data }) => setQueueStatus(data)).catch(() => undefined);
      } catch { /* ignore */ }
      finally {
        inflight = false;
        if (!stopped) timer = setTimeout(tick, 3000);
      }
    };
    void tick();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [hasActiveTask, loading, fetchHistory]);

  const fetchGlobalAssets = useCallback(async (type: string) => {
    setAssetsLoading(true);
    try {
      const { data } = await api.get('/api/global-assets', { params: { type, limit: 50 } });
      const items = data.items || data || [];
      setGlobalAssets(items.filter((a: any) => a.image_url));
    } catch {
      setGlobalAssets([]);
    }
    setAssetsLoading(false);
  }, []);

  useEffect(() => {
    if (assetSource === 'library') {
      fetchGlobalAssets(assetTab);
    }
  }, [assetSource, assetTab, fetchGlobalAssets]);

  // 图片生图片用独立来源状态，但资产列表数据可共享（只读）
  useEffect(() => {
    if (i2iAssetSource === 'library') {
      fetchGlobalAssets(assetTab);
    }
  }, [i2iAssetSource, assetTab, fetchGlobalAssets]);

  // 参考图一致性同样复用只读资产列表
  useEffect(() => {
    if (refAssetSource === 'library') {
      fetchGlobalAssets(assetTab);
    }
  }, [refAssetSource, assetTab, fetchGlobalAssets]);

  // 预览弹窗多图左右键切换
  useEffect(() => {
    if (!preview) return;
    const task = preview.task;
    if (task?.type === 'image') {
      try {
        const d = JSON.parse(task.output_data || '[]');
        const arr = Array.isArray(d) ? d : [];
        if (arr.length <= 1) return;
        const onKey = (e: KeyboardEvent) => {
          if (e.key === 'ArrowLeft') { e.preventDefault(); setPreviewIdx(i => Math.max(0, i - 1)); }
          if (e.key === 'ArrowRight') { e.preventDefault(); setPreviewIdx(i => Math.min(arr.length - 1, i + 1)); }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      } catch { return; }
    }
  }, [preview]);

  const toggleLibraryAsset = (asset: any) => {
    const exists = selectedLibraryAssets.find((a: any) => a.id === asset.id);
    if (exists) {
      setSelectedLibraryAssets(selectedLibraryAssets.filter((a: any) => a.id !== asset.id));
    } else {
      if (selectedLibraryAssets.length >= MAX_LIBRARY_ASSETS) {
        message.warning(`最多只能选择${MAX_LIBRARY_ASSETS}张图片`);
        return;
      }
      setSelectedLibraryAssets([...selectedLibraryAssets, asset]);
    }
  };

  const removeLibraryAsset = (assetId: number) => {
    setSelectedLibraryAssets(selectedLibraryAssets.filter((a: any) => a.id !== assetId));
  };

  const clearLibraryAssets = () => {
    setSelectedLibraryAssets([]);
  };

  const generateSmartDescription = async (
    form: any,
    images: string[],
    mode: 'video' | 'i2i' = 'video',
    roles?: string[],
    structured?: string[],
  ) => {
    if (!images || images.length === 0) {
      message.warning('请先上传图片');
      return;
    }
    const hideLoading = message.loading('正在智能分析图片...', 0);
    try {
      const { data } = await api.post('/api/generate/smart-describe', {
        images,
        mode,
        ...(roles?.length ? { roles } : {}),
        ...(structured?.length ? { structured } : {}),
      });
      form.setFieldsValue({ prompt: data.description });
      hideLoading();
      message.success('描述生成成功！');
    } catch (err: any) {
      hideLoading();
      message.error(err.response?.data?.message || '智能描述生成失败');
    }
  };

  const generateSmartPlan = async (form: any, images: string[], mode: string = 'video') => {
    const prompt = form.getFieldValue('prompt') || '';
    if (!prompt || prompt.trim().length < 2) {
      message.warning('请先输入创意描述');
      return;
    }
    const style = form.getFieldValue('style') || 'realistic';
    const duration = form.getFieldValue('duration') || 5;
    const voiceoverType = form.getFieldValue('voiceover_type') || 'character';
    const loadingText = mode === 't2i' ? 'AI 正在规划图片描述...' : 'AI 正在规划视频描述...';
    const hideLoading = message.loading(loadingText, 0);
    setPlanLoading(true);
    try {
      const { data } = await api.post('/api/generate/smart-plan', {
        prompt,
        images: images.length > 0 ? images : undefined,
        mode,
        style,
        duration,
        voiceoverType,
      });
      const patch: any = { prompt: data.prompt };
      if (mode !== 't2i' && data.voiceover) {
        patch.voiceover_text = data.voiceover;
      }
      if (mode !== 't2i' && data.cover_prompt) {
        patch.cover_prompt = data.cover_prompt;
      }
      form.setFieldsValue(patch);
      hideLoading();
      setPlanLoading(false);
      message.success('智能规划完成！');
    } catch (err: any) {
      hideLoading();
      setPlanLoading(false);
      message.error(err.response?.data?.message || '智能规划失败');
    }
  };

  const doGenerate = async (url: string, body: any, form: any) => {
    setLoading(true);
    try {
      const { data } = await api.post(url, body);
      message.success('生成任务已提交');
      if (data?.taskId) {
        setResultIds(prev => [data.taskId, ...prev.filter(id => id !== data.taskId)].slice(0, 10));
      }
      // 重置表单但保留提示词与配音设置：失败/继续生成时无需重打（2026-10-21 拍板）
      const keptPrompt = body?.prompt || '';
      const keptVoiceover = {
        voiceover: body?.voiceover,
        voiceover_type: body?.voiceover_type,
        tts_voice: body?.tts_voice,
        voiceover_text: body?.voiceover_text,
      };
      form.resetFields();
      form.setFieldsValue({ prompt: keptPrompt, ...keptVoiceover });
      setUploadFileList([]);
      setSelectedLibraryAssets([]);
      fetchHistory();
    } catch (err: any) {
      message.error(err.response?.data?.message || '生成失败');
      fetchHistory();
    } finally {
      setLoading(false);
    }
  };

  const openSaveModal = (record: any) => {
    try {
      const data = JSON.parse(record.output_data || '{}');
      const url = data.url || data[0]?.url;
      const input = JSON.parse(record.input_data || '{}');
      const prompt = record.prompt || input.prompt || '';
      const defaultType = record.type === 'video' ? 'video' : 'character';
      setSaveModal({ visible: true, record: { ...record, _url: url }, name: prompt.slice(0, 50) || '', type: defaultType, description: '', promptCn: '' });
    } catch { message.error('无法获取生成结果'); }
  };

  const handleSaveToGlobal = async () => {
    try {
      const { record, name, type, description, promptCn } = saveModal;
      const input = JSON.parse(record.input_data || '{}');
      const prompt = record.prompt || input.prompt || '';
      const isVideo = type === 'video';
      const payload: any = {
        type, name, description: description || '', prompt, prompt_cn: promptCn || '',
        source_type: 'generate', tags: type,
      };
      if (isVideo) {
        payload.video_url = record._url;
        payload.image_url = null;
      } else {
        payload.image_url = record._url;
      }
      await api.post('/api/global-assets', payload);
      message.success('已保存到大资产库');
      setSaveModal({ visible: false, record: null, name: '', type: 'character', description: '', promptCn: '' });
    } catch (err: any) {
      message.error(err.response?.data?.message || '保存失败');
    }
  };

  const handleRetry = async (id: number) => {
    try {
      await api.post(`/api/generate/tasks/${id}/retry`);
      message.success('任务已重新提交');
      fetchHistory();
    } catch (err: any) {
      message.error(err.response?.data?.message || '重试失败');
    }
  };

  const handleDelete = (id: number) => {
    Modal.confirm({
      title: '确认删除',
      content: '删除后数据无法恢复！',
      okText: '确认',
      okType: 'danger',
      cancelText: '取消',
      onOk: async () => {
        try {
          await api.delete(`/api/generate/tasks/${id}`);
          message.success('删除成功');
          setResultIds(prev => prev.filter(x => x !== id));
          fetchHistory();
        } catch (err: any) {
          message.error(err.response?.data?.message || '删除失败');
        }
      },
    });
  };

  // Agnes Video 2.5 Flash（2026-10-21）：仅支持 720P；seconds 4~12
  const videoResolutions = ['720p'];
  const videoRatios = ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9'];
  // Agnes 官方 seconds 支持 4~12 任意整数（2026-10-26 用户拍板放开全档）
  const videoDurations: number[] = [4, 5, 6, 7, 8, 9, 10, 11, 12];

  const uploadProps = {
    name: 'file',
    multiple: true,
    maxCount: MAX_LIBRARY_ASSETS,
    fileList: uploadFileList,
    onPreview: (file: any) => openImagePreview(file.response?.url || file.url),
    onChange(info: any) {
      setUploadFileList(info.fileList.slice(-MAX_LIBRARY_ASSETS));
      const urls = info.fileList
        .filter((f: any) => f.status === 'done')
        .map((f: any) => f.response?.url || f.url);
      formImageToVideo.setFieldsValue({
        image_url: urls[0] || '',
        media: urls.map((url: string) => ({ type: 'image', url })),
      });
    },
    customRequest: async (options: any) => {
      const formData = new FormData();
      formData.append('file', options.file);
      try {
        const { data } = await api.post('/api/media/upload', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        options.onSuccess(data);
      } catch (err: any) {
        options.onError(err);
      }
    },
    onRemove: (file: any) => {
      const newList = uploadFileList.filter((f: any) => f.uid !== file.uid);
      setUploadFileList(newList);
      const urls = newList
        .filter((f: any) => f.status === 'done')
        .map((f: any) => f.response?.url || f.url);
      formImageToVideo.setFieldsValue({
        image_url: urls[0] || '',
        media: urls.map((url: string) => ({ type: 'image', url })),
      });
    },
  };

  const i2vImageUrls = () => assetSource === 'library'
    ? selectedLibraryAssets.map((a: any) => getUrl(a.image_url))
    : uploadFileList.filter((f: any) => f.status === 'done').map((f: any) => f.response?.url || f.url);
  const i2vHasImages = () => assetSource === 'library'
    ? selectedLibraryAssets.length > 0
    : uploadFileList.some((f: any) => f.status === 'done');

  // ─── 图片生图片：独立来源/上传/选择逻辑（不复用上面 i2v 的共享状态）───────
  const i2iUploadProps = {
    name: 'file',
    multiple: true,
    maxCount: I2I_MAX_IMAGES,
    fileList: i2iUploadFileList,
    onPreview: (file: any) => openImagePreview(file.response?.url || file.url),
    onChange(info: any) {
      const list = info.fileList.slice(-I2I_MAX_IMAGES);
      setI2iUploadFileList(list);
      const urls = list.filter((f: any) => f.status === 'done').map((f: any) => f.response?.url || f.url);
      formImageToImage.setFieldsValue({ images: urls });
    },
    customRequest: async (options: any) => {
      const formData = new FormData();
      formData.append('file', options.file);
      try {
        const { data } = await api.post('/api/media/upload', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        options.onSuccess(data);
      } catch (err: any) {
        options.onError(err);
      }
    },
    onRemove: (file: any) => {
      const list = i2iUploadFileList.filter((f: any) => f.uid !== file.uid);
      setI2iUploadFileList(list);
      const urls = list.filter((f: any) => f.status === 'done').map((f: any) => f.response?.url || f.url);
      formImageToImage.setFieldsValue({ images: urls });
    },
  };

  const i2iImageUrls = () => i2iAssetSource === 'library'
    ? i2iSelectedAssets.map((a: any) => a.image_url)
    : i2iUploadFileList.filter((f: any) => f.status === 'done').map((f: any) => f.response?.url || f.url);
  const i2iHasImages = () => i2iAssetSource === 'library'
    ? i2iSelectedAssets.length > 0
    : i2iUploadFileList.some((f: any) => f.status === 'done');
  const i2iToggleAsset = (asset: any) => {
    const exists = i2iSelectedAssets.find((a: any) => a.id === asset.id);
    if (exists) {
      setI2iSelectedAssets(i2iSelectedAssets.filter((a: any) => a.id !== asset.id));
    } else {
      if (i2iSelectedAssets.length >= I2I_MAX_IMAGES) {
        message.warning(`最多只能选择${I2I_MAX_IMAGES}张图片`);
        return;
      }
      setI2iSelectedAssets([...i2iSelectedAssets, asset]);
    }
  };
  const i2iRemoveAsset = (id: number) => setI2iSelectedAssets(i2iSelectedAssets.filter((a: any) => a.id !== id));
  const i2iClearAssets = () => setI2iSelectedAssets([]);

  // ─── 参考图一致性：独立上传/选择逻辑（复用 i2i 后端接口）───────
  const refUploadProps = {
    name: 'file',
    multiple: true,
    maxCount: I2I_MAX_IMAGES,
    fileList: refUploadFileList,
    onPreview: (file: any) => openImagePreview(file.response?.url || file.url),
    onChange(info: any) {
      const list = info.fileList.slice(-I2I_MAX_IMAGES);
      setRefUploadFileList(list);
      const urls = list.filter((f: any) => f.status === 'done').map((f: any) => f.response?.url || f.url);
      formRefConsistency.setFieldsValue({ images: urls });
    },
    customRequest: async (options: any) => {
      const formData = new FormData();
      formData.append('file', options.file);
      try {
        const hash = await sha256File(options.file?.originFileObj || options.file);
        const { data } = await api.post('/api/media/upload', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        options.onSuccess({ ...data, hash });
      } catch (err: any) {
        options.onError(err);
      }
    },
    onRemove: (file: any) => {
      const list = refUploadFileList.filter((f: any) => f.uid !== file.uid);
      setRefUploadFileList(list);
      const urls = list.filter((f: any) => f.status === 'done').map((f: any) => f.response?.url || f.url);
      formRefConsistency.setFieldsValue({ images: urls });
    },
  };
  const refImageUrls = () => refAssetSource === 'library'
    ? refSelectedAssets.map((a: any) => a.image_url)
    : refUploadFileList.filter((f: any) => f.status === 'done').map((f: any) => f.response?.url || f.url);
  const refHasImages = () => refAssetSource === 'library'
    ? refSelectedAssets.length > 0
    : refUploadFileList.some((f: any) => f.status === 'done');
  const refToggleAsset = (asset: any) => {
    const exists = refSelectedAssets.find((a: any) => a.id === asset.id);
    if (exists) {
      setRefSelectedAssets(refSelectedAssets.filter((a: any) => a.id !== asset.id));
    } else {
      if (refSelectedAssets.length >= I2I_MAX_IMAGES) {
        message.warning(`最多只能选择${I2I_MAX_IMAGES}张图片`);
        return;
      }
      setRefSelectedAssets([...refSelectedAssets, asset]);
    }
  };
  const refRemoveAsset = (id: number) => setRefSelectedAssets(refSelectedAssets.filter((a: any) => a.id !== id));
  const refClearAssets = () => setRefSelectedAssets([]);

  const renderForm = (mode: string) => {
    switch (mode) {
      case 'text-to-image':
        return (
          <Form form={formTextToImage} layout="vertical" onFinish={(v) => doGenerate('/api/generate/text-to-image', v, formTextToImage)}>
            <Form.Item name="prompt" label="描述" rules={[{ required: true, message: '请输入图片描述' }]}>
              <TextArea rows={3} placeholder="描述你想要生成的图片内容..." />
            </Form.Item>
            <PromptPresets
              presets={IMAGE_PRESETS}
              onSelect={(v) => formTextToImage.setFieldsValue({ prompt: v })}
              smartPlan={() => generateSmartPlan(formTextToImage, [], 't2i')}
              prompt={promptTextToImage}
              smartPlanLoading={planLoading}
            />
            <div className="gen-params">
              <Form.Item name="model" label="生图模型" initialValue="agnes-image-2.5-flash" className="gen-field gen-field--model">
                <Select options={[
                  { label: 'Agnes Image 2.5 Flash（推荐）', value: 'agnes-image-2.5-flash' },
                  { label: 'Agnes Image 2.1 Flash', value: 'agnes-image-2.1-flash' },
                ]} />
              </Form.Item>
              <Form.Item name="style" label="风格" initialValue="realistic" className="gen-field">
                <Segmented options={[{ label: '🎨 动漫', value: 'anime' }, { label: '📷 写实', value: 'realistic' }]} />
              </Form.Item>
              <Form.Item name="num_images" label={<span className="gen-field__label">数量 <Tooltip title="1 张＝单图 / 2 张＝正面+背面 / 4 张＝正面+背面+左侧+右侧"><InfoCircleOutlined className="gen-field__info" /></Tooltip></span>} initialValue={1} className="gen-field">
                <Segmented options={[1, 2, 4].map(n => ({ label: `${n} 张`, value: n }))} />
              </Form.Item>
              <Form.Item name="image_size" label="强度" initialValue="1K" className="gen-field">
                <Segmented options={[1, 2, 3, 4].map(n => ({ label: `${n}K`, value: `${n}K` }))} />
              </Form.Item>
            </div>
            <Form.Item className="gen-actions">
              <Button type="primary" htmlType="submit" icon={<SendOutlined />} loading={loading} size="large">生成图片</Button>
              <div className="gen-actions__meta">
                <Tag color="blue" className="gen-actions__model">{modelTextToImage}</Tag>
                <a className="gen-actions__doc" href="https://www.agnes-ai.cn/zh-Hans/docs/agnes-image-25-flash" target="_blank" rel="noopener noreferrer">模型文档</a>
                {estimateCost('text-to-image') !== null && (
                  <Text className="gen-actions__cost">预计扣费 {estimateCost('text-to-image')} 积分</Text>
                )}
              </div>
            </Form.Item>
          </Form>
        );

      case 'text-to-video':
        return (
          <Form form={formTextToVideo} layout="vertical" onFinish={(v) => doGenerate('/api/generate/text-to-video', v, formTextToVideo)}>
            <Form.Item name="cover_prompt" hidden>
              <Input />
            </Form.Item>
            <Form.Item name="prompt" label="描述" rules={[{ required: true, message: '请输入视频描述' }]}>
              <TextArea rows={3} placeholder="描述视频画面内容、动作、风格..." />
            </Form.Item>
            <PromptPresets
              presets={VIDEO_PRESETS}
              onSelect={(v) => formTextToVideo.setFieldsValue({ prompt: v })}
              smartPlan={() => generateSmartPlan(formTextToVideo, [], 't2v')}
              prompt={promptTextToVideo}
              smartPlanLoading={planLoading}
            />
            <div className="gen-params">
              <Form.Item name="resolution" label="分辨率" initialValue="720p" className="gen-field">
                <Segmented options={videoResolutions.map((r: string) => ({ label: r, value: r }))} />
              </Form.Item>
              <Form.Item name="ratio" label="宽高比" initialValue="9:16" className="gen-field gen-field--ratio">
                <Select options={videoRatios.map((r: string) => ({ label: `${r} ${RATIO_LABELS[r] || ''}`, value: r }))} />
              </Form.Item>
              <Form.Item name="duration" label="时长" initialValue={5} className="gen-field gen-field--select">
                <Select options={videoDurations.map((d: number) => ({ label: `${d}秒`, value: d }))} />
              </Form.Item>
              <Form.Item name="style" label="风格" initialValue="realistic" className="gen-field">
                <Segmented options={[{ label: '🎨 动漫', value: 'anime' }, { label: '📷 写实', value: 'realistic' }]} />
              </Form.Item>
            </div>
            <div className="gen-voiceover">
              <div className="gen-voiceover__hd">
                <span className="gen-voiceover__ttl">配音</span>
                <Form.Item name="voiceover" valuePropName="checked" initialValue={true} noStyle>
                  <Switch checkedChildren="开" unCheckedChildren="关" />
                </Form.Item>
              </div>
              <Form.Item noStyle shouldUpdate={(prev, cur) => prev.voiceover !== cur.voiceover}>
                {({ getFieldValue }) => getFieldValue('voiceover') !== false && (
                  <div className="gen-voiceover__body">
                    <div className="gen-voiceover__row">
                      <Form.Item name="voiceover_type" label="配音类型" initialValue="character" className="gen-field">
                        <Segmented options={[{ label: '🎭 角色台词', value: 'character' }, { label: '📢 旁白解说', value: 'narration' }]} />
                      </Form.Item>
                      <Form.Item name="tts_voice" label="音色" initialValue="xingyu" className="gen-field gen-field--voice">
                        <Select options={voiceOptions} placeholder="选择音色" />
                      </Form.Item>
                    </div>
                    <Form.Item name="voiceover_text" label="配音内容（可留空）" className="gen-field gen-field--block">
                      <TextArea rows={2} placeholder="留空时：点击「AI 智能规划」自动生成所选类型的台词或旁白；不规划则朗读提示词" />
                    </Form.Item>
                  </div>
                )}
              </Form.Item>
            </div>
            <Form.Item className="gen-actions">
              <Button type="primary" htmlType="submit" icon={<SendOutlined />} loading={loading} size="large">生成视频</Button>
              <div className="gen-actions__meta">
                <Tag color="blue" className="gen-actions__model">agnes-video-2.5-flash</Tag>
                <a className="gen-actions__doc" href="https://www.agnes-ai.cn/zh-Hans/docs/agnes-video-25-flash" target="_blank" rel="noopener noreferrer">模型文档</a>
                {estimateCost('text-to-video') !== null && (
                  <Text className="gen-actions__cost">预计扣费 {estimateCost('text-to-video')} 积分</Text>
                )}
              </div>
            </Form.Item>
          </Form>
        );

      case 'image-to-video':
        return (
          <Form form={formImageToVideo} layout="vertical" onFinish={(v) => {
            const payload = { ...v };
            if (assetSource === 'library') {
              const media = selectedLibraryAssets.map((a: any) => ({ type: 'image', url: a.image_url }));
              payload.media = media;
              payload.image_url = media[0]?.url || '';
            }
            doGenerate('/api/generate/image-to-video', payload, formImageToVideo);
          }}>
            <Form.Item name="image_url" hidden>
              <Input />
            </Form.Item>
            <Form.Item name="cover_prompt" hidden>
              <Input />
            </Form.Item>

            <Form.Item label="图片来源" style={{ marginBottom: 8 }}>
              <Segmented value={assetSource} onChange={(v) => {
                setAssetSource(v as 'upload' | 'library');
                formImageToVideo.setFieldsValue({ image_url: '', media: [] });
                setUploadFileList([]);
                setSelectedLibraryAssets([]);
              }} options={[{ label: '📚 大资产库', value: 'library' }, { label: '📁 本地上传', value: 'upload' }]} />
            </Form.Item>

            {assetSource === 'library' ? (
              <Form.Item style={{ marginBottom: 16 }}>
                <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Space>
                    <Tag color="blue">{selectedLibraryAssets.length}/{MAX_LIBRARY_ASSETS}张图片</Tag>
                    {selectedLibraryAssets.length > 0 && (
                      <Button type="link" size="small" onClick={clearLibraryAssets}>
                        <DeleteOutlined /> 清空
                      </Button>
                    )}
                  </Space>
                </div>

                {selectedLibraryAssets.length > 0 && (
                  <div className="gen-sel">
                    <span className="gen-sel__label">已选择的资产：</span>
                    <div className="gen-sel__row">
                      {selectedLibraryAssets.map((asset: any) => (
                        <div key={asset.id} className="gen-sel__item">
                          <Image src={getUrl(asset.image_url)} width={56} height={56} className="gen-thumb" style={{ objectFit: 'cover', borderRadius: 6 }} preview={false} onClick={() => openImagePreview(asset.image_url)} />
                          <Tooltip title="取消选择">
                            <CloseCircleOutlined className="gen-sel__x" onClick={() => removeLibraryAsset(asset.id)} />
                          </Tooltip>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="gen-asset">
                  <Segmented
                    className="gen-asset__tabs"
                    value={assetTab}
                    onChange={(v) => setAssetTab(v as 'character' | 'scene' | 'prop')}
                    options={[{ label: '👤 人物', value: 'character' }, { label: '🌄 场景', value: 'scene' }, { label: '📦 道具', value: 'prop' }]}
                  />
                  {assetsLoading ? (
                    <div className="gen-asset__hint">加载中...</div>
                  ) : globalAssets.length === 0 ? (
                    <Empty description={`暂无${assetTab === 'character' ? '人物' : assetTab === 'scene' ? '场景' : '道具'}资产`} style={{ padding: 20 }} />
                  ) : (
                    <div className="gen-asset__grid">
                      {globalAssets.map((asset) => {
                        const imgUrl = getUrl(asset.image_url);
                        const isSelected = selectedLibraryAssets.some((a: any) => a.id === asset.id);
                        return (
                          <div
                            key={asset.id}
                            className="gen-asset__cell"
                            data-on={isSelected ? '1' : '0'}
                            data-dim={!isSelected && selectedLibraryAssets.length >= MAX_LIBRARY_ASSETS ? '1' : '0'}
                            onClick={() => toggleLibraryAsset(asset)}
                          >
                            <Image src={imgUrl} alt={asset.name} width={112} height={112} style={{ objectFit: 'cover', borderRadius: 6 }} preview={false} />
                            <Tooltip title="点击放大查看">
                              <ZoomInOutlined className="gen-asset__zoom" onClick={(e) => { e.stopPropagation(); openImagePreview(asset.image_url); }} />
                            </Tooltip>
                            <div className="gen-asset__name">{asset.name}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </Form.Item>
            ) : (
              <Form.Item style={{ marginBottom: 16 }}>
                <div style={{ marginBottom: 8 }}>
                  <Tag color="blue">{uploadFileList.length}/{MAX_LIBRARY_ASSETS}张图片</Tag>
                </div>
                <Dragger {...uploadProps} listType="picture">
                  <p className="ant-upload-drag-icon"><InboxOutlined /></p>
                  <p className="ant-upload-text">点击或拖拽上传参考图片（最多{MAX_LIBRARY_ASSETS}张）</p>
                  <p className="ant-upload-hint">支持 JPG / PNG，建议使用角色图或场景图</p>
                </Dragger>
              </Form.Item>
            )}

            <Form.Item name="prompt" label="描述" rules={[{ required: true, message: '请输入描述' }]}>
              <TextArea rows={2} placeholder="描述角色的动作或镜头运动..." />
            </Form.Item>
            <div style={{ marginBottom: 8 }}>
              <PromptPresets
                presets={VIDEO_PRESETS}
                onSelect={(v) => formImageToVideo.setFieldsValue({ prompt: v })}
                smartGenerate={() => generateSmartDescription(formImageToVideo, i2vImageUrls())}
                hasImages={i2vHasImages()}
                smartPlan={() => generateSmartPlan(formImageToVideo, i2vImageUrls(), 'i2v')}
                prompt={promptImageToVideo}
                smartPlanLoading={planLoading}
              />
            </div>
            <div className="gen-params">
              <Form.Item name="resolution" label="分辨率" initialValue="720p" className="gen-field">
                <Segmented options={videoResolutions.map((r: string) => ({ label: r, value: r }))} />
              </Form.Item>
              <Form.Item name="ratio" label="宽高比" initialValue="9:16" className="gen-field gen-field--ratio">
                <Select options={videoRatios.map((r: string) => ({ label: `${r} ${RATIO_LABELS[r] || ''}`, value: r }))} />
              </Form.Item>
              <Form.Item name="duration" label="时长" initialValue={5} className="gen-field gen-field--select">
                <Select options={videoDurations.map((d: number) => ({ label: `${d}秒`, value: d }))} />
              </Form.Item>
              <Form.Item name="style" label="风格" initialValue="realistic" className="gen-field">
                <Segmented options={[{ label: '🎨 动漫', value: 'anime' }, { label: '📷 写实', value: 'realistic' }]} />
              </Form.Item>
            </div>
            <div className="gen-voiceover">
              <div className="gen-voiceover__hd">
                <span className="gen-voiceover__ttl">配音</span>
                <Form.Item name="voiceover" valuePropName="checked" initialValue={true} noStyle>
                  <Switch checkedChildren="开" unCheckedChildren="关" />
                </Form.Item>
              </div>
              <Form.Item noStyle shouldUpdate={(prev, cur) => prev.voiceover !== cur.voiceover}>
                {({ getFieldValue }) => getFieldValue('voiceover') !== false && (
                  <div className="gen-voiceover__body">
                    <div className="gen-voiceover__row">
                      <Form.Item name="voiceover_type" label="配音类型" initialValue="character" className="gen-field">
                        <Segmented options={[{ label: '🎭 角色台词', value: 'character' }, { label: '📢 旁白解说', value: 'narration' }]} />
                      </Form.Item>
                      <Form.Item name="tts_voice" label="音色" initialValue="xingyu" className="gen-field gen-field--voice">
                        <Select options={voiceOptions} placeholder="选择音色" />
                      </Form.Item>
                    </div>
                    <Form.Item name="voiceover_text" label="配音内容（可留空）" className="gen-field gen-field--block">
                      <TextArea rows={2} placeholder="留空时：点击「AI 智能规划」自动生成所选类型的台词或旁白；不规划则朗读提示词" />
                    </Form.Item>
                  </div>
                )}
              </Form.Item>
            </div>
            <Form.Item className="gen-actions">
              <Button type="primary" htmlType="submit" icon={<SendOutlined />} loading={loading} size="large">生成视频</Button>
              <div className="gen-actions__meta">
                <Tag color="blue" className="gen-actions__model">agnes-video-2.5-flash</Tag>
                <a className="gen-actions__doc" href="https://www.agnes-ai.cn/zh-Hans/docs/agnes-video-25-flash" target="_blank" rel="noopener noreferrer">模型文档</a>
              </div>
            </Form.Item>
          </Form>
        );

      case 'image-to-image':
        return (
          <Form form={formImageToImage} layout="vertical" onFinish={(v) => {
            const images = i2iImageUrls();
            if (!images.length) { message.warning('请先选择或上传至少一张参考图片'); return; }
            doGenerate('/api/generate/image-to-image', { ...v, images }, formImageToImage);
          }}>
            <Form.Item label="参考图来源" style={{ marginBottom: 8 }}>
              <Segmented value={i2iAssetSource} onChange={(v) => {
                setI2iAssetSource(v as 'upload' | 'library');
                setI2iUploadFileList([]);
                setI2iSelectedAssets([]);
                formImageToImage.setFieldsValue({ images: [] });
              }} options={[{ label: '📚 大资产库', value: 'library' }, { label: '📁 本地上传', value: 'upload' }]} />
            </Form.Item>

            {i2iAssetSource === 'library' ? (
              <Form.Item style={{ marginBottom: 16 }}>
                <Space wrap style={{ marginBottom: 8 }}>
                  <Tag color="blue">{i2iSelectedAssets.length}/{I2I_MAX_IMAGES} 张参考图</Tag>
                  {i2iSelectedAssets.length > 0 && (
                    <Button type="link" size="small" onClick={i2iClearAssets}><DeleteOutlined /> 清空</Button>
                  )}
                  <Text type="secondary" style={{ fontSize: 12 }}>建议 1–3 张；最多 {I2I_MAX_IMAGES} 张，参考图不额外计费</Text>
                </Space>
                {i2iSelectedAssets.length > 0 && (
                  <div className="gen-sel">
                    <span className="gen-sel__label">已选参考图（顺序即第 1/2/… 张）：</span>
                    <div className="gen-sel__row">
                      {i2iSelectedAssets.map((asset: any, idx: number) => (
                        <div key={asset.id} className="gen-sel__item">
                          <Image src={getUrl(asset.image_url)} width={56} height={56} className="gen-thumb" style={{ objectFit: 'cover', borderRadius: 6 }} preview={false} onClick={() => openImagePreview(asset.image_url)} />
                          <span className="gen-sel__order">{idx + 1}</span>
                          <Tooltip title="取消选择">
                            <CloseCircleOutlined className="gen-sel__x" onClick={() => i2iRemoveAsset(asset.id)} />
                          </Tooltip>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div className="gen-asset">
                  <Segmented
                    className="gen-asset__tabs"
                    value={assetTab}
                    onChange={(v) => setAssetTab(v as 'character' | 'scene' | 'prop')}
                    options={[{ label: '👤 人物', value: 'character' }, { label: '🌄 场景', value: 'scene' }, { label: '📦 道具', value: 'prop' }]}
                  />
                  {assetsLoading ? (
                    <div className="gen-asset__hint">加载中...</div>
                  ) : globalAssets.length === 0 ? (
                    <Empty description="暂无可用资产" style={{ padding: 20 }} />
                  ) : (
                    <div className="gen-asset__grid">
                      {globalAssets.map((asset) => {
                        const isSelected = i2iSelectedAssets.some((a: any) => a.id === asset.id);
                        return (
                          <div key={asset.id} className="gen-asset__cell" data-on={isSelected ? '1' : '0'} data-dim={!isSelected && i2iSelectedAssets.length >= I2I_MAX_IMAGES ? '1' : '0'} onClick={() => i2iToggleAsset(asset)}>
                            <Image src={getUrl(asset.image_url)} alt={asset.name} width={112} height={112} style={{ objectFit: 'cover', borderRadius: 6 }} preview={false} />
                            <Tooltip title="点击放大查看">
                              <ZoomInOutlined className="gen-asset__zoom" onClick={(e) => { e.stopPropagation(); openImagePreview(asset.image_url); }} />
                            </Tooltip>
                            <div className="gen-asset__name">{asset.name}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </Form.Item>
            ) : (
              <Form.Item style={{ marginBottom: 16 }}>
                <div style={{ marginBottom: 8 }}>
                  <Tag color="blue">{i2iUploadFileList.length}/{I2I_MAX_IMAGES} 张参考图</Tag>
                  <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>建议 1–3 张；图片由后端压缩后送入模型</Text>
                </div>
                <Dragger {...i2iUploadProps} listType="picture">
                  <p className="ant-upload-drag-icon"><InboxOutlined /></p>
                  <p className="ant-upload-text">点击或拖拽上传参考图片（最多 {I2I_MAX_IMAGES} 张）</p>
                  <p className="ant-upload-hint">支持 JPG / PNG，顺序即第 1/2/… 张</p>
                </Dragger>
              </Form.Item>
            )}

            <Form.Item name="prompt" label="描述" rules={[{ required: true, message: '请输入图片描述' }]}>
              <TextArea rows={3} placeholder="描述想要的变化，例如：把第1张的人物、第2张的姿势、第3张的服饰融合成一张真人写真…" />
            </Form.Item>
            <Button block icon={<BulbOutlined />} style={{ marginBottom: 16 }}
              disabled={!i2iHasImages()}
              onClick={() => generateSmartDescription(formImageToImage, i2iImageUrls(), 'i2i')}>
              AI 反推描述（图生图专用：三图分工 + 逐件服装，不出分镜）
            </Button>

            <div className="gen-params">
              <Form.Item name="model" label="生图模型" initialValue="agnes-image-2.5-flash" className="gen-field gen-field--model">
                <Select options={[
                  { label: 'Agnes Image 2.5 Flash（推荐）', value: 'agnes-image-2.5-flash' },
                  { label: 'Agnes Image 2.1 Flash', value: 'agnes-image-2.1-flash' },
                ]} />
              </Form.Item>
              <Form.Item name="image_size" label="强度" initialValue="1K" className="gen-field">
                <Segmented options={[1, 2, 3, 4].map(n => ({ label: `${n}K`, value: `${n}K` }))} />
              </Form.Item>
              <Form.Item name="ratio" label="比例" initialValue="3:4" className="gen-field gen-field--ratio">
                <Select options={I2I_RATIOS.map(r => ({ label: `${r} ${RATIO_LABELS[r] || ''}`.trim(), value: r }))} />
              </Form.Item>
            </div>
            <Form.Item className="gen-actions">
              <Button type="primary" htmlType="submit" icon={<SendOutlined />} loading={loading} size="large">生成图片</Button>
              <div className="gen-actions__meta">
                <Tag color="blue" className="gen-actions__model">{modelImageToImage}</Tag>
                {creditRules && (
                  <Text className="gen-actions__cost">预计扣费 {creditRules.image_per_image * (creditRules.image_size_multipliers?.[i2iImageSizeWatch] ?? 1)} 积分（参考图不额外计费）</Text>
                )}
              </div>
            </Form.Item>
          </Form>
        );

      case 'reference-consistency':
        return (
          <Form form={formRefConsistency} layout="vertical" onFinish={(v) => {
            const images = refImageUrls();
            if (!images.length) { message.warning('请先选择或上传至少一张角色参考图'); return; }
            // P0：同一张图同时承担两种用途（尤其服装+姿势）时，模型只能整图搬运，提示词救不回来。
            // 只警告无效——生产 task60 实测新提示词出图与原结果几乎一样，必须阻止提交并让用户拆图。
            const conflicts = refRoleWarnings();
            if (conflicts.length) {
              message.warning(`参考图用途冲突：${conflicts[0]}可改为不同图片，或把其中一张设为「不指定」并把动作写进描述。`);
              return;
            }
            // 复用图生图接口：多张参考图 + 一致性提示词走 Agnes extra_body.image。
            // 参考图用途前缀放在提示词最前，明确告诉模型第 N 张图负责什么，避免多图特征串味。
            // 传 source 标记便于历史/后端识别这是一致性模式（后端 whitelist 会忽略未知字段，不影响）。
            const prefix = buildRefRolePrefix();
            const roles = refRolesInOrder();
            // 锁定背景时剔除提示词里"虚化/纯色背景"等冲突指令，避免模型优先虚化导致图N背景不生效
            // P0：只对用户输入做冲突清洗，英文用途前缀保持原样（此前整串切分会把英文逗号改成中文逗号）。
            const finalPrompt = `${prefix}${sanitizePromptForSceneLock(String(v.prompt || ''), roles, String(v.scene_description || ''))}`;
            doGenerate('/api/generate/image-to-image', {
              ...v,
              prompt: finalPrompt,
              images,
              source: 'ref-consistency',
            }, formRefConsistency);
          }}>
            <Alert
              type="info" showIcon style={{ marginBottom: 16 }}
              message="参考图一致性"
              description="上传参考图（最多 6 张），为每张图指定用途，模型会保持角色身份，只换场景、动作与光线。可用结构化构造器设定景别、场景、光线、质感与背景，AI 反推会把这些目标一起写进提示词。"
            />
            <Form.Item label="角色参考图来源" style={{ marginBottom: 8 }}>
              <Segmented value={refAssetSource} onChange={(v) => {
                setRefAssetSource(v as 'upload' | 'library');
                setRefUploadFileList([]);
                setRefSelectedAssets([]);
                formRefConsistency.setFieldsValue({ images: [] });
              }} options={[{ label: '📚 大资产库', value: 'library' }, { label: '📁 本地上传', value: 'upload' }]} />
            </Form.Item>

            {refAssetSource === 'library' ? (
              <Form.Item style={{ marginBottom: 16 }}>
                <Space wrap style={{ marginBottom: 8 }}>
                  <Tag color="purple">{refSelectedAssets.length}/{I2I_MAX_IMAGES} 张参考图</Tag>
                  {refSelectedAssets.length > 0 && (
                    <Button type="link" size="small" onClick={refClearAssets}><DeleteOutlined /> 清空</Button>
                  )}
                  <Text type="secondary" style={{ fontSize: 12 }}>建议同一角色的 1–3 张图；顺序即 &lt;Picture N&gt;，可为每张图指定用途</Text>
                </Space>
                {refSelectedAssets.length > 0 && (
                  <div className="gen-sel">
                    <span className="gen-sel__label">已选参考图（顺序即 &lt;Picture N&gt;，用途可单独指定）：</span>
                    <div className="gen-sel__row">
                      {refSelectedAssets.map((asset: any, idx: number) => (
                        <div key={asset.id} className="gen-sel__item" data-ref-role-item={idx + 1}>
                          <Image src={getUrl(asset.image_url)} width={56} height={56} className="gen-thumb" style={{ objectFit: 'cover', borderRadius: 6 }} preview={false} onClick={() => openImagePreview(asset.image_url)} />
                          <span className="gen-sel__order">{idx + 1}</span>
                          <Tooltip title="取消选择">
                            <CloseCircleOutlined className="gen-sel__x" onClick={() => refRemoveAsset(asset.id)} />
                          </Tooltip>
                          <Select
                            size="small" className="gen-sel__role" data-ref-role={idx + 1}
                            value={refRoleOf('library', asset, idx)}
                            onChange={(role) => setRefRole('library', asset, role)}
                            options={refRoleOptions}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div className="gen-asset">
                  <Segmented
                    className="gen-asset__tabs"
                    value={assetTab}
                    onChange={(v) => setAssetTab(v as 'character' | 'scene' | 'prop')}
                    options={[{ label: '👤 人物', value: 'character' }, { label: '🌄 场景', value: 'scene' }, { label: '📦 道具', value: 'prop' }]}
                  />
                  {assetsLoading ? (
                    <div className="gen-asset__hint">加载中...</div>
                  ) : globalAssets.length === 0 ? (
                    <Empty description="暂无可用资产" style={{ padding: 20 }} />
                  ) : (
                    <div className="gen-asset__grid">
                      {globalAssets.map((asset) => {
                        const isSelected = refSelectedAssets.some((a: any) => a.id === asset.id);
                        return (
                          <div key={asset.id} className="gen-asset__cell" data-on={isSelected ? '1' : '0'} data-dim={!isSelected && refSelectedAssets.length >= I2I_MAX_IMAGES ? '1' : '0'} onClick={() => refToggleAsset(asset)}>
                            <Image src={getUrl(asset.image_url)} alt={asset.name} width={112} height={112} style={{ objectFit: 'cover', borderRadius: 6 }} preview={false} />
                            <Tooltip title="点击放大查看">
                              <ZoomInOutlined className="gen-asset__zoom" onClick={(e) => { e.stopPropagation(); openImagePreview(asset.image_url); }} />
                            </Tooltip>
                            <div className="gen-asset__name">{asset.name}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </Form.Item>
            ) : (
              <Form.Item style={{ marginBottom: 16 }}>
                <div style={{ marginBottom: 8 }}>
                  <Tag color="purple">{refUploadFileList.length}/{I2I_MAX_IMAGES} 张参考图</Tag>
                  <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>建议同一角色的 1–3 张图；顺序即 &lt;Picture N&gt;</Text>
                </div>
                <Dragger {...refUploadProps} listType="picture">
                  <p className="ant-upload-drag-icon"><InboxOutlined /></p>
                  <p className="ant-upload-text">点击或拖拽上传同一角色的参考图片（最多 {I2I_MAX_IMAGES} 张）</p>
                  <p className="ant-upload-hint">支持 JPG / PNG，第 1 张默认锁五官身份，可在下方单独改用途</p>
                </Dragger>
                {refUploadFileList.filter((f: any) => f.status === 'done').length > 0 && (
                  <div className="gen-sel gen-sel--upload">
                    <span className="gen-sel__label">已上传参考图（顺序即 &lt;Picture N&gt;，用途可单独指定）：</span>
                    <div className="gen-sel__row">
                      {refUploadFileList.filter((f: any) => f.status === 'done').map((f: any, idx: number) => (
                        <div key={f.uid} className="gen-sel__item" data-ref-role-item={idx + 1}>
                          <Image src={getUrl(f.response?.url || f.url)} width={56} height={56} className="gen-thumb" style={{ objectFit: 'cover', borderRadius: 6 }} preview={false} onClick={() => openImagePreview(f.response?.url || f.url)} />
                          <span className="gen-sel__order">{idx + 1}</span>
                          <Select
                            size="small" className="gen-sel__role" data-ref-role={idx + 1}
                            value={refRoleOf('upload', f, idx)}
                            onChange={(role) => setRefRole('upload', f, role)}
                            options={refRoleOptions}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </Form.Item>
            )}

            {refRoleWarnings().length > 0 && (
              <Alert
                type="warning" showIcon style={{ marginBottom: 16 }}
                message="参考图用途冲突"
                description={
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {refRoleWarnings().map((w, i) => <li key={i}>{w}</li>)}
                  </ul>
                }
              />
            )}

            {refRolesInOrder().includes('scene') && (
              <Form.Item
                name="scene_description"
                label="背景描述（选填，强烈建议填写）"
                extra="用 5–10 个具体词描述你选为背景的那张图，例如：雪夜电车街道，蓝绿色电车，湿漉漉的轨道，飘雪，橙青灯光。不填时模型可能误用其它参考图的背景。"
              >
                <Input placeholder="例如：雪夜电车街道，蓝绿色电车，湿漉漉的轨道，飘雪，橙青灯光" />
              </Form.Item>
            )}

            <Form.Item name="prompt" label="一致性描述" rules={[{ required: true, message: '请输入要改变的内容' }]}>
              <TextArea rows={3} placeholder="描述要改变的场景 / 动作 / 光线，例如：保持人物身份不变，站在雨夜霓虹街道里回眸" />
            </Form.Item>

            {/* 结构化提示词构造器：把提示词拆成 6 维度，拼成模型易读的完整描述 */}
            <div className="gen-struct">
              <Button type="text" size="small" block data-struct-toggle={structOpen ? '1' : '0'}
                icon={<BulbOutlined />} onClick={() => setStructOpen((v) => !v)}>
                {structOpen ? '收起' : '展开'}结构化提示词构造器（身份 / 景别 / 场景 / 光线 / 质感 / 背景）
              </Button>
              {structOpen && (
                <div className="gen-struct__body">
                  {STRUCT_FIELDS.map((f) => (
                    <div key={f.key} className="gen-struct__field" data-struct-field={f.key}>
                      <span className="gen-struct__label">{f.label}</span>
                      <Select
                        size="small" allowClear style={{ flex: 1 }} placeholder={f.placeholder}
                        value={structValues[f.key] || undefined}
                        onChange={(v) => setStructValues((prev) => ({ ...prev, [f.key]: v || '' }))}
                        options={f.options.map((o) => ({ label: o.label, value: o.value }))}
                      />
                    </div>
                  ))}
                  <Button type="primary" size="small" block data-struct-build="1" onClick={buildStructuredPrompt}>
                    生成结构化提示词
                  </Button>
                </div>
              )}
            </div>

            <Button block icon={<BulbOutlined />} style={{ marginBottom: 16 }}
              disabled={!refHasImages()}
              title="会同时带上上方构造器中已选的维度作为生成目标"
              onClick={() => generateSmartDescription(
                formRefConsistency, refImageUrls(), 'i2i', refRolesInOrder(), refStructHints(),
              )}>
              AI 反推参考图描述（基于参考图生成一致性提示词）
            </Button>

            <div className="gen-params">
              <Form.Item name="model" label="生图模型" initialValue="agnes-image-2.5-flash" className="gen-field gen-field--model">
                <Select options={[
                  { label: 'Agnes Image 2.5 Flash（推荐）', value: 'agnes-image-2.5-flash' },
                  { label: 'Agnes Image 2.1 Flash', value: 'agnes-image-2.1-flash' },
                ]} />
              </Form.Item>
              <Form.Item name="image_size" label="强度" initialValue="1K" className="gen-field">
                <Segmented options={[1, 2, 3, 4].map(n => ({ label: `${n}K`, value: `${n}K` }))} />
              </Form.Item>
              <Form.Item name="ratio" label="比例" initialValue="3:4" className="gen-field gen-field--ratio">
                <Select options={I2I_RATIOS.map(r => ({ label: `${r} ${RATIO_LABELS[r] || ''}`.trim(), value: r }))} />
              </Form.Item>
            </div>
            <Form.Item className="gen-actions">
              <Button type="primary" htmlType="submit" icon={<SendOutlined />} loading={loading} size="large">生成一致性图片</Button>
              <div className="gen-actions__meta">
                <Tag color="purple" className="gen-actions__model">{modelRefConsistency}</Tag>
                {creditRules && (
                  <Text className="gen-actions__cost">预计扣费 {creditRules.image_per_image * (creditRules.image_size_multipliers?.[refImageSizeWatch] ?? 1)} 积分（参考图不额外计费）</Text>
                )}
              </div>
            </Form.Item>
          </Form>
        );
      default:
        return null;
    }
  };

  const statusText: Record<string, string> = {
    pending: '排队中', processing: '生成中', completed: '已完成', failed: '失败',
  };
  const statusColor: Record<string, string> = {
    pending: 'default', processing: 'processing', completed: 'success', failed: 'error',
  };

  const resultRecords = resultIds
    .map(id => history.find(h => h.id === id))
    .filter(Boolean) as any[];

  // 轮播页：completed 图片任务按张数逐张展开，其余任务一任务一页
  const resultPages: any[] = resultRecords.flatMap((task: any) => {
    if (task.status === 'completed' && task.type === 'image') {
      try {
        const d = JSON.parse(task.output_data || 'null');
        const items = Array.isArray(d) ? d : [];
        if (items.length > 0) {
          return items.map((item: any, i: number) => ({ task, item, key: `p-${task.id}-${i}` }));
        }
      } catch { /* fallthrough */ }
    }
    return [{ task, item: null, key: `p-${task.id}` }];
  });

  useEffect(() => {
    if (resultPages.length === 0) {
      if (currentIdx !== 0) setCurrentIdx(0);
    } else if (currentIdx > resultPages.length - 1) {
      setCurrentIdx(resultPages.length - 1);
    }
  }, [resultPages.length, currentIdx]);

  const inputOf = (task: any) => {
    try { return JSON.parse(task.input_data || '{}'); } catch { return {}; }
  };
  // 参考图一致性复用图生图接口，DB 的 source 列恒为 image_to_image，
  // 真实模式只存在 input_data.source，历史标签不能一律写「文生图」。
  const modeLabelOf = (task: any, imageFallback = '文生图', videoFallback = '文生视频') => {
    if (inputOf(task)?.source === 'ref-consistency') return '参考图一致性';
    return task.type === 'image' ? imageFallback : videoFallback;
  };
  const promptOf = (task: any) => {
    const input = inputOf(task);
    return (input.prompt || '').trim().slice(0, 40) || modeLabelOf(task, '文生图', '视频生成');
  };
  const briefOf = (task: any) => {
    const input = inputOf(task);
    const styleText = input.style === 'anime' ? '动漫' : '写实';
    return task.type === 'image'
      ? `${styleText} · ${input.num_images || 1}张`
      : `${styleText} · ${input.resolution || '720p'} · ${input.ratio || '9:16'} · ${input.duration || 5}秒`;
  };
  const videoUrlOf = (task: any) => {
    try {
      const o = JSON.parse(task.output_data || 'null');
      return o?.url ? getUrl(o.url) : '';
    } catch { return ''; }
  };

  const closeCurrent = () => {
    const task = resultPages[currentIdx]?.task;
    if (!task) return;
    setResultIds(prev => prev.filter(x => x !== task.id));
    // 若移除的是最后一页，索引同步回退，避免重渲染越界
    setCurrentIdx(i => Math.min(i, resultPages.length - 2));
  };

  const renderResultPage = (page: any) => {
    const task = page.task;
    if (task.status === 'pending') {
      // 阶段3 3.2：用队列状态给出位次与预计时长，避免用户对着静态文案干等
      const ahead = queueStatus ? Math.max(0, queueStatus.pending - 1) : 0;
      const wait = queueStatus ? ahead * queueStatus.estimateMinutesPerTask : 0;
      const detail = queueStatus
        ? `当前 ${queueStatus.active}/${queueStatus.maxConcurrent} 个生成槽位占用，前面约 ${ahead} 个任务` +
          (wait > 0 ? `，预计 ${wait} 分钟左右` : '，即将开始')
        : '稍后自动开始生成…';
      return (
        <div style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text-muted)' }}>
          <LoadingOutlined style={{ fontSize: 22, marginRight: 8 }} />排队等待中，{detail}
        </div>
      );
    }
    if (task.status === 'processing') {
      return (
        <div style={{ padding: '20px 24px' }}>
          <Progress percent={task.progress || 5} status="active" />
          <Text style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
            {progressLabel(task.progress || 5, task.type)}
            {task.type === 'image' ? '（图片通常几十秒）' : '（视频通常需要 1~3 分钟）'}
          </Text>
        </div>
      );
    }
    if (task.status === 'failed') {
      // 阶段3 3.4：退款状态按真实字段判定，不再写死「积分已退还」（延迟计费/零成本任务不退款）
      const noCharge = !task.credit_cost || Number(task.credit_cost) === 0;
      const refundText = noCharge
        ? '本次未产生积分扣费'
        : task.credits_charged
          ? '已扣积分已退还，可以重新生成'
          : '积分退还处理中，若未到账请联系管理员';
      // 阶段3 3.3：错误码映射到建议操作
      const suggestions: Record<string, string> = {
        CONTENT_FILTER: '请调整提示词，去掉敏感描述后重试。',
        QUOTA_EXHAUSTED: '稍后再试，或换个模型。',
        MODEL_NOT_OPEN: '请换一个可用模型。',
        TIMEOUT: '网络较慢，请重试。',
        SERVICE_UNAVAILABLE: '服务恢复中，请稍后重试。',
        NETWORK_ERROR: '检查网络后重试。',
        PARSE_ERROR: '请简化提示词后重试。',
        ORPHAN: '服务中断，直接重试即可。',
      };
      const suggestion = suggestions[task.error_code] || '';
      return (
        <div style={{ maxWidth: 480, margin: '0 auto' }}>
          <Alert
            type="error"
            showIcon
            message="模型生成失败"
            description={
              <>
                <div>{refundText}</div>
                {task.error_msg && (
                  <div style={{ marginTop: 4, fontSize: 12, color: 'var(--text-secondary)', wordBreak: 'break-all' }}>{task.error_msg}</div>
                )}
                {suggestion && (
                  <div style={{ marginTop: 4, fontSize: 12, color: 'var(--text-secondary)' }}>建议：{suggestion}</div>
                )}
                {task.error_code && (
                  <div style={{ marginTop: 4, fontSize: 11, color: 'var(--text-muted)' }}>错误码：{task.error_code}</div>
                )}
              </>
            }
            style={{ marginBottom: 12 }}
          />
          <Space size={8}>
            <Button size="small" type="primary" icon={<ReloadOutlined />} onClick={() => handleRetry(task.id)}>重新生成</Button>
            <Button size="small" danger icon={<DeleteOutlined />} onClick={() => handleDelete(task.id)}>删除</Button>
          </Space>
        </div>
      );
    }
    if (page.item) {
      return (
        <Image
          src={getUrl(page.item.url)}
          style={{ maxHeight: 360, maxWidth: '100%', borderRadius: 8 }}
          preview={{ src: getUrl(page.item.url) }}
        />
      );
    }
    const videoUrl = videoUrlOf(task);
    return videoUrl ? (
      <video
        src={videoUrl}
        poster={task.cover_url ? getUrl(task.cover_url) : undefined}
        controls
        playsInline
        preload="metadata"
        style={{ maxHeight: 360, maxWidth: '100%', borderRadius: 8, background: '#000' }}
      />
    ) : (
      <Empty description="暂无结果文件" style={{ padding: 30 }} />
    );
  };

  // 点击右侧历史项：已完成的任务打开预览弹窗
  const openPreviewFromHistory = (task: any) => {
    if (task.status !== 'completed') return;
    let item: any = undefined;
    if (task.type === 'image') {
      try {
        const d = JSON.parse(task.output_data || '[]');
        const arr = Array.isArray(d) ? d : [];
        if (arr.length > 0) item = arr[0];
      } catch { /* ignore */ }
    }
    setPreviewIdx(0);
    setPreview({ task, item });
  };

  const MODE_META: Record<string, { title: string; hint: string }> = {
    'text-to-image': { title: '文字生图片', hint: '描述越具体（主体/光线/构图/风格），出图越稳' },
    'text-to-video': { title: '文字生视频', hint: '描述画面动作与运镜，时长按每 5 秒叠加计费' },
    'image-to-video': { title: '图片生视频', hint: '先选参考图，再补一句动作描述' },
    'image-to-image': { title: '图片生图片', hint: '支持多张参考图，可指定构图与服装' },
    'reference-consistency': { title: '参考图一致性', hint: '保持角色身份，只换场景动作 · 可为每张参考图指定用途' },
  };
  // 历史条真实缩略图：图片读 output_data 数组首项 url，视频优先用 cover_url 封面；
  // 兼容旧字段 results 与探针 mock。未完成任务返回空 → 回落类型图标。统一套 getUrl 兼容生产相对路径。
  const thumbOf = (task: any): string => {
    if (task.status !== 'completed') return '';
    if (task.type !== 'image' && task.cover_url) return getUrl(task.cover_url);
    try {
      const raw = task.output_data ?? task.results;
      const d = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const arr = Array.isArray(d) ? d : (d ? [d] : []);
      const hit = arr.find((x: any) => x && (x.url || x.image_url));
      const full = hit ? String(hit.url ?? hit.image_url) : '';
      // 列表缩略图优先用后端生成的 360px JPEG，避免为 48px 小图下载 2–4MB 原图。
      return full ? getUrl(String(hit.thumb_url || full)) : '';
    } catch { return ''; }
  };

  const tabItems = [
    { key: 'text-to-image', label: '📝 文字生图片' },
    { key: 'text-to-video', label: '🎬 文字生视频' },
    { key: 'image-to-video', label: '🖼 图片生视频' },
    { key: 'image-to-image', label: '🖼 图片生图片' },
    ...(REF_CONSISTENCY_ENABLED ? [{ key: 'reference-consistency', label: '🎯 参考图一致性' }] : []),
  ];
  const sidebarItems = history.slice(0, 3);

  return (
    <div className="gen-root">
      {/* 顶栏：页面标题 + 副标题（模式选择改为下方四张卡片） */}
      <div className="gen-topbar">
        <div className="gen-topbar__lead">
          <span className="gen-topbar__title">AI 生成工作台</span>
          <span className="gen-topbar__sub">文生图 · 文生视频 · 图生图 · 图生视频{REF_CONSISTENCY_ENABLED ? ' · 参考图一致性' : ''}，一站出片</span>
        </div>
      </div>

      {/* 模式选择：四张卡片（图标 + 名称 + 场景说明），选中高亮；点选只切换下方表单，Form/state/提交逻辑零改动 */}
      <div className="gen-modes" role="tablist" data-mobile={isMobile ? '1' : '0'}>
        {tabItems.map(t => {
          const meta = MODE_META[t.key] || {};
          const sp = t.label.indexOf(' ');
          const ico = sp > 0 ? t.label.slice(0, sp).trim() : '';
          const name = meta.title || (sp > 0 ? t.label.slice(sp + 1) : t.label);
          const on = tabKey === t.key;
          return (
            <button key={t.key} type="button" role="tab" aria-selected={on}
              className="gen-mode" data-on={on ? '1' : '0'} onClick={() => setTabKey(t.key)}>
              <span className="gen-mode__ico">{ico}</span>
              <span className="gen-mode__name">{name}</span>
              <span className="gen-mode__desc">{meta.hint || ''}</span>
            </button>
          );
        })}
      </div>

      <div className="gen-body">
        {/* 左：积分规则 + 表单 + 生成结果 */}
        <div className="gen-main">
          {creditRules && (
            <details className="gen-rules">
              <summary>💡 积分扣费规则与生成限制<span className="gen-rules__mark">›</span></summary>
              <div className="gen-rules__bd">
                  <Text style={{ color: 'var(--text-secondary)', fontSize: 12 }}>📝 文字生图片：{creditRules.image_per_image} 积分 / 张（1K 强度；2K=×2、3K=×4、4K=×8）</Text>
                  <Text style={{ color: 'var(--text-secondary)', fontSize: 12 }}>🎬 文字生视频 / 🖼 图片生视频：720P = {creditRules.video_720p_per_5s} 积分 / 每 {creditRules.video_unit_seconds} 秒（不足 {creditRules.video_unit_seconds} 秒按 {creditRules.video_unit_seconds} 秒计，时长按每 {creditRules.video_unit_seconds} 秒叠加）</Text>
                  <Text style={{ color: 'var(--text-secondary)', fontSize: 12 }}>🔄 生成失败自动全额退还积分；提交时预扣，成功后不再重复扣费</Text>
                  <div className="gen-rules__warn">
                    <Text style={{ color: 'var(--warning, #d48806)', fontSize: 12, fontWeight: 600 }}>⚠️ 生成限制说明</Text>
                    <ul style={{ margin: '4px 0 0 0', paddingLeft: 16, color: 'var(--text-secondary)', fontSize: 11, lineHeight: 1.8 }}>
                      <li><b>时长</b>：可选 4~12 秒任意整数（Agnes Video 2.5 Flash 官方支持范围），超出范围会被自动收敛</li>
                      <li><b>宽高比</b>：可选 9:16（竖屏）/ 16:9（横屏）等，由 Agnes Video 2.5 Flash 支持的比例范围内生成</li>
                      <li><b>免费额度</b>：当前图像/视频模型为限免，若遇队列拥堵或限流会自动重试或降级到备选模型</li>
                    </ul>
                  </div>
              </div>
            </details>
          )}

          {/* 表单卡（4 个 Tab 面板 display 切换；.gen-form 统一表单节奏与控件外观） */}
          <section className="gen-card">
            <div className="gen-card__hd">
              <span className="gen-card__ttl">{(MODE_META[tabKey] || {}).title || '生成参数'}</span>
              <span className="gen-card__hint">{(MODE_META[tabKey] || {}).hint || ''}</span>
            </div>
            <div className="gen-card__bd">
              <div className="gen-form" style={{ display: tabKey === 'text-to-image' ? 'block' : 'none' }}>{renderForm('text-to-image')}</div>
              <div className="gen-form" style={{ display: tabKey === 'text-to-video' ? 'block' : 'none' }}>{renderForm('text-to-video')}</div>
              <div className="gen-form" style={{ display: tabKey === 'image-to-video' ? 'block' : 'none' }}>{renderForm('image-to-video')}</div>
              <div className="gen-form" style={{ display: tabKey === 'image-to-image' ? 'block' : 'none' }}>{renderForm('image-to-image')}</div>
              {REF_CONSISTENCY_ENABLED && (
                <div className="gen-form" style={{ display: tabKey === 'reference-consistency' ? 'block' : 'none' }}>{renderForm('reference-consistency')}</div>
              )}
            </div>
          </section>

          {/* 生成结果 */}
           <section className={"gen-card gen-result" + (resultPages.length === 0 ? " gen-result--empty" : "")}>
            <div className="gen-card__hd">
              <span className="gen-card__ttl">生成结果</span>
              <span className="gen-card__slot">{resultPages.length > 0 ? `${currentIdx + 1} / ${resultPages.length}` : '实时进度与成品'}</span>
            </div>
            {resultPages.length === 0 ? (
              <div className="gen-stage gen-stage--empty">
                <div className="gen-empty">
                  <div className="gen-empty__ico"><InboxOutlined /></div>
                  <div className="gen-empty__ttl">还没有生成记录</div>
                  <div className="gen-empty__sub">填好描述后点「生成」，这里会实时显示进度、成品与扣费结果；历史任务可随时从右侧回看。</div>
                </div>
              </div>
            ) : (
              <div className="gen-result__body">
                <div className="gen-stage">
                  <button type="button" className="gen-stage__nav gen-stage__nav--l" disabled={currentIdx === 0}
                    onClick={() => setCurrentIdx(i => Math.max(0, i - 1))} aria-label="上一条"><LeftOutlined /></button>
                  <button type="button" className="gen-stage__nav gen-stage__nav--r" disabled={currentIdx >= resultPages.length - 1}
                    onClick={() => setCurrentIdx(i => Math.min(resultPages.length - 1, i + 1))} aria-label="下一条"><RightOutlined /></button>
                  <button type="button" className="gen-stage__close" onClick={closeCurrent} title="从结果区移除"><CloseOutlined /></button>
                  <div className="gen-stage__inner">
                    {resultPages[currentIdx] ? renderResultPage(resultPages[currentIdx]) : null}
                  </div>
                </div>
                {resultPages.length > 1 && (
                  <div className="gen-thumbs" role="listbox" aria-label="结果缩略图">
                    {resultPages.map((pg, i) => {
                      const src = pg.item?.url ? getUrl(pg.item.thumb_url || pg.item.url) : thumbOf(pg.task);
                      return (
                        <button key={pg.key} type="button" className="gen-thumb" role="option" aria-selected={i === currentIdx}
                          data-on={i === currentIdx ? '1' : '0'} onClick={() => setCurrentIdx(i)} title={promptOf(pg.task)}>
                          {src
                            ? <img src={src} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                            : <span className="gen-thumb__ph">{pg.task.type === 'image' ? '🎨' : '🎬'}</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
                {resultPages[currentIdx] && (() => {
                  const task = resultPages[currentIdx].task;
                  const item = resultPages[currentIdx].item;
                  const isImage = task.type === 'image';
                  return (
                    <div className="gen-meta">
                      <Tag icon={isImage ? <PictureOutlined /> : <VideoCameraOutlined />} style={{ margin: 0 }}>{modeLabelOf(task, '图片', '视频')}</Tag>
                      <Tag color={statusColor[task.status] || 'default'} style={{ margin: 0 }}>{statusText[task.status] || task.status}</Tag>
                      {item?.view && <Tag color="blue" style={{ margin: 0 }}>{item.view}</Tag>}
                      <Text className="gen-meta__prompt" title={promptOf(task)}>{promptOf(task)}</Text>
                      <Text className="gen-meta__brief">{briefOf(task)}</Text>
                      <Space size={4}>
                        {task.status === 'completed' && (
                          <Button size="small" icon={<SaveOutlined />} onClick={() => openSaveModal(task)}>保存</Button>
                        )}
                        {task.status === 'failed' && (
                          <Button size="small" icon={<ReloadOutlined />} onClick={() => handleRetry(task.id)}>重试</Button>
                        )}
                        <Button size="small" danger icon={<DeleteOutlined />} onClick={() => handleDelete(task.id)}>删除</Button>
                      </Space>
                    </div>
                  );
                })()}
              </div>
            )}
          </section>
        </div>

        {/* 右：生成历史侧栏 */}
        <aside className="gen-rail">
          <div className="gen-rail__hd">
            <span className="gen-rail__ttl">生成历史</span>
            <span className="gen-rail__count">共 {history.length} 条</span>
          </div>
          <div className="gen-rail__bd">
            {sidebarItems.length === 0 ? (
              <div className="gen-empty gen-empty--rail">
                <div className="gen-empty__ico"><InboxOutlined /></div>
                <div className="gen-empty__sub">还没有生成记录，去左侧开一张吧。</div>
              </div>
            ) : sidebarItems.map((task: any) => {
              const isImage = task.type === 'image';
              const title = (inputOf(task).prompt || '').trim().slice(0, 30) || modeLabelOf(task, '文生图', '视频生成');
              const dot = task.status === 'completed' ? 'done'
                : (task.status === 'processing' || task.status === 'pending') ? 'active'
                : task.status === 'failed' ? 'fail' : '';
              const inResults = resultIds.includes(task.id);
              const thumb = thumbOf(task);
              return (
                <div
                  key={task.id}
                  className="gen-hist"
                  data-on={inResults ? '1' : '0'}
                  onClick={() => openPreviewFromHistory(task)}
                >
                  <div className="gen-hist__thumb">
                    {isImage ? '🎨' : '🎬'}
                    {thumb ? <img src={thumb} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : null}
                  </div>
                  <div className="gen-hist__txt">
                    <div className="gen-hist__ttl">{title}</div>
                    <div className="gen-hist__sub">{modeLabelOf(task)} · {timeAgo(task.created_at)}</div>
                  </div>
                  {dot && (
                    <span
                      className="gen-hist__dot"
                      style={{
                        color: dot === 'done' ? '#22c55e' : dot === 'active' ? 'var(--primary)' : '#ef4444',
                        background: dot === 'done' ? '#22c55e' : dot === 'active' ? 'var(--primary)' : '#ef4444',
                        animation: dot === 'active' ? 'pulse 1.5s infinite' : undefined,
                      }}
                    />
                  )}
                </div>
              );
            })}
          </div>
          <div className="gen-rail__ft">
            <a onClick={() => navigate('/generate/history')} style={{ fontSize: 12, color: 'var(--primary)', cursor: 'pointer' }}>
              查看全部 →
            </a>
          </div>
        </aside>
      </div>

      <Modal title="保存到大资产库" open={saveModal.visible}
        onOk={handleSaveToGlobal} onCancel={() => setSaveModal({ visible: false, record: null, name: '', type: 'character', description: '', promptCn: '' })}
        okText="保存" cancelText="取消" width={520}>
        <Space orientation="vertical" style={{ width: '100%' }} size={12}>
          <div>
            <Text style={{ display: 'block', marginBottom: 4 }}>资产类型</Text>
            <Select value={saveModal.type} onChange={(v) => setSaveModal(prev => ({ ...prev, type: v }))}
              style={{ width: '100%' }} options={[
                { label: '🎭 人物', value: 'character' },
                { label: '📦 物品', value: 'prop' },
                { label: '🌄 场景', value: 'scene' },
                { label: '🎬 视频', value: 'video' },
              ]} />
          </div>
          <div>
            <Text style={{ display: 'block', marginBottom: 4 }}>资产名称</Text>
            <Input value={saveModal.name} onChange={(e) => setSaveModal(prev => ({ ...prev, name: e.target.value }))}
              placeholder="输入资产名称" />
          </div>
          <div>
            <Text style={{ display: 'block', marginBottom: 4 }}>描述（可选）</Text>
            <Input.TextArea rows={2} value={saveModal.description}
              onChange={(e) => setSaveModal(prev => ({ ...prev, description: e.target.value }))}
              placeholder="人物定位、场景作用或物品用途" />
          </div>
          <div>
            <Text style={{ display: 'block', marginBottom: 4 }}>中文提示词描述（可选）</Text>
            <Input.TextArea rows={3} value={saveModal.promptCn}
              onChange={(e) => setSaveModal(prev => ({ ...prev, promptCn: e.target.value }))}
              placeholder="用中文描述该资产的画面表现" />
          </div>
          {saveModal.record?._url && (
            <div>
              <Text style={{ display: 'block', marginBottom: 4 }}>预览</Text>
              {saveModal.record.type === 'image'
                ? <Image src={saveModal.record._url} style={{ maxWidth: 200, borderRadius: 4 }} />
                : <video src={saveModal.record._url} controls playsInline preload="metadata" style={{ maxWidth: 200, borderRadius: 4 }} />
              }
            </div>
          )}
        </Space>
      </Modal>

      {/* 预览弹窗（点击右侧历史打开） */}
      <Modal
        title={preview ? (preview.task.type === 'image' ? '图片预览' : '视频预览') : '预览'}
        open={!!preview}
        onCancel={() => setPreview(null)}
        footer={null}
        width={preview?.task.type === 'image' ? 640 : 720}
        centered
        destroyOnClose
      >
        {preview && (() => {
          const task = preview.task;
          const isImage = task.type === 'image';
          const input = inputOf(task);
          let outputs: any[] = [];
          if (isImage) {
            try {
              const d = JSON.parse(task.output_data || '[]');
              outputs = Array.isArray(d) ? d : [];
            } catch { /* ignore */ }
          }
          const cur = outputs[previewIdx] || outputs[0];
          const src = isImage ? (cur ? getUrl(cur.url) : '') : videoUrlOf(task);
          const count = outputs.length;
          return (
            <div className="gen-preview">
              {isImage ? (
                <div className="gen-preview__stage">
                  {count > 1 && (
                    <button
                      aria-label="上一张"
                      className="gen-preview__nav gen-preview__nav--l"
                      disabled={previewIdx <= 0}
                      onClick={() => setPreviewIdx(i => Math.max(0, i - 1))}
                    >‹</button>
                  )}
                  {src ? (
                    <Image
                      src={src}
                      style={{ maxHeight: 420, borderRadius: 8, cursor: 'zoom-in' }}
                      preview={{ mask: (<span style={{ fontSize: 13 }}>🔍 查看大图</span>) }}
                    />
                  ) : (
                    <Empty description="暂无图片" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                  )}
                  {count > 1 && (
                    <button
                      aria-label="下一张"
                      className="gen-preview__nav gen-preview__nav--r"
                      disabled={previewIdx >= count - 1}
                      onClick={() => setPreviewIdx(i => Math.min(count - 1, i + 1))}
                    >›</button>
                  )}
                  {count > 1 && (
                    <div className="gen-preview__count">{previewIdx + 1} / {count}</div>
                  )}
                </div>
              ) : (
                <video src={src} controls playsInline preload="auto" autoPlay className="gen-preview__video" />
              )}
              <div className="gen-preview__info">
                <div className="gen-preview__row">
                  <Text className="gen-preview__label">描述</Text>
                  <Text className="gen-preview__val">{input.prompt || '-'}</Text>
                </div>
                <div className="gen-preview__tags">
                  {isImage ? (
                    <>
                      <Tag color="blue">{input.style === 'anime' ? '动漫' : '写实'}</Tag>
                      <Tag color="blue">{input.num_images || 1} 张</Tag>
                    </>
                  ) : (
                    <>
                      <Tag color="blue">{input.resolution || '720p'}</Tag>
                      <Tag color="blue">{RATIO_LABELS[input.ratio || '9:16'] || input.ratio || '9:16'}</Tag>
                      <Tag color="blue">{input.duration || 5} 秒</Tag>
                      <Tag color="blue">{input.style === 'anime' ? '动漫' : '写实'}</Tag>
                    </>
                  )}
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* 参考图点击放大：统一受控预览（所有模式共用）。缩略图不自带预览，点这里打开大图。 */}
      <Image
        className="gen-preview-image-anchor"
        src={imagePreview.url || undefined}
        style={{ display: 'none' }}
        preview={{
          visible: imagePreview.visible,
          src: imagePreview.url || undefined,
          onVisibleChange: (v) => { if (!v) closeImagePreview(); },
        }}
      />

      <style>{`@keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.4} }`}</style>
    </div>
  );
}
