/**
 * Localized push notification message catalog and pure renderers shared across
 * server notification pipelines. English is the source dictionary; every key
 * must exist in all supported locales (checked by TypeScript and tests).
 */

import { formatDuration } from './duration.js';
import { DEFAULT_LOCALE, formatMessage, isLocale, type Locale, type MessageParams } from './locale.js';

export type StatusAlertWindowDescriptor = {
  id: string;
  windowMinutes: number | null;
  period?: 'daily' | 'weekly' | 'monthly';
};

export type StatusAlertDescriptor =
  | {
      kind: 'quota_reached';
      provider: 'claude' | 'codex';
      window: StatusAlertWindowDescriptor;
      resetsInMs: number | null;
    }
  | {
      kind: 'quota_reset';
      provider: 'claude' | 'codex';
      window: StatusAlertWindowDescriptor;
    }
  | {
      kind: 'disk_critical';
      diskId: 'home' | 'system';
      usedPercent: number;
    }
  | {
      kind: 'memory_critical';
      usedPercent: number;
    };

export type CompletionPushTemplate = {
  code: 'reply_ready';
  provider: string;
};

/** What the agent answered, and how long the turn took when that is worth saying. */
export type ReplyPreview = { text: string; durationMs?: number };

export const PUSH_MESSAGES_EN = {
  'provider.claude': 'Claude',
  'provider.codex': 'Codex',
  'provider.system': 'System',
  'provider.assistant': 'Assistant',

  'push.prefix': '{provider}: {message}',
  'push.permission.withTool': 'Action Required: Tool "{toolName}" needs approval',
  'push.permission.generic': 'Action Required: A tool needs your approval',
  'push.input.required': 'Input required — the tmux session is waiting for you',
  'push.run.stopped': 'Run Stopped: The run has stopped',
  'push.run.failed': 'Run Failed: The run encountered an error',
  'push.live.turnEnd': 'Reply ready — the tmux session finished its turn',
  'push.live.turnEndError': 'Turn ended with an error in the tmux session',
  'push.completion.replyReady': 'Reply ready',
  'push.preview.question': '{provider} asks: {text}',
  'push.preview.waiting': '{provider} is waiting for you: {text}',
  'push.preview.reply': '{provider} finished: {text}',
  'push.preview.replyTimed': '{provider} finished in {duration}: {text}',
  'push.task.inputRequired': 'Input required — the task is waiting for you',
  'push.task.turnEnd': 'Reply ready — the task finished its turn',
  'push.task.failed': 'The task ended with an error',
  'push.status.generic': 'The server status needs your attention',
  'push.status.quotaReached': '{subject} reached',
  'push.status.quotaReachedReset': '{subject} reached · resets in {duration}',
  'push.status.quotaReset': '{subject} has reset — agents can continue',
  'push.status.diskCritical': '{disk} disk is {percent}% full — agents may fail to write files',
  'push.status.memoryCritical': 'Memory is {percent}% used — agents may be stopped',
  'push.status.disk.home': 'Home',
  'push.status.disk.system': 'System',
  'push.status.quotaSubject': '{provider} {window} usage limit',
  'push.status.quotaSubjectNoWindow': '{provider} usage limit',
  'push.status.window.weekly': 'weekly',
  'push.status.window.days': '{count}-day',
  'push.status.window.hours': '{count}-hour',
  'push.status.window.minutes': '{count}-minute',
  'push.status.window.spend.daily': 'daily spend',
  'push.status.window.spend.weekly': 'weekly spend',
  'push.status.window.spend.monthly': 'monthly spend',
  'push.status.window.spend': 'spend',
  'push.enabled': 'Push notifications are now enabled!',
  'push.test': 'Test notification — Web Push is working on this device.',
  'push.generic': 'You have a new notification',
} as const;

export type PushMessageKey = keyof typeof PUSH_MESSAGES_EN;

