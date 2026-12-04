import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Req,
  Res,
  UseGuards,
  ParseIntPipe,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Public } from '../../common/decorators/public.decorator';
import { PaymentService } from './payment.service';
import { OrderService } from '../order/order.service';
import { NotifyService } from '../notify/notify.service';

@Controller('api/payment')
export class PaymentController {
  private readonly logger = new Logger(PaymentController.name);

  constructor(
    private readonly paymentService: PaymentService,
    private readonly orderService: OrderService,
    private readonly notify: NotifyService,
  ) {}

  @Post('create')
  @UseGuards(JwtAuthGuard)
  async create(@Body() body: { plan: string }, @Req() req) {
    // 2026-12-04：先检查支付可用性再建订单。原顺序是先写订单行再调 SDK，
    // SDK 未配置时每次点击都留下一条孤儿 pending 订单（本地实测 5 条）。
    if (!this.paymentService.isConfigured()) {
      throw new ServiceUnavailableException('支付功能未配置，请联系管理员');
    }
    const order = await this.orderService.create(req.user.id, body.plan, 'alipay');
    const payUrl = this.paymentService.createPagePayUrl(order.order_no, order.amount, 'AI Anime');
    return {
      orderId: order.id,
      orderNo: order.order_no,
      payUrl,
      amount: order.amount,
      credits: order.credits,
    };
  }

  @Get('status/:orderId')
  @UseGuards(JwtAuthGuard)
  async status(@Param('orderId', ParseIntPipe) orderId: number, @Req() req) {
    const order = await this.orderService.getOrderById(req.user.id, orderId);
    if (order.status === 'pending' && order.payment_provider === 'alipay' && this.paymentService.isConfigured()) {
      const result = await this.paymentService.queryTradeStatus(order.order_no, Number(order.amount));
      if (result.paid) {
        await this.orderService.markPaid(order.id, result.tradeNo);
        order.status = 'paid';
        if (result.tradeNo) order.transaction_id = result.tradeNo;
      }
    }
    return {
      orderId: order.id,
      status: order.status,
      paidAt: order.paid_at,
      credits: order.credits,
    };
  }

  @Get('payUrl/:orderId')
  @UseGuards(JwtAuthGuard)
  async getPayUrl(@Param('orderId', ParseIntPipe) orderId: number, @Req() req) {
    const order = await this.orderService.getOrderById(req.user.id, orderId);
    if (order.status !== 'pending') {
      return { payUrl: null, message: '订单状态不可支付' };
    }
    const payUrl = this.paymentService.createPagePayUrl(order.order_no, order.amount, 'AI Anime');
    return { payUrl };
  }

  @Post('alipay/notify')
  @Public()
  async alipayNotify(@Body() body: any, @Res() res) {
    this.logger.log(`收到支付宝回调: out_trade_no=${body.out_trade_no}, trade_status=${body.trade_status}`);
    try {
      const result = this.paymentService.verifyAlipayNotify(body);
      if (!result.verified) {
        this.logger.error('支付宝回调验签失败，拒绝处理');
        // 用 60 分钟长节流：验签失败可能来自扫描/重放的流量风暴，
        // 告警本身不该反过来变成邮件轰炸。真出事时一小时一封足够。
        void this.notify.alert(
          'pay-verify-fail',
          '支付宝回调验签失败',
          `out_trade_no=${body?.out_trade_no} trade_status=${body?.trade_status}\n` +
          `偶发一次多为扫描或伪造请求；若持续出现要查 ALIPAY_PUBLIC_KEY 与支付宝后台的公钥配置是否对得上。`,
          60,
        );
        return res.type('text').send('fail');
      }
      const order = await this.orderService.getOrderByNo(result.orderNo);
      if (!order) {
        this.logger.error(`支付宝回调：订单不存在 ${result.orderNo}`);
        // 验签通过 = 支付宝确认这笔钱真实存在。找不到订单意味着钱到账但没人认领。
        void this.notify.alert(
          'pay-order-missing',
          `支付宝回调找不到订单 ${result.orderNo}`,
          `验签已通过（钱是真实的），但库里没有这个订单号 —— 需要人工核对并补发积分。\n` +
          `trade_no=${body?.trade_no} amount=${body?.total_amount} buyer=${body?.buyer_logon_id}`,
          5,
        );
        return res.type('text').send('fail');
      }
      if (result.totalAmount === undefined || Math.abs(Number(order.amount) - result.totalAmount) > 0.01) {
        this.logger.error(`支付宝回调：金额不匹配 order=${order.amount} (type=${typeof order.amount}) paid=${result.totalAmount}`);
        void this.notify.alert(
          'pay-amount-mismatch',
          `支付宝回调金额不匹配（订单 ${order.order_no}）`,
          `应付=${order.amount}（类型 ${typeof order.amount}）实付=${result.totalAmount}\n` +
          `可能是改价、套餐调价后的旧订单、或金额篡改尝试。已拒绝发放积分，需人工判断。\n` +
          `trade_no=${body?.trade_no}`,
          5,
        );
        return res.type('text').send('fail');
      }
      if (result.tradeStatus === 'TRADE_SUCCESS' || result.tradeStatus === 'TRADE_FINISHED') {
        await this.orderService.markPaid(order.id, result.tradeNo);
        this.logger.log(`订单 ${order.order_no} 支付宝支付成功，积分已到账`);
      }
      return res.type('text').send('success');
    } catch (err: any) {
      this.logger.error(`支付宝回调处理异常: ${err.message}`);
      void this.notify.alert(
        'pay-notify-exception',
        '支付宝回调处理抛异常',
        `订单=${body?.out_trade_no ?? '(无 out_trade_no)'} 错误=${err.message}\n` +
        `已回 fail，支付宝会按自己的节奏重试；若重试也失败，这笔已支付的订单不会自动到账。\n` +
        `堆栈首行：${String(err.stack || '').split('\n')[1] || '(无)'}`,
        5,
      );
      return res.type('text').send('fail');
    }
  }
}
