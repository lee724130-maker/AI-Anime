import type { WFNode, WFNodeType } from './WorkflowTypes';

/** Studio 画布节点尺寸（与 screenshots 的深色节点卡比例对齐） */
export const STUDIO_NODE_WIDTH = 380;
export const STUDIO_NODE_HEADER_H = 30;
export const STUDIO_NODE_BODY_H = 128;
export const STUDIO_NODE_PANEL_H = 176;
export const STUDIO_NODE_H = STUDIO_NODE_HEADER_H + STUDIO_NODE_BODY_H + STUDIO_NODE_PANEL_H;
export const STUDIO_PORT_Y = STUDIO_NODE_HEADER_H + (STUDIO_NODE_BODY_H + STUDIO_NODE_PANEL_H) / 2;

/** 新画布只暴露这五类节点；effect/output 仅用于兼容历史项目数据 */
export const STUDIO_NODE_TYPES = ['text', 'image', 'video', 'audio', 'agent'] as const;
export type StudioNodeType = (typeof STUDIO_NODE_TYPES)[number];

export const isStudioNodeType = (t: string): t is StudioNodeType =>
  (STUDIO_NODE_TYPES as readonly string[]).includes(t);

let studioSeq = 0;

export function makeStudioNode(
  type: StudioNodeType,
  position: { x: number; y: number },
  seq?: number,
): WFNode {
  const n = seq ?? studioSeq++;
  const node: WFNode = {
    id: `studio_${type}_${Date.now()}_${n}`,
    type: type as WFNodeType,
    position,
    source: null,
    duration: 3,
    params: {},
  };
  if (type === 'text') {
    node.params = { text: '', model: 'DeepSeek V3.2', maxChars: 10000, duration: 3 };
  } else if (type === 'image') {
    node.params = {
      prompt: '', mode: 'text2image', model: 'Qwen Image 3.0 Pro',
      ratio: '1:1', count: 1, credits: 40, duration: 3,
    };
  } else if (type === 'video') {
    node.params = {
      prompt: '', mode: 'image2video', model: 'PixVerse V6 Max',
      ratio: '16:9', seconds: 5, resolution: '720P', credits: 175, duration: 5,
    };
  } else if (type === 'audio') {
    node.params = { file_name: '', duration: 3 };
  } else {
    node.params = {
      messages: [], status: '待开始', mode: 'Agent 模式', askMode: '询问',
      prompt: '', duration: 3,
    };
  }
  return node;
}

/** 老项目里的节点补 studio 默认参数；effect/output 保留数据但不在新画布显示 */
export function normalizeStudioNode(node: WFNode, index: number): WFNode {
  const col = index % 3;
  const row = Math.floor(index / 3);
  const pos = node.position && typeof node.position.x === 'number'
    ? node.position
    : { x: 120 + col * (STUDIO_NODE_WIDTH + 80), y: 80 + row * (STUDIO_NODE_H + 90) };
  if (isStudioNodeType(node.type)) {
    const fresh = makeStudioNode(node.type, pos, index);
    return {
      ...fresh,
      ...node,
      id: node.id || fresh.id,
      position: pos,
      source: node.source ?? null,
      duration: node.duration || fresh.duration,
      params: { ...fresh.params, ...(node.params || {}) },
    };
  }
  return { ...node, position: pos, source: node.source ?? null, params: node.params || {} };
}

export function studioNodeTitle(node: WFNode, index: number): string {
  const labels: Record<string, string> = {
    text: '文本', image: '图片', video: '视频', audio: '音频', agent: 'Agent',
    effect: '效果', output: '输出',
  };
  return `${labels[node.type] || '节点'}${index + 1}`;
}
