import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

/**
 * 按路由维护 canonical / og:url / og:title / og:description  —— 2026-12-02 批次L 第2项
 *
 * 为什么不能像普通站点那样在 index.html 里静态写一条 canonical：
 * 本项目是纯 CSR 单页应用，全站只有一份 index.html。若在 HTML 里写死
 * <link rel="canonical" href="https://anime.leesystem.xyz/">，那么 /drama、/viral、
 * /open-gallery 等每一个 URL 都会告诉 Google"我的规范地址是首页"，
 * 等于主动把整站压成一个页面 —— 比不加 canonical 更糟。
 * 所以 canonical 必须在路由层动态维护。
 *
 * 同样重要的反面：只有【实测匿名能真实渲染出内容】的路由才配 canonical。
 * 其余路由 ProtectedRoute 会客户端跳 /login，Google 抓过去看到的是登录页；
 * 给它们写 self-canonical 会让一堆登录页壳子取得"合法身份"。
 * 因此非公开路由不仅不写，还要【主动移除】这些标签。
 *
 * 依据来源：2026-12-01 用无 token 的 headless 浏览器逐个实测生产站 27 个无参数路由，
 * 只有 / 、/login 、/register 渲染出本体内容；/open-gallery 于 12-02 批次L 转为公开。
 * /login 刻意不收录也不设 canonical（对搜索无价值，详见 public/sitemap.xml 文件头）。
 */

// og:image 等绝对地址的基准域。换域名或加 www 时，这里与 index.html 的 og:image 要一起改。
const SITE_ORIGIN = 'https://anime.leesystem.xyz';

interface PublicMeta { title: string; description: string; }

const PUBLIC_META: Record<string, PublicMeta> = {
  '/': {
    title: 'AI 动漫短剧创作平台',
    description: '文生图、文生视频、短剧与漫画工作室，内置 CC0 人像 / 造型 / 服装 / 姿势素材库。',
  },
  '/open-gallery': {
    title: '开源图片 · CC0 人像 / 造型 / 服装 / 姿势素材库',
    description: '3300+ 张 CC0 动漫素材：人脸、造型、服装、姿势多角度参考图，可自由用于角色设定本与 AI 生图参考。',
  },
  '/register': {
    title: '注册',
    description: '注册 AI 动漫短剧创作平台，即可使用文生图、文生视频与短剧/漫画工作室。',
  },
};

/** 写或删一个 <meta>（按 name 或 property 定位） */
function setMeta(attr: 'name' | 'property', key: string, content: string | null) {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (content === null) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

/** 写或删一个 <link rel> */
function setLinkRel(rel: string, href: string | null) {
  let el = document.head.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (href === null) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('link');
    el.setAttribute('rel', rel);
    document.head.appendChild(el);
  }
  el.setAttribute('href', href);
}

/** 把 /drama/3/create 归一到一级路径 /drama；首页保持 '/' */
function topLevel(pathname: string) {
  return pathname === '/' ? '/' : '/' + pathname.split('/')[1];
}

export default function SeoHead() {
  const { pathname } = useLocation();

  useEffect(() => {
    const key = topLevel(pathname);
    const meta = PUBLIC_META[key];

    if (!meta) {
      // 非公开路由：主动撤掉 canonical / og:url，避免登录页壳子拿到规范身份，
      // 也避免 index.html 的默认 og 值被误当成"这一页的介绍"。
      setLinkRel('canonical', null);
      setMeta('property', 'og:url', null);
      return;
    }

    const url = key === '/' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}${key}`;
    const fullTitle = key === '/' ? meta.title : `${meta.title} - AI 动漫短剧创作平台`;

    setLinkRel('canonical', url);
    setMeta('property', 'og:url', url);
    setMeta('property', 'og:title', fullTitle);
    setMeta('property', 'og:description', meta.description);
    setMeta('name', 'twitter:title', fullTitle);
    setMeta('name', 'twitter:description', meta.description);
    // 同步 <meta name="description">：index.html 里那份是首页文案，
    // 停在其它公开页时不改就会长期给 Google 一段与页面不符的描述。
    setMeta('name', 'description', meta.description);
  }, [pathname]);

  return null;
}
