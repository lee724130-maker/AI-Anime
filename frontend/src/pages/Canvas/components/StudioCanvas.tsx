import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
  CompressOutlined, DragOutlined, EyeInvisibleOutlined, MinusOutlined, MoonOutlined,
  PlusOutlined, RedoOutlined, SelectOutlined, SunOutlined, UndoOutlined,
} from '@ant-design/icons';
import StudioNode from './StudioNode';
import type { WFNode, Workflow } from './WorkflowTypes';
import {
  isStudioNodeType, STUDIO_NODE_H, STUDIO_NODE_WIDTH, STUDIO_PORT_Y,
  type StudioNodeType,
} from './StudioTypes';

interface Props {
  workflow: Workflow;
  selectedIds: string[];
  onSelect: (ids: string[]) => void;
  onChange: Dispatch<SetStateAction<Workflow>>;
  onUpdateNode: (id: string, patch: Partial<WFNode>) => void;
  onRemove: (id: string) => void;
  onAddNode: (type: StudioNodeType, pos: { x: number; y: number }) => void;
  onUpload: (nodeId: string, type: StudioNodeType, file: File) => void;
  onGenerate: (node: WFNode) => void;
  busyNodeIds: string[];
  nodeCost: (node: WFNode) => number;
  onSnapshot: () => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  showEdges: boolean;
  onToggleEdges: () => void;
  mode: 'light' | 'dark';
  onToggleTheme: () => void;
  onRequestAdd: () => void;
}

type DragState =
  | { mode: 'pan'; startX: number; startY: number; base: { x: number; y: number; zoom: number } }
  | { mode: 'node'; startX: number; startY: number; base: { x: number; y: number; zoom: number }; nodeId: string; nodeBase: { x: number; y: number } }
  | { mode: 'multi'; startX: number; startY: number; base: { x: number; y: number; zoom: number }; nodes: Array<{ id: string; x: number; y: number }> }
  | null;

interface Rect { x: number; y: number; w: number; h: number; }

