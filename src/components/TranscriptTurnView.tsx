import React, { useState } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { Locale } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import type { ProviderKind, TranscriptTurn } from '../types/dodo';
import { extractLeadingSkillTokens } from '../utils/composerInput';
import { codexImageUrl } from '../utils/toolImage';

import { AskTurn } from './AskQuestions';
import { MaterialIcon } from './MaterialIcon';
import { ProviderIcon } from './ProviderIcon';
import { ReplyImage, ToolImages, UserMessageImages } from './ToolImages';

/**
 * Renders one transcript turn for a phone screen: user bubbles, Markdown
 * assistant replies, folded thinking, and one compact borderless card per tool call.
 * Raw HTML in agent output is never rendered (react-markdown default).
 */

function formatTime(timestamp: string, locale: Locale): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en', { hour: '2-digit', minute: '2-digit' });
}

function textOf(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

const Truncated: React.FC = () => {
  const { t } = useI18n();
  return <p className="mt-2 text-xs text-muted italic">{t('turn.trimmed')}</p>;
};

const CodeBlock: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const code = React.isValidElement<{ className?: string }>(children) ? children : null;
  const language = /language-([\w-]+)/.exec(code?.props.className ?? '')?.[1] ?? 'code';

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(textOf(children).replace(/\n$/, ''));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can be refused; nothing else to do.
    }
  };

  return (
    <div className="not-prose my-3.5 overflow-hidden rounded-2xl bg-surface-deep">
      <div className="flex items-center justify-between gap-2 bg-surface/60 px-4 py-2">
        <span className="font-mono text-xs text-muted">{language}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-mint"
        >
          <MaterialIcon name="content_copy" size={14} />
          <span>{copied ? t('turn.copied') : t('turn.copy')}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[12.5px] leading-relaxed text-ink">{children}</pre>
    </div>
  );
};

const markdownComponents: Components = {
  a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  img: ({ src, alt, title }) => typeof src === 'string' && /^https?:\/\//i.test(src)
    ? <img src={src} alt={alt} title={title} />
    : <ReplyImage key={String(src)} src={typeof src === 'string' ? src : ''} alt={alt} />,
};

const MarkdownBody: React.FC<{ text: string; threadId?: string; itemId: string }> = ({ text, threadId, itemId }) => (
  <div className="prose-dodo prose prose-sm max-w-none text-[15px] leading-relaxed wrap-break-word prose-headings:font-display prose-headings:text-ink prose-p:text-body prose-a:text-mint prose-strong:text-ink prose-code:rounded-md prose-code:bg-surface prose-code:px-1.5 prose-code:py-0.5 prose-code:font-mono prose-code:text-caption prose-code:text-mint prose-code:before:content-none prose-code:after:content-none">
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={markdownComponents}
      urlTransform={(url, key, node) => {
        if (key !== 'src' || node.tagName !== 'img' || /^https?:\/\//i.test(url)) return defaultUrlTransform(url);
        const offset = node.position?.start.offset;
        return threadId && offset !== undefined && url && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)
          ? codexImageUrl(threadId, itemId, 'markdown', offset) : '';
      }}
    >
      {text}
    </ReactMarkdown>
  </div>
);

const ThinkingTurn: React.FC<{ turn: TranscriptTurn }> = ({ turn }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-8 items-center gap-1.5 text-xs font-medium text-muted transition-colors hover:text-ink"
      >
        <MaterialIcon
          name="expand_more"
          size={15}
          className={`transition-transform duration-200 ${open ? 'rotate-180' : '-rotate-90'}`}
        />
        <MaterialIcon name="psychology" size={15} />
        <span>{t('turn.thinking')}</span>
      </button>
      {open && (
        <p className="mt-1.5 ml-4 border-l-2 border-line/60 pl-3 text-xs leading-relaxed wrap-break-word whitespace-pre-wrap text-muted italic">
          {turn.content}
        </p>
      )}
    </div>
  );
};

