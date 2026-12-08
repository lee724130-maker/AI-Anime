import { toFriendlyError, friendlyMessage } from './friendly-error';

/**
 * 阶段4 4.2：错误文案中文化纯函数单测。
 * 这是阶段3新增的核心逻辑——用户看到什么、错误码怎么分类、能否重试，全靠它。
 */
describe('friendly-error', () => {
  describe('toFriendlyError - 规则命中', () => {
    const cases: Array<[string, string, boolean]> = [
      ['ModelNotOpenError: model not open', 'MODEL_NOT_OPEN', false],
      ['quota exhausted, free tier limit', 'QUOTA_EXHAUSTED', true],
      ['429 Too Many Requests', 'QUOTA_EXHAUSTED', true],
      ['ETIMEDOUT after 120000ms', 'TIMEOUT', true],
      ['content_filter: unsafe prompt', 'CONTENT_FILTER', false],
      ['503 Service Unavailable', 'SERVICE_UNAVAILABLE', true],
      ['fetch failed ECONNRESET', 'NETWORK_ERROR', true],
      ['invalid JSON from model', 'PARSE_ERROR', true],
      ['🚫 wan3.0-video 免费额度已用完', 'LOCALIZED', true],
    ];
    it.each(cases)('%s → %s', (raw, code, retryable) => {
      const r = toFriendlyError(raw);
      expect(r.code).toBe(code);
      expect(r.retryable).toBe(retryable);
      expect(r.message.length).toBeGreaterThan(0);
    });
  });

  describe('toFriendlyError - 兜底', () => {
    it('未知错误归 UNKNOWN 且保留原文摘要', () => {
      const r = toFriendlyError('totally unrecognized XYZ-42');
      expect(r.code).toBe('UNKNOWN');
      expect(r.message).toContain('totally unrecognized XYZ-42');
      expect(r.suggestion).toContain('错误码');
    });

    it('空错误给中文兜底文案', () => {
      const r = toFriendlyError('');
      expect(r.code).toBe('UNKNOWN');
      expect(r.message).toContain('生成失败');
    });

    it('undefined 不抛异常', () => {
      expect(() => toFriendlyError(undefined)).not.toThrow();
      expect(toFriendlyError(undefined).code).toBe('UNKNOWN');
    });

    it('未命中规则的错误文案被截断到 160 字符内', () => {
      const r = toFriendlyError('x'.repeat(500));
      expect(r.message.length).toBeLessThanOrEqual('生成失败：'.length + 160);
    });
  });

  describe('friendlyMessage', () => {
    it('返回与 toFriendlyError 一致的 message', () => {
      expect(friendlyMessage('ModelNotOpenError')).toBe(toFriendlyError('ModelNotOpenError').message);
    });
  });

  describe('不二次翻译', () => {
    it('已中文化的普通错误原样保留', () => {
      const msg = '🚫 wan3.0-video 免费额度已用完（30/30），请等待额度重置或联系管理员充值';
      expect(toFriendlyError(msg).message).toBe(msg);
    });

    it('中文文案里夹英文错误码仍按规则翻译', () => {
      // content_filter 命中规则，即使含中文也不能直接认领为 LOCALIZED
      expect(toFriendlyError('错误: content_filter 触发').code).toBe('CONTENT_FILTER');
    });
  });
});