export default function StudioCanvas({
  workflow, selectedIds, onSelect, onChange, onUpdateNode, onRemove,
  onAddNode, onUpload, onGenerate, busyNodeIds, nodeCost, onSnapshot,
  onUndo, onRedo, canUndo, canRedo, showEdges, onToggleEdges, mode, onToggleTheme, onRequestAdd,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ x: 100, y: 70, zoom: 0.78 });
  const [dragging, setDragging] = useState<DragState>(null);
  const [marquee, setMarquee] = useState<Rect | null>(null);
  const [connecting, setConnecting] = useState<null | { fromId: string; x: number; y: number }>(null);
  const [hoverPort, setHoverPort] = useState<null | { nodeId: string }>(null);
  const [toolMode, setToolMode] = useState<'select' | 'pan'>('select');
  const workflowRef = useRef(workflow);
  workflowRef.current = workflow;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const selectedRef = useRef(selectedIds);
  selectedRef.current = selectedIds;

  const visibleNodes = useMemo(
    () => workflow.nodes.filter((n) => isStudioNodeType(n.type)),
    [workflow.nodes],
  );
  const nodeById = useMemo(() => {
    const m = new Map<string, WFNode>();
    for (const n of workflow.nodes) m.set(n.id, n);
    return m;
  }, [workflow.nodes]);

  const screenToWorld = useCallback((sx: number, sy: number) => {
    const vp = viewportRef.current;
    return { x: (sx - vp.x) / vp.zoom, y: (sy - vp.y) / vp.zoom };
  }, []);

  const nodeRect = useCallback((n: WFNode, vp: { x: number; y: number; zoom: number }): Rect => ({
    x: vp.x + n.position.x * vp.zoom,
    y: vp.y + n.position.y * vp.zoom,
    w: STUDIO_NODE_WIDTH * vp.zoom,
    h: STUDIO_NODE_H * vp.zoom,
  }), []);

  const overlap = (a: Rect, b: Rect) =>
    a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  const marqueeHitIds = useCallback((m: Rect, vp: { x: number; y: number; zoom: number }, nodes: WFNode[]): string[] => {
    const rect: Rect = {
      x: m.w >= 0 ? m.x : m.x + m.w,
      y: m.h >= 0 ? m.y : m.y + m.h,
      w: Math.abs(m.w), h: Math.abs(m.h),
    };
    return nodes.filter((n) => overlap(rect, nodeRect(n, vp))).map((n) => n.id);
  }, [nodeRect]);

  // wheel zoom
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      setViewport((vp) => {
        const factor = e.ctrlKey ? 1.15 : 1.08;
        const zoom = Math.min(2, Math.max(0.25, vp.zoom * (e.deltaY < 0 ? factor : 1 / factor)));
        const wx = (sx - vp.x) / vp.zoom;
        const wy = (sy - vp.y) / vp.zoom;
        return { zoom, x: sx - wx * zoom, y: sy - wy * zoom };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.code === 'Space') { e.preventDefault(); setToolMode('pan'); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const ids = selectedRef.current;
        if (!ids.length) return;
        e.preventDefault();
        onSnapshot();
        const idSet = new Set(ids);
        onChange({
          nodes: workflowRef.current.nodes.filter((n) => !idSet.has(n.id)),
          edges: workflowRef.current.edges.filter((ed) => !idSet.has(ed.from) && !idSet.has(ed.to)),
        });
        onSelect([]);
      } else if (e.key === 'Escape') {
        onSelect([]);
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        onSelect(workflowRef.current.nodes.filter((n) => isStudioNodeType(n.type)).map((n) => n.id));
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) onRedo(); else onUndo();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        onRedo();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => { if (e.code === 'Space') setToolMode('select'); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [onChange, onRedo, onSelect, onSnapshot, onUndo]);

  // pointer move/up
  useEffect(() => {
    if (!dragging && !connecting && !marquee) return;
    const onMove = (e: PointerEvent) => {
      const rect = containerRef.current!.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      if (dragging) {
        const dx = sx - dragging.startX;
        const dy = sy - dragging.startY;
        if (dragging.mode === 'pan') {
          setViewport((vp) => ({ ...vp, x: dragging.base.x + dx, y: dragging.base.y + dy }));
        } else if (dragging.mode === 'node') {
          const base = dragging.nodeBase;
          const pos = { x: base.x + dx / dragging.base.zoom, y: base.y + dy / dragging.base.zoom };
          onChange((prev) => ({
            ...prev,
            nodes: prev.nodes.map((n) => n.id === dragging.nodeId ? { ...n, position: pos } : n),
          }));
        } else {
          const delta = { x: dx / dragging.base.zoom, y: dy / dragging.base.zoom };
          onChange((prev) => ({
            ...prev,
            nodes: prev.nodes.map((n) => {
              const b = dragging.nodes.find((x) => x.id === n.id);
              return b ? { ...n, position: { x: b.x + delta.x, y: b.y + delta.y } } : n;
            }),
          }));
        }
        return;
      }
      if (marquee) { setMarquee((m) => m ? { ...m, w: sx - m.x, h: sy - m.y } : m); return; }
      if (connecting) {
        setConnecting({ ...connecting, x: sx, y: sy });
        const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const portEl = el?.closest('[data-port]') as HTMLElement | null;
        setHoverPort(portEl?.dataset.dir === 'in' && portEl.dataset.node !== connecting.fromId ? { nodeId: portEl.dataset.node! } : null);
      }
    };
    const onUp = () => {
      if (marquee) {
        const rect: Rect = {
          x: marquee.w >= 0 ? marquee.x : marquee.x + marquee.w,
          y: marquee.h >= 0 ? marquee.y : marquee.y + marquee.h,
          w: Math.abs(marquee.w), h: Math.abs(marquee.h),
        };
        const hit = marqueeHitIds(rect, viewportRef.current, workflowRef.current.nodes.filter((n) => isStudioNodeType(n.type)));
        onSelect(Math.abs(marquee.w) >= 6 || Math.abs(marquee.h) >= 6 ? hit : []);
        setMarquee(null);
      }
      setDragging(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [dragging, connecting, marquee, onChange, onSelect, marqueeHitIds]);

  const handleConnectUp = (e: React.PointerEvent) => {
    if (!connecting) return;
    const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const portEl = el?.closest('[data-port]') as HTMLElement | null;
    const toId = portEl?.dataset.node;
    if (toId && toId !== connecting.fromId && portEl?.dataset.dir === 'in') {
      const wf = workflowRef.current;
      if (!wf.edges.some((ed) => ed.from === connecting.fromId && ed.to === toId)) {
        onSnapshot();
        onChange({
          ...wf,
          edges: [...wf.edges, { id: `edge_${Date.now()}_${wf.edges.length}`, from: connecting.fromId, to: toId }],
        });
      }
    }
    setConnecting(null);
    setHoverPort(null);
  };

  const zoomBy = (factor: number) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setViewport((vp) => {
      const zoom = Math.min(2, Math.max(0.25, vp.zoom * factor));
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const wx = (cx - vp.x) / vp.zoom;
      const wy = (cy - vp.y) / vp.zoom;
      return { zoom, x: cx - wx * zoom, y: cy - wy * zoom };
    });
  };

  const fitView = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nodes = workflowRef.current.nodes.filter((n) => isStudioNodeType(n.type));
    if (nodes.length === 0) { setViewport({ x: 100, y: 70, zoom: 0.78 }); return; }
    const minX = Math.min(...nodes.map((n) => n.position.x));
    const minY = Math.min(...nodes.map((n) => n.position.y));
    const maxX = Math.max(...nodes.map((n) => n.position.x + STUDIO_NODE_WIDTH));
    const maxY = Math.max(...nodes.map((n) => n.position.y + STUDIO_NODE_H));
    const zoom = Math.min(1.4, Math.max(0.25, Math.min((rect.width - 120) / (maxX - minX), (rect.height - 120) / (maxY - minY))));
    setViewport({
      zoom,
      x: (rect.width - (maxX - minX) * zoom) / 2 - minX * zoom,
      y: (rect.height - (maxY - minY) * zoom) / 2 - minY * zoom,
    });
  }, []);

  const edgePath = (from: WFNode, to: WFNode) => {
    const x1 = from.position.x + STUDIO_NODE_WIDTH;
    const y1 = from.position.y + STUDIO_PORT_Y;
    const x2 = to.position.x;
    const y2 = to.position.y + STUDIO_PORT_Y;
    const dx = Math.max(50, Math.abs(x2 - x1) * 0.45);
    return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
  };

  const marqueeRect = marquee ? {
    x: marquee.w >= 0 ? marquee.x : marquee.x + marquee.w,
    y: marquee.h >= 0 ? marquee.y : marquee.y + marquee.h,
    w: Math.abs(marquee.w), h: Math.abs(marquee.h),
  } : null;
  const marqueeIds = marqueeRect ? marqueeHitIds(marqueeRect, viewport, visibleNodes) : [];

  const rootClass = `studio-canvas studio-canvas--${mode}${dragging?.mode === 'pan' || toolMode === 'pan' ? ' is-panning' : ''}`;

  return (
    <div
      ref={containerRef}
      className={rootClass}
      onContextMenu={(e) => { e.preventDefault(); onRequestAdd(); }}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest('[data-no-drag]')) return;
        const target = e.target as HTMLElement;
        const nodeEl = target.closest('[data-node]') as HTMLElement | null;
        const portEl = target.closest('[data-port]') as HTMLElement | null;
        const rect = containerRef.current!.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        if (e.button === 2) {
          setDragging({ mode: 'pan', startX: sx, startY: sy, base: viewport });
          return;
        }
        if (portEl?.dataset.dir === 'out') {
          onSnapshot();
          setConnecting({ fromId: portEl.dataset.node!, x: sx, y: sy });
          return;
        }
        if (nodeEl) {
          const id = nodeEl.dataset.node!;
          const node = nodeById.get(id);
          if (!node) return;
          if (selectedIds.includes(id) && selectedIds.length > 1) {
            onSnapshot();
            setDragging({
              mode: 'multi', startX: sx, startY: sy, base: viewport,
              nodes: selectedIds.map((nid) => {
                const n = nodeById.get(nid);
                return { id: nid, x: n?.position.x ?? 0, y: n?.position.y ?? 0 };
              }),
            });
          } else {
            onSelect([id]);
            onSnapshot();
            setDragging({
              mode: 'node', startX: sx, startY: sy, base: viewport,
              nodeId: id, nodeBase: { x: node.position.x, y: node.position.y },
            });
          }
          return;
        }
        if (toolMode === 'pan') {
          setDragging({ mode: 'pan', startX: sx, startY: sy, base: viewport });
          return;
        }
        onSelect([]);
        setMarquee({ x: sx, y: sy, w: 0, h: 0 });
      }}
      onPointerUp={handleConnectUp}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        try {
          const raw = e.dataTransfer.getData('application/json');
          if (!raw) return;
          const parsed = JSON.parse(raw);
          const type = parsed.__studio_node || parsed.__palette;
          if (!type) return;
          const rect = containerRef.current!.getBoundingClientRect();
          const pos = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
          onSnapshot();
          onAddNode(type as StudioNodeType, { x: Math.max(0, pos.x - STUDIO_NODE_WIDTH / 2), y: Math.max(0, pos.y - 40) });
        } catch { /* ignore */ }
      }}
    >
      <div className="studio-canvas__grid" style={{
        backgroundSize: `${20 * viewport.zoom}px ${20 * viewport.zoom}px`,
        backgroundPosition: `${viewport.x}px ${viewport.y}px`,
      }} />

      <div className="studio-canvas__world" style={{ left: viewport.x, top: viewport.y, transform: `scale(${viewport.zoom})` }}>
        {showEdges && (
          <svg className="studio-canvas__edges" width={8000} height={5000}>
            {workflow.edges.map((e) => {
              const from = nodeById.get(e.from);
              const to = nodeById.get(e.to);
              if (!from || !to || !isStudioNodeType(from.type) || !isStudioNodeType(to.type)) return null;
              return (
                <g key={e.id}>
                  <path d={edgePath(from, to)} fill="none" stroke={hoverPort?.nodeId === e.to ? '#a855f7' : '#5b6270'} strokeWidth={2.5} strokeDasharray="6 5" />
                  <circle cx={to.position.x} cy={to.position.y + STUDIO_PORT_Y} r={5} fill="#5b6270" />
                </g>
              );
            })}
            {connecting && (() => {
              const from = nodeById.get(connecting.fromId);
              if (!from) return null;
              const x1 = from.position.x + STUDIO_NODE_WIDTH;
              const y1 = from.position.y + STUDIO_PORT_Y;
              const sx = (connecting.x - viewport.x) / viewport.zoom;
              const sy = (connecting.y - viewport.y) / viewport.zoom;
              const dx = Math.max(50, Math.abs(sx - x1) * 0.45);
              return <path d={`M${x1},${y1} C${x1 + dx},${y1} ${sx - dx},${sy} ${sx},${sy}`} fill="none" stroke="#a855f7" strokeWidth={2.5} strokeDasharray="6 5" />;
            })()}
          </svg>
        )}

        {visibleNodes.map((n) => {
          const index = workflow.nodes.indexOf(n);
          return (
            <div key={n.id} className="studio-canvas__node-wrap" style={{ left: n.position.x, top: n.position.y, width: STUDIO_NODE_WIDTH }}>
              <StudioNode
                node={n} index={index}
                selected={selectedIds.includes(n.id)}
                inMarquee={marqueeIds.includes(n.id)}
                busy={busyNodeIds.includes(n.id)}
                cost={nodeCost(n)}
                onChange={onUpdateNode}
                onRemove={(id) => { onSnapshot(); onRemove(id); }}
                onUpload={onUpload}
                onGenerate={onGenerate}
                onSelect={(id) => onSelect([id])}
                onSnapshot={onSnapshot}
              />
              <div data-port="in" data-node={n.id} data-dir="in"
                className={`studio-canvas__port studio-canvas__port--in ${hoverPort?.nodeId === n.id ? 'is-hover' : ''}`}
                style={{ top: STUDIO_PORT_Y - 8 }} />
              <div data-port="out" data-node={n.id} data-dir="out"
                className={`studio-canvas__port studio-canvas__port--out ${connecting?.fromId === n.id ? 'is-active' : ''}`}
                style={{ top: STUDIO_PORT_Y - 8 }} />
            </div>
          );
        })}
      </div>

      {visibleNodes.length === 0 && (
        <div className="studio-canvas__empty">
          <span className="studio-canvas__empty-play">▶</span> 右键新建节点开启创作
          <small>更多技能点，敬请期待</small>
        </div>
      )}

      {marqueeRect && (
        <div className="studio-canvas__marquee" style={{
          left: marqueeRect.x, top: marqueeRect.y, width: marqueeRect.w, height: marqueeRect.h,
        }} />
      )}

      {selectedIds.length > 1 && (
        <div className="studio-canvas__multi" data-no-drag>
          已选 <b>{selectedIds.length}</b> 个节点
          <button data-no-drag onClick={() => { onSnapshot(); onChange({ nodes: workflow.nodes.filter((n) => !selectedIds.includes(n.id)), edges: workflow.edges.filter((e) => !selectedIds.includes(e.from) && !selectedIds.includes(e.to)) }); onSelect([]); }}>删除</button>
          <button data-no-drag onClick={() => onSelect([])}>取消</button>
        </div>
      )}

      <div className="studio-toolbar" data-no-drag>
        <button data-no-drag className={toolMode === 'select' ? 'is-active' : ''} title="选择 (V)" onClick={() => setToolMode('select')}><SelectOutlined /></button>
        <button data-no-drag className={toolMode === 'pan' ? 'is-active' : ''} title="拖动 (Space)" onClick={() => setToolMode('pan')}><DragOutlined /></button>
        <span className="studio-toolbar__sep" />
        <button data-no-drag title="缩小" onClick={() => zoomBy(1 / 1.15)}><MinusOutlined /></button>
        <button data-no-drag className="studio-toolbar__zoom" title="恢复 100%" onClick={() => setViewport((vp) => ({ ...vp, zoom: 1 }))}>{Math.round(viewport.zoom * 100)}%</button>
        <button data-no-drag title="放大" onClick={() => zoomBy(1.15)}><PlusOutlined /></button>
        <button data-no-drag title="适应屏幕" onClick={fitView}><CompressOutlined /></button>
        <button data-no-drag title={showEdges ? '隐藏连线' : '显示连线'} onClick={onToggleEdges} className={showEdges ? '' : 'is-off'}><EyeInvisibleOutlined /></button>
        <span className="studio-toolbar__sep" />
        <button data-no-drag title={mode === 'dark' ? '浅色模式' : '深色模式'} onClick={onToggleTheme}>{mode === 'dark' ? <SunOutlined /> : <MoonOutlined />}</button>
        <button data-no-drag title="撤销 (Ctrl+Z)" disabled={!canUndo} onClick={onUndo}><UndoOutlined /></button>
        <button data-no-drag title="重做 (Ctrl+Y)" disabled={!canRedo} onClick={onRedo}><RedoOutlined /></button>
      </div>
    </div>
  );
}