const ToolTurn: React.FC<{ turn: TranscriptTurn; provider: ProviderKind; sessionId?: string }> = ({
  turn,
  provider,
  sessionId,
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const result = turn.toolResult ?? null;
  const statusIcon = !result ? (
    <MaterialIcon name="progress_activity" size={18} className="shrink-0 animate-spin text-pending" label={t('turn.running')} />
  ) : result.isError ? (
    <MaterialIcon name="cancel" size={18} className="shrink-0 text-danger" label={t('turn.failed')} />
  ) : (
    <MaterialIcon name="check_circle" size={18} className="shrink-0 text-success" label={t('turn.done')} />
  );

  const label = turn.toolSummary ? `${turn.toolName} · ${turn.toolSummary}` : turn.toolName;

  return (
    <div className="overflow-hidden rounded-2xl bg-surface/70">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-soft/50"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {statusIcon}
          <span className="truncate text-caption font-medium text-ink">{label}</span>
        </div>
        <MaterialIcon
          name="expand_more"
          size={18}
          className={`shrink-0 text-muted transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {(!sessionId || !turn.toolImages?.length) && !!turn.imageCount && <ImageCount count={turn.imageCount} />}
      {sessionId && turn.toolId && turn.toolImages && turn.toolImages.length > 0 && (
        <ToolImages provider={provider} sessionId={sessionId} toolId={turn.toolId} images={turn.toolImages} />
      )}
      {open && (
        <div className="space-y-2 px-4 pt-1 pb-3.5 font-mono text-xs text-muted">
          {turn.toolInput && (
            <section>
              <h4 className="mb-1 font-sans text-[11px] font-semibold text-muted uppercase">{t('turn.input')}</h4>
              <pre className="max-h-64 overflow-auto leading-relaxed wrap-break-word whitespace-pre-wrap text-body">
                {turn.toolInput}
              </pre>
            </section>
          )}
          {result && (
            <section>
              <h4 className="mb-1 font-sans text-[11px] font-semibold text-muted uppercase">
                {result.isError ? t('turn.error') : t('turn.output')}
              </h4>
              <pre
                className={`max-h-64 overflow-auto leading-relaxed wrap-break-word whitespace-pre-wrap ${
                  result.isError ? 'text-danger' : 'text-body'
                }`}
              >
                {result.content || t('turn.noOutput')}
              </pre>
            </section>
          )}
          {(turn.truncated || result?.truncated) && <Truncated />}
        </div>
      )}
    </div>
  );
};

export const TranscriptTurnView: React.FC<{
  turn: TranscriptTurn;
  provider: ProviderKind;
  /** The phone session id; tool images load only when it is given. */
  sessionId?: string;
}> = ({ turn, provider, sessionId }) => {
  const { locale } = useI18n();
  if (turn.kind === 'thinking') return <ThinkingTurn turn={turn} />;
  if (turn.kind === 'tool' && turn.askQuestions) return <AskTurn questions={turn.askQuestions} result={turn.toolResult} />;
  if (turn.kind === 'tool') return <ToolTurn turn={turn} provider={provider} sessionId={sessionId} />;
  if (turn.kind === 'notice') return <NoticeTurn turn={turn} />;
  if (turn.kind === 'error') {
    return (
      <div role="note" className="flex items-start gap-2 rounded-2xl border-l-4 border-danger bg-surface p-4 text-sm text-danger">
        <MaterialIcon name="warning" size={18} className="mt-0.5 shrink-0" />
        <p className="wrap-break-word whitespace-pre-wrap">{turn.content}</p>
      </div>
    );
  }

  const isUser = turn.role === 'user';
  const time = formatTime(turn.timestamp, locale);

  if (isUser) {
    const { badges, body } = extractLeadingSkillTokens(turn.content, turn.commandName);
    const hasRenderableUserImages = Boolean(sessionId && turn.userImages && turn.userImages.length > 0);
    return (
      <article className="flex justify-end">
        <div className="max-w-[82%] space-y-2 rounded-2xl rounded-tr-sm bg-soft px-4 py-3">
          {badges.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {badges.map((badge) => (
                <span
                  key={badge}
                  className="inline-flex items-center rounded-full bg-canvas/80 px-2.5 py-0.5 font-mono text-xs font-semibold text-mint ring-1 ring-mint/35"
                >
                  {badge}
                </span>
              ))}
            </div>
          )}
          {body && (
            <p className="text-[15px] leading-relaxed wrap-break-word whitespace-pre-wrap text-ink">{body}</p>
          )}
          {hasRenderableUserImages && sessionId && turn.userImages ? (
            <UserMessageImages provider={provider} sessionId={sessionId} messageId={turn.id} images={turn.userImages} />
          ) : turn.imageCount ? (
            <ImageCount count={turn.imageCount} />
          ) : null}
          {turn.truncated && <Truncated />}
          {time && <p className="mt-1 text-right text-[11px] text-muted tabular-nums">{time}</p>}
        </div>
      </article>
    );
  }

  return <AssistantTurn turn={turn} provider={provider} time={time} sessionId={sessionId} />;
};

const NOTICE_STYLES = {
  completed: { label: 'turn.task.completed', icon: 'check_circle', tone: 'text-success' },
  failed: { label: 'turn.task.failed', icon: 'cancel', tone: 'text-danger' },
  killed: { label: 'turn.task.killed', icon: 'cancel', tone: 'text-muted' },
  other: { label: 'turn.task.other', icon: 'info', tone: 'text-muted' },
} as const;

/** A background task the agent started has ended: a quiet line, not a message from the user. */
const NoticeTurn: React.FC<{ turn: TranscriptTurn }> = ({ turn }) => {
  const { t, locale } = useI18n();
  const status = turn.noticeStatus;
  const style = status === 'completed' || status === 'failed' || status === 'killed'
    ? NOTICE_STYLES[status]
    : NOTICE_STYLES.other;
  const time = formatTime(turn.timestamp, locale);
  return (
    <div role="note" className="flex items-start gap-2 rounded-xl bg-surface/60 px-3 py-2 text-xs">
      <MaterialIcon name={style.icon} size={16} className={`mt-px shrink-0 ${style.tone}`} />
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-1.5 font-medium text-body">
          <span>{t(style.label)}</span>
          {time && <span className="text-[11px] font-normal text-muted tabular-nums">{time}</span>}
        </p>
        {turn.content && <p className="mt-0.5 line-clamp-2 wrap-break-word text-muted">{turn.content}</p>}
      </div>
    </div>
  );
};

const AssistantTurn: React.FC<{
  turn: TranscriptTurn;
  provider: ProviderKind;
  time: string;
  sessionId?: string;
}> = ({ turn, provider, time, sessionId }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const copyReply = async () => {
    try {
      await navigator.clipboard.writeText(turn.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can be refused; nothing else to do.
    }
  };

  return (
    <article className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <ProviderIcon provider={provider} size={16} />
          <span className="text-xs font-semibold text-mint">{t(`agent.${provider}`)}</span>
          {time && <span className="text-[11px] text-muted tabular-nums">{time}</span>}
        </div>
        {turn.content.trim().length > 0 && (
          <button
            type="button"
            onClick={() => void copyReply()}
            aria-label={t('turn.copyFull')}
            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface hover:text-mint"
          >
            <MaterialIcon name="content_copy" size={13} />
            <span>{copied ? t('turn.copied') : t('turn.copy')}</span>
          </button>
        )}
      </div>
      <div className="space-y-3.5">
        <MarkdownBody text={turn.content} threadId={provider === 'codex' ? sessionId : undefined} itemId={turn.id} />
        {turn.imageCount ? <ImageCount count={turn.imageCount} /> : null}
        {turn.truncated && <Truncated />}
      </div>
    </article>
  );
};

export const ToolGroupView: React.FC<{
  turns: readonly TranscriptTurn[];
  provider: ProviderKind;
  sessionId?: string;
}> = ({ turns, provider, sessionId }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const previewNames = turns
    .slice(0, 3)
    .map((item) => item.toolName)
    .filter(Boolean)
    .join(', ');

  return (
    <div className="overflow-hidden rounded-2xl bg-surface/65 ring-1 ring-line/35">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-soft/45"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <MaterialIcon name="check_circle" size={18} className="shrink-0 text-success" />
          <div className="min-w-0">
            <p className="truncate text-caption font-medium text-ink">
              {t('turn.toolGroup', { count: turns.length })}
            </p>
            {previewNames && !expanded && (
              <p className="truncate font-mono text-[11px] text-muted">
                {previewNames}
                {turns.length > 3 ? ` +${turns.length - 3}` : ''}
              </p>
            )}
          </div>
        </div>
        <MaterialIcon
          name="expand_more"
          size={18}
          className={`shrink-0 text-muted transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
        />
      </button>
      {expanded && (
        <div className="space-y-2.5 border-t border-line/30 p-2.5">
          {turns.map((turn) => (
            <TranscriptTurnView key={turn.id} turn={turn} provider={provider} sessionId={sessionId} />
          ))}
        </div>
      )}
    </div>
  );
};

const ImageCount: React.FC<{ count: number }> = ({ count }) => {
  const { t } = useI18n();
  return (
    <p className="mt-1.5 flex items-center gap-1 text-xs text-muted">
      <MaterialIcon name="image" size={14} />
      {t('turn.images', { count })}
    </p>
  );
};
