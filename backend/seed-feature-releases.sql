-- =============================================================================
-- 新功能上新（feature_releases）种子 —— 漫画工作室宣传位
--
-- 用途：把 /dashboard「新功能上新」栏目里的漫画工作室封面卡落库。
--       封面图 backend/output/promo_cover_rel6.png（1280x720，与 rel3/4/5 同规格），
--       经 /static/ 由签名拦截器自动签发，前端 <img> 零改动即可显示。
--
-- ⚠️ 生产执行前先备份（本次上线策略是「只本地落地，等下次部署一起走」）：
--     CREATE TABLE feature_releases_bak_20261130 AS SELECT * FROM feature_releases;
--   回滚：
--     DELETE FROM feature_releases WHERE link_url = '/comic-studio';
--
-- 幂等：按 link_url 判重，重复执行不会产生第二行。
-- 兼容 MySQL 5.7.43（生产实际版本）：只用 INSERT...SELECT + NOT EXISTS，
--         不用 CTE / 窗口函数 / utf8mb4_0900_* COLLATE。
-- =============================================================================

INSERT INTO feature_releases
  (title, summary, cover_url, link_url, tag, priority, status, released_at)
SELECT
  '漫画工作室',
  '大纲 → 人设 → 角色设定本 → 分格 → 审格 → 出图 → 交付 ZIP 七步成稿；设定本锁定后作为每一页唯一的身份基准，保证角色一致性，支持写实与动漫双画风。',
  '/static/promo_cover_rel6.png',
  '/comic-studio',
  'HOT',
  110,
  'online',
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM feature_releases WHERE link_url = '/comic-studio'
);

-- 说明：
-- · tag='HOT' —— 与既有的「长篇剧集创作」同级，表达主推而非刚上线；
--   若要改成 NEW/BETA，直接 UPDATE feature_releases SET tag='NEW' WHERE link_url='/comic-studio';
-- · priority=110 高于现有最高值 100，workbench.getPromo 按 priority DESC 排序，
--   所以这张卡会排在栏目第一位。
-- · status 必须是 'online'，draft/offline 不会对外展示。
-- · cover_url 存的是**干净相对路径**（不带签名）——入站归一化拦截器会剥掉 ?exp=&sig=，
--   出站再签，所以这里绝不能把带签名的 URL 写进库。

-- 校验（执行后应返回 1 行，且 cover_url 不含 ? 或 sig=）：
--   SELECT id,title,tag,priority,status,cover_url,link_url FROM feature_releases WHERE link_url='/comic-studio';
--   SELECT cover_url FROM feature_releases WHERE cover_url LIKE '%sig=%';  -- 应为空
