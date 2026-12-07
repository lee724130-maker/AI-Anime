import { useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Tag } from 'antd';
import {
  ArrowRightOutlined, CloseOutlined, CheckCircleFilled,
  PictureOutlined, ThunderboltOutlined, DownloadOutlined,
} from '@ant-design/icons';
import './first-step-guide.css';

/**
 * 新用户首单引导卡（阶段2 · 2.3，2026-12-07）。
 *
 * 设计原则：
 * 1. 只对新用户显示：无任何 generation_tasks 且无项目（由 workbench/summary 判定，零后端改动）。
 * 2. 3 步 ≤3 次点击就能出第一个作品：选素材 → 写提示词生成 → 下载。
 * 3. 埋点只记匿名步骤计数到 localStorage + console.info，不引入任何第三方 SDK、不外发。
 * 4. 「跳过」永久记住，老用户和跳过用户不再打扰。
 */

const DISMISS_KEY = 'aianime_first_guide_dismissed';
const STEP_KEY = 'aianime_first_guide_steps';

const STEPS = [
  { key: 'pick', title: '挑一张参考图', desc: '去开源图鉴选人像 / 服装 / 姿势，点「导入」即可用作设定本参考', href: '/open-gallery', Icon: PictureOutlined },
  { key: 'generate', title: '写提示词，一键生成', desc: '在「AI 生成」输入描述，选 1K 档位提交。新用户有 100 积分，足够试几次', href: '/generate', Icon: ThunderboltOutlined },
  { key: 'download', title: '查看并下载作品', desc: '生成完成后到「生成历史」下载成片，不满意可重新生成', href: '/generate/history', Icon: DownloadOutlined },
] as const;

type StepKey = typeof STEPS[number]['key'];

/** 匿名步骤埋点：仅本地留存，便于自查引导是否被使用 */
function track(step: StepKey) {
  try {
    const raw = localStorage.getItem(STEP_KEY) || '{}';
    const obj = JSON.parse(raw);
    obj[step] = (obj[step] || 0) + 1;
    localStorage.setItem(STEP_KEY, JSON.stringify(obj));
    console.info('[onboarding]', step, obj[step]);
  } catch { /* localStorage 不可用时静默 */ }
}

export default function FirstStepGuide() {
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(DISMISS_KEY) === '1'; } catch { return false; }
  });
  const [done, setDone] = useState<StepKey[]>(() => {
    try {
      const raw = localStorage.getItem(STEP_KEY);
      return raw ? (Object.keys(JSON.parse(raw)) as StepKey[]) : [];
    } catch { return []; }
  });

  const dismiss = useCallback(() => {
    try { localStorage.setItem(DISMISS_KEY, '1'); } catch { /* ignore */ }
    setDismissed(true);
  }, []);

  const goStep = useCallback((step: typeof STEPS[number]) => {
    track(step.key);
    setDone((prev) => (prev.includes(step.key) ? prev : [...prev, step.key]));
    navigate(step.href);
  }, [navigate]);

  if (dismissed) return null;

  return (
    <section className="first-guide" aria-label="新手上手引导">
      <div className="first-guide__head">
        <div>
          <Tag color="gold" className="first-guide__badge">新手上路</Tag>
          <span className="first-guide__title">3 步做出你的第一个 AI 作品</span>
        </div>
        <Button type="text" size="small" icon={<CloseOutlined />} onClick={dismiss}
          aria-label="关闭引导" title="不再显示" className="first-guide__close" />
      </div>
      <div className="first-guide__steps">
        {STEPS.map((step, i) => {
          const isDone = done.includes(step.key);
          const Icon = step.Icon;
          return (
            <button type="button" key={step.key} className={`first-guide__step${isDone ? ' is-done' : ''}`}
              onClick={() => goStep(step)}>
              <span className="first-guide__num">{isDone ? <CheckCircleFilled /> : i + 1}</span>
              <span className="first-guide__icon"><Icon /></span>
              <span className="first-guide__body">
                <span className="first-guide__step-title">{step.title}</span>
                <span className="first-guide__step-desc">{step.desc}</span>
              </span>
              <ArrowRightOutlined className="first-guide__arrow" />
            </button>
          );
        })}
      </div>
    </section>
  );
}
