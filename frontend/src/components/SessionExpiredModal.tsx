import { useCallback, useEffect, useState } from 'react';
import { Modal, Button } from 'antd';
import { StopOutlined, ExclamationCircleOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore';
import './session-expired-modal.css';   // 共用组件样式（作用域 .sem-，详见文件头注释）

// 生产 bundle uI 逐字还原（401 → auth:expired / 403 → auth:banned 双分支）
export default function SessionExpiredModal() {
  const [open, setOpen] = useState(false);
  const [banned, setBanned] = useState(false);
  const navigate = useNavigate();
  const logout = useAuthStore((s) => s.logout);

  const handleExpired = useCallback(() => {
    setBanned(false);
    setOpen(true);
  }, []);

  const handleBanned = useCallback(() => {
    setBanned(true);
    setOpen(true);
  }, []);

  useEffect(() => {
    window.addEventListener('auth:expired', handleExpired);
    window.addEventListener('auth:banned', handleBanned);
    return () => {
      window.removeEventListener('auth:expired', handleExpired);
      window.removeEventListener('auth:banned', handleBanned);
    };
  }, [handleExpired, handleBanned]);

  return (
    <Modal
      open={open}
      closable={false}
      mask={{ closable: false }}
      title={
        <span>
          {banned ? (
            /* 原写 var(--error, #ff4d4f)，但全站从未定义 --error（正确令牌是 --danger）
               → 那个 var 永远解析失败、永远走 fallback，颜色一直写死在旧红 #ff4d4f。已修正。 */
            <StopOutlined className="sem-icon sem-icon--banned" />
          ) : (
            <ExclamationCircleOutlined className="sem-icon sem-icon--expired" />
          )}
          {banned ? '账号已被封禁' : '登录已过期'}
        </span>
      }
      width={400}
      footer={
        <Button
          type="primary"
          onClick={() => {
            logout();
            setOpen(false);
            setBanned(false);
            navigate('/login', { replace: true });
          }}
        >
          确认
        </Button>
      }
    >
      <span className="sem-body">
        {banned ? '您的账号已被管理员封禁，如有疑问请联系客服。' : '您的登录凭证已失效，请重新登录。'}
      </span>
    </Modal>
  );
}
