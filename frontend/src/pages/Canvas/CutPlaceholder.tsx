import { Button, Typography } from 'antd';
import { ArrowLeftOutlined, ScissorOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';

/** 普通用户可见的剪辑入口占位页；现有 /editor 多轨编辑器仍保留给管理员 */
export default function CutPlaceholder() {
  const navigate = useNavigate();

  return (
    <div style={{
      minHeight: 'calc(100vh - 140px)', display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: 32, boxSizing: 'border-box',
    }}>
      <div style={{
        maxWidth: 520, textAlign: 'center', padding: '44px 36px',
        border: '1px solid var(--color-border, #e5e7eb)', borderRadius: 16,
        background: 'var(--color-bg-container, #fff)',
      }}>
        <ScissorOutlined style={{ fontSize: 46, color: '#a855f7', marginBottom: 18 }} />
        <Typography.Title level={3} style={{ marginBottom: 10 }}>多轨剪辑</Typography.Title>
        <Typography.Paragraph type="secondary" style={{ fontSize: 14, lineHeight: 1.9 }}>
          剪辑工作台正在改造中。目前可以在画布编辑器的「时间轴」浮层里调整片段顺序与时长，并直接导出渲染。
          多轨剪辑（视频 / 音频 / 文字轨道、分割与转场）将在后续阶段开放。
        </Typography.Paragraph>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 22 }}>
          <Button icon={<ArrowLeftOutlined />} onClick={() => navigate('/canvas')}>返回画布列表</Button>
          <Button type="primary" onClick={() => navigate('/canvas/editor/new')}>去画布时间轴</Button>
        </div>
      </div>
    </div>
  );
}
