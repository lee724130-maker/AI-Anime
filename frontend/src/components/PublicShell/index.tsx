import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Drawer, Avatar, Button } from 'antd';
import {
  HomeOutlined, CloudDownloadOutlined, DashboardOutlined, UserOutlined,
  MoonOutlined, SunOutlined, MenuOutlined, WalletOutlined, FireOutlined,
} from '@ant-design/icons';
import { useAuthStore } from '../../stores/authStore';
import { useTheme } from '../../theme/ThemeContext';
import Logo from '../Logo';
import './public-shell.css';

/**
 * 公开页应用壳（2026-12-02 批次L）
 *
 * 只服务匿名访客：侧栏只放匿名也打得开的入口，底部是登录/注册 CTA，
 * 而不是 AppShell 那套「工作台 + ⚡积分 + 退出账号」。
 *
 * 不与 AppShell 合并的原因：AppShell 被 15 个已登录页面共用，改动它的
 * 回归面远大于新增一个薄壳的收益。路由层按 token 选壳，已登录用户拿到的
 * 仍是原来的 Shelled，体验一字不变。
 */

// 与 AppShell 同款的移动端断点判断（刻意复制而非共享：不改动共用组件）
function useIsMobile() {
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 768px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = () => setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isMobile;
}

export default function PublicShell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, logout } = useAuthStore();
  const isMobile = useIsMobile();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { isDark, toggleTheme } = useTheme();

  const currentKey = location.pathname === '/' ? '/' : '/' + location.pathname.split('/')[1];

  // 匿名只给公开入口；万一是已登录用户落到这个壳，也仍能看到回工作台的出口
  const navItems = user
    ? [
        { key: '/dashboard', label: '工作台', icon: <DashboardOutlined /> },
        { key: '/open-gallery', label: '开源图片', icon: <CloudDownloadOutlined /> },
        { key: '/order', label: '充值', icon: <WalletOutlined /> },
      ]
    : [
        { key: '/', label: '首页', icon: <HomeOutlined /> },
        { key: '/open-gallery', label: '开源图片', icon: <CloudDownloadOutlined /> },
        { key: '/viral', label: '热门创作', icon: <FireOutlined />, hidden: true },
      ].filter((x) => !x.hidden);

  const go = (key: string) => {
    navigate(key);
    setDrawerOpen(false);
  };

  const brand = (
    <div className="psh-brand" onClick={() => go('/')}>
      <Logo size={26} />
      <span className="psh-brand__name">AI Anime</span>
    </div>
  );

  const navList = (large = false) => (
    <div className="psh-nav">
      {navItems.map((item) => {
        const active = currentKey === item.key;
        return (
          <div
            key={item.key}
            onClick={() => go(item.key)}
            className={`side-nav-item${active ? ' active' : ''}`}
            style={large ? { height: 44, fontSize: 14.5, borderRadius: 10 } : undefined}
          >
            <span style={{ fontSize: large ? 17 : 15 }}>{item.icon}</span>
            <span>{item.label}</span>
          </div>
        );
      })}
    </div>
  );

  const foot = (large = false) => (
    <>
      <div
        className="side-nav-item"
        onClick={toggleTheme}
        title={isDark ? '切换到浅色模式' : '切换到深色模式'}
        style={large ? { height: 44, fontSize: 14.5, borderRadius: 10 } : undefined}
      >
        <span style={{ fontSize: large ? 17 : 15 }}>{isDark ? <SunOutlined /> : <MoonOutlined />}</span>
        <span>{isDark ? '浅色模式' : '深色模式'}</span>
      </div>

      {user ? (
        <>
          <div className="psh-user" onClick={() => go('/user')}>
            <Avatar size={large ? 32 : 28} icon={<UserOutlined />} style={{ backgroundColor: 'var(--primary)', flexShrink: 0 }} />
            <div style={{ lineHeight: 1.2, minWidth: 0 }}>
              <div className="psh-user__name">{user.username}</div>
              <div className="psh-user__credits">⚡ {user.credits ?? 0}</div>
            </div>
          </div>
          <div
            className="side-nav-item"
            style={{ color: 'var(--danger)', fontSize: 13 }}
            onClick={() => {
              logout();
              setDrawerOpen(false);
              navigate('/login');
            }}
          >
            <span>退出账号（{user.username}）</span>
          </div>
        </>
      ) : (
        <div className={large ? 'psh-drawer-cta' : 'psh-cta'}>
          <Button onClick={() => go('/login')}>登录</Button>
          <Button type="primary" onClick={() => go('/register')}>免费注册</Button>
        </div>
      )}
    </>
  );

  return (
    <>
      {isMobile ? (
        <div className="psh-topbar">
          <div className="psh-topbar__left">
            <div className="psh-iconbtn" onClick={() => setDrawerOpen(true)}>
              <MenuOutlined />
            </div>
            {brand}
          </div>
          <div className="psh-topbar__right">
            <div className="psh-iconbtn" onClick={toggleTheme} title={isDark ? '切换到浅色模式' : '切换到深色模式'}>
              {isDark ? <SunOutlined style={{ fontSize: 16 }} /> : <MoonOutlined style={{ fontSize: 16 }} />}
            </div>
            {user
              ? <div onClick={() => go('/user')} style={{ cursor: 'pointer', display: 'flex' }}>
                  <Avatar size={30} icon={<UserOutlined />} style={{ backgroundColor: 'var(--primary)' }} />
                </div>
              : <Button size="small" type="primary" onClick={() => go('/register')}>免费注册</Button>}
          </div>
        </div>
      ) : (
        <aside className="psh-sidebar">
          {brand}
          {navList()}
          <div className="psh-spacer" />
          <div className="psh-foot">{foot()}</div>
        </aside>
      )}

      {/* 复用全局 .app-shell 取得与站内一致的让位偏移 */}
      <div className="app-shell">{children}</div>

      <Drawer
        placement="left"
        open={isMobile && drawerOpen}
        onClose={() => setDrawerOpen(false)}
        /* antd v6 已把 width 标为 deprecated，改用 size（其类型是 'default'|'large'|number|string，
           所以能直接传 260）。AppShell 里仍是旧的 width={260}，会在全站打同一条 console 告警 ——
           那属于共用组件，本批不动，已作为一行跟进项报给用户。 */
        size={260}
        styles={{ body: { padding: '14px 12px' } }}
      >
        <div style={{ marginBottom: 14 }}>{brand}</div>
        {navList(true)}
        <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10, marginTop: 12 }}>
          {foot(true)}
        </div>
      </Drawer>
    </>
  );
}
