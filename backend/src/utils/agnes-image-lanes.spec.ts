import {
  resolveAgnesImageLanes,
  pickAgnesImageLane,
  agnesLaneAttemptOrder,
  AGNES_IMAGE_ENDPOINT_CN,
  AgnesImageLane,
} from './agnes-image-lanes';

/** 阶段4 4.2：多线路选择逻辑单测（阶段3故障告警依赖这条链） */
describe('agnes-image-lanes', () => {
  describe('resolveAgnesImageLanes', () => {
    it('未配第二把 key → 只有 CN 一条线路', () => {
      const lanes = resolveAgnesImageLanes('cn-key', null, null);
      expect(lanes).toHaveLength(1);
      expect(lanes[0].id).toBe('cn');
      expect(lanes[0].endpoint).toBe(AGNES_IMAGE_ENDPOINT_CN);
    });

    it('有 key 但 endpoint 非法 → 仍只有一条', () => {
      expect(resolveAgnesImageLanes('cn-key', 'intl-key', 'http://insecure.com/v1/images/generations')).toHaveLength(1);
      expect(resolveAgnesImageLanes('cn-key', 'intl-key', 'https://api.x.com')).toHaveLength(1);
    });

    it('有 key + 合法 endpoint → 两条线路', () => {
      const lanes = resolveAgnesImageLanes('cn-key', 'intl-key', 'https://api.intl.com/v1/images/generations');
      expect(lanes).toHaveLength(2);
      expect(lanes[1].id).toBe('intl');
    });

    it('endpoint 与 CN 相同（含尾斜杠/大小写）→ 丢弃第二条', () => {
      const same = AGNES_IMAGE_ENDPOINT_CN.toUpperCase().replace(/\/$/, '') + '/';
      expect(resolveAgnesImageLanes('cn-key', 'intl-key', same)).toHaveLength(1);
    });

    it('key 与 CN 相同 → 丢弃第二条', () => {
      expect(resolveAgnesImageLanes('same-key', 'same-key', 'https://api.intl.com/v1/images/generations')).toHaveLength(1);
    });
  });

  describe('pickAgnesImageLane', () => {
    const lanes = [
      { id: 'cn', label: 'CN' },
      { id: 'intl', label: 'INTL' },
    ] as AgnesImageLane[];

    it('选排队最少的一条', () => {
      const picked = pickAgnesImageLane(lanes, { cn: 5, intl: 1 }, () => false);
      expect(picked!.id).toBe('intl');
    });

    it('平票按 seq 轮转（修复过的偏置 bug）', () => {
      expect(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, () => false, 0)!.id).toBe('cn');
      expect(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, () => false, 1)!.id).toBe('intl');
      expect(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, () => false, 2)!.id).toBe('cn');
    });

    it('冷却中的线路不参与挑选', () => {
      const picked = pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, (id) => id === 'cn');
      expect(picked!.id).toBe('intl');
    });

    it('全部冷却返回 null', () => {
      expect(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, () => true)).toBeNull();
    });

    it('单线路时平票轮转不越界', () => {
      expect(pickAgnesImageLane([lanes[0]], { cn: 0 }, () => false, 99)!.id).toBe('cn');
    });
  });

  describe('agnesLaneAttemptOrder', () => {
    const lanes = [{ id: 'cn' }, { id: 'intl' }] as AgnesImageLane[];

    it('首选排第一，其余跟在后面做故障转移候选', () => {
      const order = agnesLaneAttemptOrder(lanes, lanes[1]);
      expect(order.map((l) => l.id)).toEqual(['intl', 'cn']);
    });

    it('全冷却（first=null）时仍按顺序试一遍', () => {
      const order = agnesLaneAttemptOrder(lanes, null);
      expect(order.map((l) => l.id)).toEqual(['cn', 'intl']);
    });
  });
});
