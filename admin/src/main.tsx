import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import './index.css';
import App from './App.tsx';
import { useTheme } from './hooks/useTheme';

// Exe: applies persisted admin theme (data-theme) on mount
function ThemeBootstrap() {
  useTheme();
  return null;
}

// HMR 安全的挂载点。
// 问题：vite 在新增/改动文件导致入口模块被重新执行时（实测 /admin/src/main.tsx 会被
// 再请求一次带 ?t=… 的变体），原来的 createRoot(...).render() 会在同一个 #root 上
// 再建一个 React 根，而旧根没有被卸载。结果就是页面上同时存在两份应用：
// 旧那份停在登录页，新那份渲染出后台内容，上下叠在一起
// （用户报的现象：「登录成功后没有覆盖登录页，而是在登录页下方看到登录后内容」）。
// 全新加载/生产构建都不会走到这条路径（实测 #root 只有 1 个子节点），
// 所以这是纯开发期缺陷，但每次热更新都会复现，很影响调试。
// 做法：容器上记住建好的根并复用，热更新 dispose 时卸载，保证任何时刻只有一个根。
const container = document.getElementById('root')!;
type Rooted = HTMLElement & { __adminRoot?: ReturnType<typeof createRoot> };
const host = container as Rooted;
if (!host.__adminRoot) host.__adminRoot = createRoot(container);
const root = host.__adminRoot;

root.render(
  <StrictMode>
    <ThemeBootstrap />
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: {
          colorPrimary: '#818CF8',
          borderRadius: 6,
          fontFamily: "'Segoe UI', system-ui, -apple-system, sans-serif",
        },
      }}
    >
      <App />
    </ConfigProvider>
  </StrictMode>,
);

// 生产没有 import.meta.hot，这段整体不会执行
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    host.__adminRoot?.unmount();
    host.__adminRoot = undefined;
  });
}
