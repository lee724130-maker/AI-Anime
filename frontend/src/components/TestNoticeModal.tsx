import { useEffect, useState } from 'react';
import { Modal, Checkbox, Button, Typography, Space } from 'antd';
import { ExperimentOutlined } from '@ant-design/icons';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';

const { Paragraph, Text } = Typography;

export default function TestNoticeModal() {
  const { token, user } = useAuthStore();
  const [visible, setVisible] = useState(false);
  const [noAgain, setNoAgain] = useState(false);
  const [loading, setLoading] = useState(false);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    if (!token || !user) return;

    const sessionKey = `tn_shown_${user.id}`;
    if (sessionStorage.getItem(sessionKey)) { setChecked(true); return; }
    const dismissKey = `tn_dismissed_${user.id}`;
    if (localStorage.getItem(dismissKey)) { setChecked(true); return; }

    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.get('/api/user/profile');
        if (cancelled) return;
        if (data && data.test_notice_dismissed) {
          localStorage.setItem(dismissKey, '1');
          setChecked(true);
          return;
        }
        setVisible(true);
        sessionStorage.setItem(sessionKey, '1');
      } catch {
        if (!cancelled) setVisible(true);
      } finally {
        if (!cancelled) setChecked(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, user]);

  if (!checked) return null;

  const handleConfirm = async () => {
    setLoading(true);
    if (noAgain && user) {
      try {
        await api.post('/api/user/dismiss-test-notice');
        localStorage.setItem(`tn_dismissed_${user.id}`, '1');
      } catch {
        // 接口失败不阻断关闭，下次登录仍会提示
      }
    }
    setLoading(false);
    setVisible(false);
  };

  return (
    <Modal
      open={visible}
      title={
        <Space>
          <ExperimentOutlined style={{ color: 'var(--primary)' }} />
          <span>新用户说明</span>
        </Space>
      }
      closable={false}
      mask={{ closable: false }}
      width={520}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Checkbox checked={noAgain} onChange={(e) => setNoAgain(e.target.checked)}>
            不再提示
          </Checkbox>
          <Button type="primary" loading={loading} onClick={handleConfirm}>
            开始创作
          </Button>
        </div>
      }
    >
      <Paragraph style={{ marginBottom: 8 }}>
        欢迎使用 <Text strong>AI 动漫短剧创作平台</Text>！
      </Paragraph>
      <Paragraph style={{ marginBottom: 8 }}>
        注册即赠 <Text strong type="success">100 积分</Text>
        ，可直接体验文生图、文生视频、热门创作解析、短剧生成与漫画工作室。
      </Paragraph>
      <Paragraph style={{ marginBottom: 0 }}>
        积分不足时可在<Text strong>充值中心</Text>随时补充：
        体验版 <Text strong>¥19.9</Text>（200 积分）、
        创作者版 <Text strong>¥59.9</Text>（700 积分）、
        工作室版 <Text strong>¥199</Text>（2500 积分）。
      </Paragraph>
    </Modal>
  );
}
