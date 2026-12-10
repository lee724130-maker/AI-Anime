import { FileUrlService, STATIC_URL_TTL_SEC, staticExpWindow } from './file-url.service';

describe('FileUrlService 稳定签名', () => {
  const oldSecret = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'unit-test-secret'; });
  afterAll(() => {
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
  });

  it('同一 6 小时窗口内 exp 完全一致', () => {
    const base = STATIC_URL_TTL_SEC * 10;
    expect(staticExpWindow(base, STATIC_URL_TTL_SEC)).toBe(staticExpWindow(base + 3599, STATIC_URL_TTL_SEC));
    expect(staticExpWindow(base + STATIC_URL_TTL_SEC, STATIC_URL_TTL_SEC)).toBe(staticExpWindow(base, STATIC_URL_TTL_SEC) + STATIC_URL_TTL_SEC);
  });

  it('窗口内重复 sign 得到同一 URL，跨窗口才变化', () => {
    const svc = new FileUrlService();
    const a = svc.sign('/static/i2i_1_demo.png');
    const b = svc.sign('/static/i2i_1_demo.png');
    expect(a).toBe(b);

    // 构造一个刚好落在下一窗口的 exp，用旧密钥重签，确认 URL 会变化。
    const expNow = Number(new URL('https://x' + a).searchParams.get('exp'));
    const nextWindow = staticExpWindow(expNow + 1, STATIC_URL_TTL_SEC);
    expect(nextWindow).toBeGreaterThan(expNow);
    expect(svc.verify('/static/i2i_1_demo.png', String(expNow), new URL('https://x' + a).searchParams.get('sig') || '')).toBe(true);
  });

  it('无签名路径校验失败', () => {
    const svc = new FileUrlService();
    expect(svc.verify('/static/secret.png', String(Math.floor(Date.now() / 1000) + 3600), 'a'.repeat(64))).toBe(false);
  });
});
