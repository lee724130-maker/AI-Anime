import { useEffect, useState } from 'react';
import { Typography, Table, Tag, Button, Empty, Spin } from 'antd';
import { ReloadOutlined, FileTextOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import api from '../../services/api';

const { Title, Text } = Typography;

/**
 * 系统日志（管理端操作审计）
 *
 * 数据来源：GET /api/admin/logs（admin.controller.ts:340 → admin.service.ts:686）
 * 返回契约（照后端实际字段写，没有猜）：
 *   { items: [{ id, admin_id, admin_name, action, detail,
 *               target_type, target_id, created_at }], total, page, limit }
 *
 * 说明：后端这个接口只接受 page/limit，没有关键字检索参数，
 * 所以这里**不做前端筛选框** —— 对单页数据做「筛选」会让人误以为在全量里过滤，
 * 是误导。真要检索应该先给后端加参数。
 */

const PAGE_SIZE = 20;

// 操作对象类型 → 标签色。取值来自后端 log(..., 'config' | 'showcase' | ...) 的实际调用点
const TARGET_COLORS: Record<string, string> = {
  config: 'blue',
  showcase: 'purple',
  activity: 'gold',
  release: 'gold',
  user: 'cyan',
  model: 'geekblue',
  prompt: 'magenta',
  payment: 'green',
  apikey: 'orange',
};

interface LogRow {
  id: number;
  admin_id: number | null;
  admin_name: string | null;
  action: string;
  detail: string | null;
  target_type: string | null;
  target_id: number | null;
  created_at: string;
}

export default function LogsPage() {
  const [rows, setRows] = useState<LogRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);

  const fetchLogs = async (p = page) => {
    setLoading(true);
    try {
      const { data } = await api.get('/api/admin/logs', { params: { page: p, limit: PAGE_SIZE } });
      setRows(Array.isArray(data?.items) ? data.items : []);
      setTotal(Number(data?.total) || 0);
    } catch {
      setRows([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchLogs(1); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const columns: ColumnsType<LogRow> = [
    {
      title: '时间',
      dataIndex: 'created_at',
      width: 170,
      // 用 UTC 存储、本地展示；秒级足够审计用
      render: (v: string) => (v ? dayjs(v).format('YYYY-MM-DD HH:mm:ss') : '-'),
    },
    {
      title: '操作人',
      dataIndex: 'admin_name',
      width: 130,
      // admin_name 为 null 说明关联的用户已不存在（比如管理员被删），如实显示而不是留空
      render: (v: string | null, r) => v || (r.admin_id ? `用户#${r.admin_id}（已删除）` : '系统'),
    },
    { title: '动作', dataIndex: 'action', width: 170 },
    {
      title: '对象',
      dataIndex: 'target_type',
      width: 150,
      render: (v: string | null, r) =>
        v ? <Tag color={TARGET_COLORS[v] || 'default'}>{v}{r.target_id ? ` #${r.target_id}` : ''}</Tag> : <Text type="secondary">-</Text>,
    },
    {
      title: '详情',
      dataIndex: 'detail',
      // 详情常是长文本（如「变更: site_name, credit_plans」），给足宽度并允许换行
      render: (v: string | null) =>
        v ? <Text style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{v}</Text> : <Text type="secondary">-</Text>,
    },
  ];

  return (
    <div>
      <div style={{ marginBottom: 20, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <Title level={3} style={{ marginBottom: 4 }}>
            <FileTextOutlined /> 系统日志
          </Title>
          <Text type="secondary">管理后台的操作审计记录，共 {total} 条</Text>
        </div>
        <Button icon={<ReloadOutlined />} onClick={() => fetchLogs(page)} loading={loading}>
          刷新
        </Button>
      </div>

      <Spin spinning={loading}>
        <Table<LogRow>
          rowKey="id"
          columns={columns}
          dataSource={rows}
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total,
            showSizeChanger: false,
            showTotal: (t) => `共 ${t} 条`,
            onChange: (p) => { setPage(p); fetchLogs(p); },
          }}
          locale={{ emptyText: <Empty description="暂无操作日志" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
          scroll={{ x: 900 }}
        />
      </Spin>
    </div>
  );
}
