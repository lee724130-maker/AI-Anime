import './logo.css';   // 共用组件样式（作用域 .lg-，详见文件头注释）

/**
 * 站标：圆角渐变方块 + 白色播放三角。
 *
 * 2026-11-30 批次J：渐变原本写死旧品牌紫 `#7c3aed → #a855f7`，与全站 --grad-brand 不同色
 * （顶栏 / 侧栏 / 用户页都用它，门面元素自成一色必须统一）。
 * 现在停靠色由 logo.css 的 --lg-stop-1/2/3 提供，与 tokens.css 的 --grad-brand 保持一致。
 * ⚠️ SVG 的 <linearGradient> 读不到 CSS 的 linear-gradient() 值，所以那两个地方是**手工镜像**的
 *    关系 —— 以后改 --grad-brand 必须同步改 logo.css，否则站标会悄悄分叉（文件头已注明）。
 */
export default function Logo({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`lg-mark${className ? ' ' + className : ''}`}
      role="img"
      aria-label="AI 动漫短剧"
    >
      <rect width="32" height="32" rx="8" fill="url(#logo-gradient)" />
      <path
        className="lg-glyph"
        d="M12.5 10.5v11l9-5.5-9-5.5z"
        fillRule="evenodd"
        clipRule="evenodd"
      />
      <defs>
        <linearGradient id="logo-gradient" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0" style={{ stopColor: 'var(--lg-stop-1)' }} />
          <stop offset="0.52" style={{ stopColor: 'var(--lg-stop-2)' }} />
          <stop offset="1" style={{ stopColor: 'var(--lg-stop-3)' }} />
        </linearGradient>
      </defs>
    </svg>
  );
}
