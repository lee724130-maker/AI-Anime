/**
 * 阶段3 3.3：模型错误文案中文化。
 *
 * 把供应商原始报错（ModelNotOpenError / quota exhausted / timeout / content_filter …）
 * 翻成用户看得懂的中文 + 建议操作。原则：
 *   1. 只翻译错误文案，**不改变错误类型和控制流**（该退款还退款、该重试还重试）。
 *   2. 翻译失败/未命中规则时原样返回，绝不吞掉原始信息。
 *   3. 保留错误码（如 ModelNotOpenError）供 3.4 失败卡片展示，只是不再暴露给用户正文。
 */

export interface FriendlyError {
  /** 用户可见中文文案 */
  message: string;
  /** 机器可读错误码（未命中规则时为 original 的前 40 字符） */
  code: string;
  /** 建议操作（可为空） */
  suggestion: string;
  /** 是否值得重试 */
  retryable: boolean;
}

type Rule = {
  test: RegExp;
  code: string;
  message: string;
  suggestion: string;
  retryable: boolean;
};

/** 顺序敏感：越具体的规则放越前面 */
const RULES: Rule[] = [
  {
    test: /content[_\s-]?filter|safety|nsfw|违规|敏感内容|content.*blocked/i,
    code: 'CONTENT_FILTER',
    message: '内容未通过安全审核',
    suggestion: '请调整提示词，去掉涉及暴力、色情或敏感人物的描述后再试。',
    retryable: false,
  },
  {
    test: /quota|额度|insufficient.*(balance|credit|quota)|free.*exhausted|rate.?limit|429/i,
    code: 'QUOTA_EXHAUSTED',
    message: '模型额度已用完或请求过于频繁',
    suggestion: '请稍后再试；若长期如此，请联系管理员充值或换个模型。',
    retryable: true,
  },
  {
    test: /model.*not.*open|ModelNotOpenError|not.*enabled|未开通|无权限.*模型/i,
    code: 'MODEL_NOT_OPEN',
    message: '该模型尚未开通',
    suggestion: '请在生成页选择其他可用模型，或联系管理员开通。',
    retryable: false,
  },
  {
    test: /unauthorized|authentication|api.?key|401|403|forbidden/i,
    code: 'AUTH_FAILED',
    message: 'AI 服务鉴权失败',
    suggestion: '这是平台配置问题，请联系管理员检查密钥。',
    retryable: false,
  },
  {
    test: /timeout|timed?\s*out|ETIMEDOUT|504|gateway.*timeout/i,
    code: 'TIMEOUT',
    message: '生成超时',
    suggestion: '网络或模型响应较慢，请重试；若反复超时请稍后再试。',
    retryable: true,
  },
  {
    test: /503|502|bad gateway|service unavailable|temporarily unavailable/i,
    code: 'SERVICE_UNAVAILABLE',
    message: 'AI 服务暂时不可用',
    suggestion: '服务正在恢复中，请稍后重试。',
    retryable: true,
  },
  {
    test: /network|ECONNRESET|ECONNREFUSED|fetch failed|网络/i,
    code: 'NETWORK_ERROR',
    message: '网络连接异常',
    suggestion: '请检查网络后重试。',
    retryable: true,
  },
  {
    test: /parse|invalid json|JSON|解析失败/i,
    code: 'PARSE_ERROR',
    message: 'AI 返回结果解析失败',
    suggestion: '请重试；若持续失败请简化提示词。',
    retryable: true,
  },
];

/** 把任意错误翻成用户友好文案；空值给兜底 */
export function toFriendlyError(err: unknown): FriendlyError {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (!raw.trim()) {
    return { message: '生成失败，请稍后重试', code: 'UNKNOWN', suggestion: '', retryable: true };
  }
  // 已中文化的错误（如 assertQuotaAvailable 抛的 🚫 …已用完）直接认领，避免二次翻译
  if (/[\u4e00-\u9fa5]/.test(raw) && !/content_filter|ModelNotOpenError|timeout/i.test(raw)) {
    return { message: raw, code: 'LOCALIZED', suggestion: '', retryable: true };
  }
  for (const rule of RULES) {
    if (rule.test.test(raw)) {
      return {
        message: rule.message,
        code: rule.code,
        suggestion: rule.suggestion,
        retryable: rule.retryable,
      };
    }
  }
  // 未命中：保留原文但标注为未知，前端会显示「其他错误」+ 原文摘要
  return {
    message: `生成失败：${raw.slice(0, 160)}`,
    code: 'UNKNOWN',
    suggestion: '若反复失败，请联系管理员并提供错误码。',
    retryable: true,
  };
}

/** 只取用户可见文案（写 error_msg 时用） */
export function friendlyMessage(err: unknown): string {
  return toFriendlyError(err).message;
}