export const PUSH_MESSAGES_ZH: Record<PushMessageKey, string> = {
  'provider.claude': 'Claude',
  'provider.codex': 'Codex',
  'provider.system': '系统',
  'provider.assistant': '助手',

  'push.prefix': '{provider}：{message}',
  'push.permission.withTool': '需要审批：工具“{toolName}”正在等待确认',
  'push.permission.generic': '需要审批：有工具正在等待你的确认',
  'push.input.required': '需要输入 — tmux 会话正在等待你的回复',
  'push.run.stopped': '运行已停止',
  'push.run.failed': '运行失败：执行过程中发生错误',
  'push.live.turnEnd': '回复已就绪 — tmux 会话已完成本轮输出',
  'push.live.turnEndError': 'tmux 会话本轮因错误结束',
  'push.completion.replyReady': '回复已就绪',
  'push.preview.question': '{provider} 提问：{text}',
  'push.preview.waiting': '{provider} 等待处理：{text}',
  'push.preview.reply': '{provider} 已完成：{text}',
  'push.preview.replyTimed': '{provider} 已完成 · 用时 {duration}：{text}',
  'push.task.inputRequired': '需要输入 — 任务正在等待你的回复',
  'push.task.turnEnd': '回复已就绪 — 任务已完成本轮输出',
  'push.task.failed': '任务因错误结束',
  'push.status.generic': '服务器状态需要关注',
  'push.status.quotaReached': '{subject}已用尽',
  'push.status.quotaReachedReset': '{subject}已用尽 · {duration} 后重置',
  'push.status.quotaReset': '{subject}已重置 — 代理可继续工作',
  'push.status.diskCritical': '{disk}已使用 {percent}% — 代理可能无法写入文件',
  'push.status.memoryCritical': '内存已使用 {percent}% — 代理可能被系统终止',
  'push.status.disk.home': '主目录磁盘',
  'push.status.disk.system': '系统磁盘',
  'push.status.quotaSubject': '{provider} {window}额度',
  'push.status.quotaSubjectNoWindow': '{provider} 额度',
  'push.status.window.weekly': '每周',
  'push.status.window.days': '{count} 天',
  'push.status.window.hours': '{count} 小时',
  'push.status.window.minutes': '{count} 分钟',
  'push.status.window.spend.daily': '每日消费',
  'push.status.window.spend.weekly': '每周消费',
  'push.status.window.spend.monthly': '每月消费',
  'push.status.window.spend': '消费',
  'push.enabled': '推送通知已开启！',
  'push.test': '测试通知 — 当前设备的网页推送工作正常。',
  'push.generic': '你有一条新通知',
};

const DICTIONARIES: Record<Locale, Record<PushMessageKey, string>> = {
  en: PUSH_MESSAGES_EN,
  zh: PUSH_MESSAGES_ZH,
};

export function coercePushLocale(locale: unknown): Locale {
  return isLocale(locale) ? locale : DEFAULT_LOCALE;
}

export function tPush(locale: Locale, key: PushMessageKey, params?: MessageParams): string {
  return formatMessage(DICTIONARIES[locale][key], locale, params);
}

export function providerPushLabel(provider: string | null | undefined, locale: Locale): string {
  if (provider === 'claude') return tPush(locale, 'provider.claude');
  if (provider === 'codex') return tPush(locale, 'provider.codex');
  if (provider === 'system') return tPush(locale, 'provider.system');
  return tPush(locale, 'provider.assistant');
}

function renderQuotaWindowName(window: StatusAlertWindowDescriptor, locale: Locale): string {
  if (window.id === 'spend_limit') {
    if (window.period === 'daily') return tPush(locale, 'push.status.window.spend.daily');
    if (window.period === 'weekly') return tPush(locale, 'push.status.window.spend.weekly');
    if (window.period === 'monthly') return tPush(locale, 'push.status.window.spend.monthly');
    return tPush(locale, 'push.status.window.spend');
  }
  const minutes = window.windowMinutes;
  if (minutes === 7 * 24 * 60) return tPush(locale, 'push.status.window.weekly');
  if (minutes != null && minutes % (24 * 60) === 0) {
    return tPush(locale, 'push.status.window.days', { count: minutes / (24 * 60) });
  }
  if (minutes != null && minutes % 60 === 0) {
    return tPush(locale, 'push.status.window.hours', { count: minutes / 60 });
  }
  if (minutes != null) {
    return tPush(locale, 'push.status.window.minutes', { count: minutes });
  }
  return '';
}

function renderQuotaSubject(
  provider: 'claude' | 'codex',
  window: StatusAlertWindowDescriptor,
  locale: Locale,
): string {
  const providerName = providerPushLabel(provider, locale);
  const windowName = renderQuotaWindowName(window, locale);
  if (!windowName) {
    return tPush(locale, 'push.status.quotaSubjectNoWindow', { provider: providerName });
  }
  return tPush(locale, 'push.status.quotaSubject', { provider: providerName, window: windowName });
}

