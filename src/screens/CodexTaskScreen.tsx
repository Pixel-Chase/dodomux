import { useLayoutEffect, useRef, useState } from 'react';

import type { TaskDetail, TaskMessage, TaskPage, TaskPrompt } from '../../shared/codex-tasks';
import { AppHeader, BackButton } from '../components/AppHeader';
import { StatusBadge } from '../components/StatusBadge';
import { TranscriptTurnView } from '../components/TranscriptTurnView';
import { useCodexResource } from '../hooks/useCodexResource';
import { useI18n } from '../i18n/useI18n';
import { loadComposerDraft, saveComposerDraft } from '../utils/composerDraftStore';
import { apiFetch } from '../utils/dodoApi';

const button = 'min-h-10 rounded-xl bg-soft px-4 py-2 text-sm font-semibold text-mint disabled:opacity-50';

function Decision({
  prompt,
  disabled,
  onAnswer,
}: {
  prompt: TaskPrompt;
  disabled: boolean;
  onAnswer: (answer: unknown) => void;
}) {
  const { t } = useI18n();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  if (prompt.kind === 'unsupported') return <p className="text-sm text-pending">{t('task.unsupported')}</p>;
  return (
    <section className="space-y-3 rounded-2xl border-l-4 border-pending bg-surface p-4">
      {prompt.kind === 'questions' ? (
        <>
          {prompt.questions.map((q) => (
            <fieldset key={q.id} disabled={disabled} className="space-y-2">
              <legend className="font-semibold text-ink">{q.question}</legend>
              {q.options.map((o) => (
                <label key={o.label} className="flex items-baseline gap-2 text-sm text-body">
                  <input
                    type="radio"
                    name={prompt.token + q.id}
                    checked={answers[q.id] === o.label}
                    onChange={() => setAnswers({ ...answers, [q.id]: o.label })}
                  />
                  <span>
                    {o.label} {o.description}
                  </span>
                </label>
              ))}
              {q.freeText && (
                <input
                  aria-label={q.question}
                  maxLength={8000}
                  className="w-full rounded-xl bg-canvas p-2 text-ink"
                  value={answers[q.id] ?? ''}
                  onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })}
                />
              )}
            </fieldset>
          ))}
          <button
            className={button}
            disabled={disabled || prompt.questions.some((q) => !answers[q.id]?.trim())}
            onClick={() => onAnswer(answers)}
          >
            {t('common.send')}
          </button>
        </>
      ) : (
        <>
          <h2 className="font-semibold text-pending">{t(`task.${prompt.kind}`)}</h2>
          <pre className="max-h-64 overflow-auto font-mono text-sm wrap-anywhere whitespace-pre-wrap text-ink">
            {prompt.description}
          </pre>
          <div className="flex flex-wrap gap-2">
            {prompt.choices.map((choice) => (
              <button key={choice} className={button} disabled={disabled} onClick={() => onAnswer(choice)}>
                {t(prompt.kind === 'permissions' && choice === 'accept' ? 'task.allowTurn' : `task.${choice}`)}
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

export function CodexTaskScreen({ id, back }: { id: string; back: () => void }) {
  const { t } = useI18n();
  const url = '/api/dodo/codex-tasks/' + encodeURIComponent(id);
  const { data, error, refresh } = useCodexResource<TaskDetail>(url, 2300);
  const [older, setOlder] = useState<(TaskPage & { attachment: string }) | null>(null);
  const [draft, setDraft] = useState(() => loadComposerDraft('codex/' + id).draft);
  const draftTarget = useRef<Pick<TaskDetail, 'attachment' | 'activeTurnId' | 'lastStoredTurnId'> | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [failure, setFailure] = useState<'task.actionError' | 'task.reviewDraft' | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const previousHeight = useRef(0);
  const olderPage = older?.attachment === data?.attachment ? older : null;
  const cursor = olderPage ? olderPage.nextCursor : data?.nextCursor;
  const messages = new Map<string, TaskMessage>();
  for (const msg of [...(olderPage?.messages ?? []), ...(data?.messages ?? [])]) messages.set(msg.id, msg);
  useLayoutEffect(() => {
    if (scroll.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [data]);
  useLayoutEffect(() => {
    if (scroll.current && previousHeight.current) {
      scroll.current.scrollTop += scroll.current.scrollHeight - previousHeight.current;
      previousHeight.current = 0;
    }
  }, [older]);
  const updateDraft = (value: string) => {
    if (!value.trim()) draftTarget.current = null;
    else if (!draftTarget.current && data) {
      const { attachment, activeTurnId, lastStoredTurnId } = data;
      draftTarget.current = { attachment, activeTurnId, lastStoredTurnId };
    }
    setDraft(value);
    saveComposerDraft('codex/' + id, { draft: value, selectedSkills: [] });
  };
  async function run(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await action();
    } catch {
      setFailure('task.actionError');
    } finally {
      await refresh();
      lock.current = false;
      setBusy(false);
    }
  }
  function submit(path: string, payload: object) {
    return apiFetch<void>(url + path, {
      method: 'POST',
      body: JSON.stringify({ attachment: data?.attachment, ...payload }),
    });
  }
  const disabled = busy || !!error || !data;
  const canSend = !disabled && !!draft.trim() && (data?.task.status === 'READY' || !!data?.activeTurnId);
  async function loadOlder() {
    if (!cursor || !data) return;
    const query = new URLSearchParams({ cursor, attachment: data.attachment });
    const page = await apiFetch<TaskPage>(url + '/history?' + query);
    follow.current = false;
    previousHeight.current = scroll.current?.scrollHeight ?? 0;
    const all = new Map(page.messages.map((m) => [m.id, m]));
    for (const [id, message] of messages) all.set(id, message);
    setOlder({ ...page, messages: Array.from(all.values()), attachment: data.attachment });
  }
  async function sendDraft() {
    if (!data) return;
    const target = draftTarget.current;
    const { attachment, activeTurnId, lastStoredTurnId } = data;
    if (target && (target.attachment !== attachment || target.activeTurnId !== activeTurnId ||
        target.lastStoredTurnId !== lastStoredTurnId)) {
      draftTarget.current = { attachment, activeTurnId, lastStoredTurnId };
      setFailure('task.reviewDraft');
      return;
    }
    await submit('/messages', { text: draft, expectedTurnId: activeTurnId, lastStoredTurnId });
    updateDraft('');
    follow.current = true;
  }
  return (
    <div className="flex h-dvh flex-col bg-canvas">
      <AppHeader
        compact
        left={
          <div className="flex min-w-0 items-center gap-3">
            <BackButton onClick={back} label={t('task.back')} />
            <h1 className="truncate font-semibold text-ink">{data?.task.title || t('task.title')}</h1>
          </div>
        }
        right={data?.task.unloaded ? <span className="text-sm text-muted">{t('task.saved')}</span>
          : data && <StatusBadge status={data.task.status} />}
      />
      <div
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
        }}
        className="mx-auto w-full max-w-md flex-1 space-y-4 overflow-y-auto px-4 py-4 md:max-w-2xl"
      >
        {error ? (
          <p role="alert" className="text-pending">
            {t(error === 409 ? 'task.gone' : 'task.offline')}{' '}
            <button className={button} onClick={() => void refresh()}>
              {t('boot.retry')}
            </button>
          </p>
        ) : (
          !data && <p role="status">{t('common.loading')}</p>
        )}
        {cursor && data && (
          <button className={button} disabled={disabled} onClick={() => void run(loadOlder)}>
            {t('convo.loadEarlier')}
          </button>
        )}
        {[...messages.values()].map((m) => (
          <TranscriptTurnView key={m.id} turn={m} provider="codex" />
        ))}
        {data?.prompts.map((prompt) => (
          <Decision
            key={prompt.token}
            prompt={prompt}
            disabled={disabled}
            onAnswer={(answer) => void run(() => submit('/prompts/' + prompt.token, { answer }))}
          />
        ))}
        {data?.task.status === 'WAIT' && !data.prompts.length && (
          <p className="text-sm text-pending">{t('task.wait')}</p>
        )}
      </div>
      <form
        className="pb-safe mx-auto w-full max-w-md space-y-2 px-4 pt-2 md:max-w-2xl"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSend) void run(sendDraft);
        }}
      >
        {failure && (
          <p role="alert" className="text-sm text-pending">
            {t(failure)}
          </p>
        )}
        <div className="mb-2 flex items-end gap-2">
          <textarea
            aria-label={t('convo.placeholder', { agent: 'Codex' })}
            rows={2}
            placeholder={t('convo.placeholder', { agent: 'Codex' })}
            disabled={busy}
            maxLength={16000}
            className="min-w-0 flex-1 rounded-2xl bg-surface px-4 py-2 text-ink"
            value={draft}
            onChange={(e) => updateDraft(e.target.value)}
          />
          <button className={button} disabled={!canSend}>
            {t('common.send')}
          </button>
        </div>
      </form>
    </div>
  );
}
