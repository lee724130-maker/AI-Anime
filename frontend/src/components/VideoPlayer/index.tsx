import { useState } from 'react';
import { Button, Typography, Empty, Spin } from 'antd';
import {
  PlayCircleOutlined,
  DownloadOutlined,
} from '@ant-design/icons';
import './video-player.css';   // 共用组件样式（作用域 .vply-，详见文件头注释）

const { Text } = Typography;

interface VideoPlayerProps {
  src: string;
  poster?: string;
  title?: string;
  width?: string | number;
  onDownload?: () => void;
}

export default function VideoPlayer({
  src,
  poster,
  title,
  width = '100%',
  onDownload,
}: VideoPlayerProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  if (!src) {
    return (
      <div className="vply-empty">
        <Empty description="暂无视频" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="vply-card vply-error">
        <Empty description="视频加载失败" />
        <Button onClick={() => { setError(false); setLoading(true); }}>
          重新加载
        </Button>
      </div>
    );
  }

  return (
    <div className="vply-card">
      <div className="vply-hd">
        <span>{title || '视频预览'}</span>
        <div className="vply-hd__acts">
          {onDownload && (
            <Button icon={<DownloadOutlined />} size="small" onClick={onDownload}>
              下载
            </Button>
          )}
        </div>
      </div>

      <div className="vply-stage">
        {loading && (
          <div className="vply-loading">
            <Spin size="large" />
          </div>
        )}

        <video
          className="vply-player"
          src={src}
          poster={poster}
          controls
          /* width 是调用方传入的动态尺寸，只有这一项保留内联 */
          style={{ width }}
          onLoadedData={() => setLoading(false)}
          onError={() => { setLoading(false); setError(true); }}
          controlsList="nodownload"
        />

        {/* 浮在视频画面上的标题条：深底白字是有意固定，见 CSS 文件头说明 */}
        <div className="vply-badge">
          <PlayCircleOutlined />
          {title || 'AI 动漫短剧'}
        </div>
      </div>

      <div className="vply-foot">
        <Text className="vply-foot__note">由 AI 动漫短剧平台生成</Text>
        <Text className="vply-foot__note">竖屏 9:16 · 抖音适配</Text>
      </div>
    </div>
  );
}