export function renderStatusAlertMessage(alert: StatusAlertDescriptor, localeInput?: unknown): string {
  const locale = coercePushLocale(localeInput);
  switch (alert.kind) {
    case 'quota_reached': {
      const subject = renderQuotaSubject(alert.provider, alert.window, locale);
      if (alert.resetsInMs != null && alert.resetsInMs > 0) {
        return tPush(locale, 'push.status.quotaReachedReset', {
          subject,
          duration: formatDuration(alert.resetsInMs, locale),
        });
      }
      return tPush(locale, 'push.status.quotaReached', { subject });
    }
    case 'quota_reset': {
      const subject = renderQuotaSubject(alert.provider, alert.window, locale);
      return tPush(locale, 'push.status.quotaReset', { subject });
    }
    case 'disk_critical': {
      const disk = alert.diskId === 'home'
        ? tPush(locale, 'push.status.disk.home')
        : tPush(locale, 'push.status.disk.system');
      return tPush(locale, 'push.status.diskCritical', {
        disk,
        percent: Math.round(alert.usedPercent),
      });
    }
    case 'memory_critical':
      return tPush(locale, 'push.status.memoryCritical', {
        percent: Math.round(alert.usedPercent),
      });
  }
}

export function renderCompletionBody(
  template: CompletionPushTemplate,
  localeInput?: unknown,
  preview?: ReplyPreview | null,
): string {
  const locale = coercePushLocale(localeInput);
  const provider = providerPushLabel(template.provider, locale);
  if (preview) {
    return preview.durationMs
      ? tPush(locale, 'push.preview.replyTimed', { provider, text: preview.text, duration: formatDuration(preview.durationMs, locale) })
      : tPush(locale, 'push.preview.reply', { provider, text: preview.text });
  }
  const message = tPush(locale, 'push.completion.replyReady');
  return tPush(locale, 'push.prefix', { provider, message });
}

export type NotificationEventRenderInput = {
  provider?: string | null;
  kind?: string | null;
  code?: string | null;
  meta?: {
    toolName?: unknown;
    stopReason?: unknown;
    message?: unknown;
    statusAlert?: StatusAlertDescriptor;
    /** Quoted text, already masked and shortened (see notification-preview.ts). */
    preview?: unknown;
  } | null;
};

const PREVIEW_KEYS: Partial<Record<string, PushMessageKey>> = {
  'input.required': 'push.preview.question',
  'task.input_required': 'push.preview.waiting',
  'task.turn_end': 'push.preview.reply',
};

/**
 * Renders the human-facing notification body for an orchestrator event.
 * Never embeds arbitrary raw internal errors into push payloads.
 */
export function renderNotificationBody(event: NotificationEventRenderInput, localeInput?: unknown): string {
  const locale = coercePushLocale(localeInput);
  const meta = event.meta ?? {};
  let message: string;

  const text = typeof meta.preview === 'string' ? meta.preview : '';
  const previewKey = event.code ? PREVIEW_KEYS[event.code] : undefined;
  if (text && previewKey) {
    return tPush(locale, previewKey, { provider: providerPushLabel(event.provider, locale), text });
  }

  switch (event.code) {
    case 'permission.required': {
      const toolName = typeof meta.toolName === 'string' && meta.toolName.trim() ? meta.toolName.trim() : null;
      message = toolName
        ? tPush(locale, 'push.permission.withTool', { toolName })
        : tPush(locale, 'push.permission.generic');
      break;
    }
    case 'input.required':
      message = tPush(locale, 'push.input.required');
      break;
    case 'run.stopped':
      message = typeof meta.stopReason === 'string' && meta.stopReason.trim()
        ? meta.stopReason.trim()
        : tPush(locale, 'push.run.stopped');
      break;
    case 'run.failed':
      message = tPush(locale, 'push.run.failed');
      break;
    case 'live.turn_end':
      message = meta.stopReason === 'error'
        ? tPush(locale, 'push.live.turnEndError')
        : tPush(locale, 'push.live.turnEnd');
      break;
    case 'task.input_required':
      message = tPush(locale, 'push.task.inputRequired');
      break;
    case 'task.turn_end':
      message = tPush(locale, 'push.task.turnEnd');
      break;
    case 'task.failed':
      message = tPush(locale, 'push.task.failed');
      break;
    case 'agent.notification':
      message = typeof meta.message === 'string' && meta.message.trim()
        ? meta.message.trim()
        : tPush(locale, 'push.generic');
      break;
    case 'status.alert':
      if (meta.statusAlert) {
        message = renderStatusAlertMessage(meta.statusAlert, locale);
      } else if (typeof meta.message === 'string' && meta.message.trim()) {
        message = meta.message.trim();
      } else {
        message = tPush(locale, 'push.status.generic');
      }
      break;
    case 'push.enabled':
      message = tPush(locale, 'push.enabled');
      break;
    case 'push.test':
      return tPush(locale, 'push.test');
    default:
      message = tPush(locale, 'push.generic');
      break;
  }

  if (event.kind === 'status_alert') {
    return message;
  }
  const provider = providerPushLabel(event.provider, locale);
  return tPush(locale, 'push.prefix', { provider, message });
}
