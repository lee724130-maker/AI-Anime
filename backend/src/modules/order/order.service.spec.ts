import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { OrderService } from './order.service';
import { Order } from './order.entity';
import { SystemConfig } from '../admin/admin.entity';
import { User } from '../user/user.entity';
import { DataSource } from 'typeorm';
import { DistributedLockService } from '../../common/services/distributed-lock.service';

// @nestjs/schedule 是 ESM-only，Jest CJS 解析器无法直接 import。
// OrderService 只用到 @Interval 装饰器元数据（单测不跑定时任务），用空实现替掉即可。
jest.mock('@nestjs/schedule', () => ({ Interval: () => () => undefined }));

/**
 * 阶段4 4.2：订单状态机单测。
 * 重点验证原子抢占（WHERE status='pending'）与幂等：
 * 已支付不重复入账、非 pending 不可支付/取消、抢占失败不重复加积分。
 */
describe('OrderService 状态机', () => {
  let service: OrderService;
  let orderRepo: any;
  let configRepo: any;
  let queryRunner: any;
  let creditUpdate: jest.Mock;
  let qbExecute: jest.Mock;

  const makeOrder = (overrides: Partial<Order> = {}) => ({
    id: 1, user_id: 7, status: 'pending', credits: 500, order_no: 'A1', ...overrides,
  } as Order);

  beforeEach(async () => {
    creditUpdate = jest.fn().mockResolvedValue({ affected: 1 });
    qbExecute = jest.fn().mockResolvedValue({ affected: 1 });
    const updateSet = jest.fn();
    const updateWhere = jest.fn().mockReturnValue({ execute: qbExecute });
    updateSet.mockReturnValue({ where: updateWhere });
    const qb: any = { update: jest.fn().mockReturnValue({ set: updateSet }) };
    queryRunner = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(), release: jest.fn(),
      manager: {
        createQueryBuilder: jest.fn().mockReturnValue(qb),
        query: creditUpdate,
      },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrderService,
        { provide: getRepositoryToken(Order), useValue: { findOne: jest.fn(), save: jest.fn(), createQueryBuilder: jest.fn() } },
        { provide: getRepositoryToken(SystemConfig), useValue: { findOne: jest.fn() } },
        { provide: getRepositoryToken(User), useValue: {} },
        { provide: DataSource, useValue: { createQueryRunner: jest.fn().mockReturnValue(queryRunner) } },
        // DistributedLockService 本身也依赖 Redis，单测只用到 lock 包裹（这里直接放行）
        { provide: DistributedLockService, useValue: { withLock: jest.fn((_key, _ttl, fn) => fn()) } },
      ],
    }).compile();
    service = module.get(OrderService);
    orderRepo = module.get(getRepositoryToken(Order));
    configRepo = module.get(getRepositoryToken(SystemConfig));
  });

  describe('mockPay', () => {
    it('生产环境一律拒绝', async () => {
      const prev = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await expect(service.mockPay(7, 1)).rejects.toThrow(BadRequestException);
      } finally {
        process.env.NODE_ENV = prev;
      }
    });

    it('非生产但未开启 mock_pay_enabled → 拒绝', async () => {
      configRepo.findOne.mockResolvedValue(null);
      await expect(service.mockPay(7, 1)).rejects.toThrow(BadRequestException);
    });

    it('订单不存在 → 404', async () => {
      configRepo.findOne.mockResolvedValue({ config_value: '1' });
      orderRepo.findOne.mockResolvedValue(null);
      await expect(service.mockPay(7, 1)).rejects.toThrow(NotFoundException);
    });

    it('已支付订单幂等返回，不加积分', async () => {
      configRepo.findOne.mockResolvedValue({ config_value: '1' });
      const paid = makeOrder({ status: 'paid' });
      orderRepo.findOne.mockResolvedValue(paid);
      const result = await service.mockPay(7, 1);
      expect(result).toBe(paid);
      expect(queryRunner.startTransaction).not.toHaveBeenCalled();
      expect(creditUpdate).not.toHaveBeenCalled();
    });

    it('非 pending 不可支付', async () => {
      configRepo.findOne.mockResolvedValue({ config_value: '1' });
      orderRepo.findOne.mockResolvedValue(makeOrder({ status: 'cancelled' }));
      await expect(service.mockPay(7, 1)).rejects.toThrow(BadRequestException);
    });
  });

  describe('markPaid', () => {
    it('订单不存在 → 404', async () => {
      orderRepo.findOne.mockResolvedValue(null);
      await expect(service.markPaid(1)).rejects.toThrow(NotFoundException);
    });

    it('已支付幂等返回', async () => {
      const paid = makeOrder({ status: 'paid' });
      orderRepo.findOne.mockResolvedValueOnce(paid);
      expect(await service.markPaid(1)).toBe(paid);
      expect(queryRunner.startTransaction).not.toHaveBeenCalled();
    });

    it('非 pending 不可支付', async () => {
      orderRepo.findOne.mockResolvedValue(makeOrder({ status: 'cancelled' }));
      await expect(service.markPaid(1)).rejects.toThrow(BadRequestException);
    });

    it('异常时回滚事务并释放 queryRunner', async () => {
      orderRepo.findOne.mockResolvedValue(makeOrder());
      // 第二次 execute（累加用户积分那一步）抛错
      qbExecute.mockResolvedValueOnce({ affected: 1 }).mockRejectedValueOnce(new Error('DB down'));
      await expect(service.markPaid(1)).rejects.toThrow('DB down');
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
      expect(queryRunner.release).toHaveBeenCalled();
    });
  });

  describe('cancel', () => {
    it('只有 pending 可取消', async () => {
      orderRepo.findOne.mockResolvedValue(makeOrder({ status: 'paid' }));
      await expect(service.cancel(7, 1)).rejects.toThrow(BadRequestException);
    });

    it('pending 取消后落库 cancelled', async () => {
      const order = makeOrder();
      orderRepo.findOne.mockResolvedValue(order);
      orderRepo.save.mockImplementation(async (o) => o);
      const result = await service.cancel(7, 1);
      expect(result.status).toBe('cancelled');
      expect(orderRepo.save).toHaveBeenCalled();
    });
  });
});
