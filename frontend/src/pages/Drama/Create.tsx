import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Typography, Form, Input, InputNumber, Button, message, Modal } from 'antd';
import {
  ArrowLeftOutlined, ThunderboltOutlined, PictureOutlined, CameraOutlined,
} from '@ant-design/icons';
import api from '../../services/api';
import CreditRulesAlert from '../../components/CreditRulesAlert';
import './create.css';   // 本页质感改造样式（作用域 .dcr-，详见文件头注释）

const { Title, Text } = Typography;
const { TextArea } = Input;

const GENRES = ['热血', '恋爱', '悬疑', '搞笑', '科幻', '奇幻', '古装', '都市'];

/** 风格只有这两个值——后端 drama.service.ts:430/670 只区分 'realistic' 与「其它一律按 anime」，
 *  多给选项会存进 target_style 但生图时仍被当成 anime，属于无效配置，所以刻意不加。 */
const STYLES = [
  { value: 'anime', label: '动漫', icon: <PictureOutlined />, hint: '日系动画质感，每段 prompt 自动带 anime style' },
  { value: 'realistic', label: '写实', icon: <CameraOutlined />, hint: '真实拍摄质感，严禁动漫/二次元词汇' },
];

/** 大纲太短时 AI 分析出来的分集会很空（实测短于 40 字常只出 1~2 集），
 *  所以给一个软提示而不是硬拦——用户可能就是要试个水。 */
const OUTLINE_SUGGEST_MIN = 40;

export default function DramaCreatePage() {
  const navigate = useNavigate();
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [style, setStyle] = useState('anime');
  const [outlineLen, setOutlineLen] = useState(0);

  // 填了东西没提交就离开（点返回、关标签页、刷新）会静默丢内容，这里两道都拦。
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const submitted = useRef(false);

  // ⚠️ 刻意不用 react-router 的 useBlocker：本应用是 <BrowserRouter>（App.tsx:101）
  //    而不是 createBrowserRouter 的 data router，useBlocker 在非 data router 下会抛错、
  //    整页白屏。所以站内跳转自己拦（goBack），浏览器关闭/刷新用 beforeunload。
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const goBack = () => {
    if (!dirtyRef.current || submitted.current) { navigate('/drama'); return; }
    Modal.confirm({
      title: '放弃未提交的草稿？',
      content: '你填写的项目信息还没有提交，离开后内容会丢失。',
      okText: '仍要离开',
      cancelText: '继续填写',
      okButtonProps: { danger: true },
      onOk: () => navigate('/drama'),
    });
  };

  const handleSubmit = async (values: any) => {
    setLoading(true);
    try {
      const { data } = await api.post('/api/drama', values);
      submitted.current = true;          // 先置位再改 dirty，避免 useBlocker 在跳转瞬间拦下
      setDirty(false);
      message.success('短剧项目已创建');
      navigate(`/drama/${data.id}`);
    } catch (err: any) {
      // 原来这里 catch 掉一切只说「创建失败」，后端的具体原因（如大纲为空、积分不足）全被吞掉。
      message.error(err?.response?.data?.message || '创建失败，请检查网络后重试');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="dcr-root">
      <button type="button" className="dcr-back" onClick={goBack}>
        <ArrowLeftOutlined /> 返回短剧列表
      </button>

      <div className="dcr-panel">
        <div className="dcr-panel__hd">
          <span className="dcr-panel__icon"><ThunderboltOutlined /></span>
          <div className="dcr-panel__titles">
            <Title level={4} className="dcr-panel__title">创建短剧项目</Title>
            <span className="dcr-panel__sub">填写基本信息和大纲，AI 将自动分析并生成短剧结构</span>
          </div>
        </div>

        <div className="dcr-panel__bd">
          <Form
            form={form}
            layout="vertical"
            onFinish={handleSubmit}
            initialValues={{ episodes: 12, style: 'anime' }}
            onValuesChange={() => setDirty(true)}
            className="dcr-form"
          >
            <Form.Item name="title" label="项目名称" rules={[{ required: true, message: '请输入项目名称' }]}>
              <Input placeholder="例如：我的第一部 AI 短剧" size="large" maxLength={100} showCount />
            </Form.Item>

            {/* 原来没有 description 表单项，而列表页/详情页都会渲染它 →
                那一行永远是空的。补上输入项，字段后端本来就支持（create 的 body 里有）。 */}
            <Form.Item name="description" label="一句话简介" tooltip="会显示在短剧列表的卡片上，留空则不显示">
              <Input placeholder="例如：一枚能看见三秒未来的戒指，和一段正在被抹掉的记忆" maxLength={200} />
            </Form.Item>

            <Form.Item
              name="outline"
              label={
                <span className="dcr-label">
                  剧本大纲
                  <span className={`dcr-count${outlineLen && outlineLen < OUTLINE_SUGGEST_MIN ? ' dcr-count--low' : ''}`}>
                    {outlineLen} 字
                    {outlineLen > 0 && outlineLen < OUTLINE_SUGGEST_MIN ? ` · 建议不少于 ${OUTLINE_SUGGEST_MIN} 字` : ''}
                  </span>
                </span>
              }
              rules={[{ required: true, message: '请输入剧本大纲' }]}
            >
              <TextArea
                rows={7}
                showCount
                maxLength={4000}
                onChange={(e) => setOutlineLen(e.target.value.length)}
                placeholder={'描述故事背景、主要人物和情节走向。写得越具体，AI 拆出来的分集与分镜越贴合。\n例如：少女林澈在天台捡到一枚能看见他人三秒未来的戒指，救下一场车祸后被神秘组织盯上……'}
              />
            </Form.Item>

            <div className="dcr-row">
              <Form.Item name="episodes" label="计划集数" className="dcr-row__item">
                <InputNumber min={1} max={24} className="dcr-eps" addonAfter="集" />
              </Form.Item>
              <div className="dcr-row__item">
                <span className="dcr-field-label">画面风格</span>
                <div className="dcr-styles" role="group" aria-label="画面风格">
                  {STYLES.map((s) => (
                    <button
                      type="button"
                      key={s.value}
                      className="dcr-style"
                      data-on={style === s.value}
                      onClick={() => { setStyle(s.value); form.setFieldValue('style', s.value); setDirty(true); }}
                    >
                      <span className="dcr-style__ico">{s.icon}</span>
                      <span className="dcr-style__label">{s.label}</span>
                      <span className="dcr-style__hint">{s.hint}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 题材用胶囊而不是下拉：8 个选项一屏能看全，比点开下拉少一次交互。
                值仍然挂在 Form 上（shouldUpdate 让选中态跟着表单值走），提交字段名未变。 */}
            <Form.Item label="题材" shouldUpdate={(prev, cur) => prev.genre !== cur.genre}>
              {({ getFieldValue }) => (
                <div className="dcr-genres" role="group" aria-label="题材">
                  {GENRES.map((g) => (
                    <button
                      type="button"
                      key={g}
                      className="dcr-genre"
                      data-on={getFieldValue('genre') === g || undefined}
                      onClick={() => {
                        form.setFieldValue('genre', getFieldValue('genre') === g ? undefined : g);
                        setDirty(true);
                      }}
                    >
                      {g}
                    </button>
                  ))}
                </div>
              )}
            </Form.Item>
            <Form.Item name="genre" hidden><Input /></Form.Item>
            <Form.Item name="style" hidden><Input /></Form.Item>

            <div className="dcr-foot">
              <Button type="primary" htmlType="submit" loading={loading} className="dcr-btn-brand" size="large">
                创建项目
              </Button>
              <Text type="secondary" className="dcr-foot__tip">
                创建后进入项目页点「开始 AI 分析」才会产生首次扣费
              </Text>
            </div>
          </Form>
        </div>
      </div>

      <CreditRulesAlert apiPath="/api/drama/credit-rules" title="短剧工作室积分扣费规则" />
    </div>
  );
}
