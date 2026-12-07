import { useEffect, useMemo, useRef, useState } from 'react';

import { MAX_TASK_REQUEST_BYTES, type TaskInterruptRequest, type TaskDetail, type TaskMessage, type TaskPage, type TaskPrompt, type TaskSkill, type TaskSendRequest } from '../../shared/codex-tasks';
import { AppHeader, BackButton } from '../components/AppHeader';
import { ConversationComposer } from '../components/ConversationComposer';
import { ConversationStatusDot } from '../components/ConversationStatusDot';
import { ConversationView } from '../components/ConversationView';
import { PromptCard, promptButtonTone } from '../components/PromptCard';
import { ProviderIcon } from '../components/ProviderIcon';
import { useVisualViewportHeight } from '../hooks/useVisualViewportHeight';
import { useCodexResource } from '../hooks/useCodexResource';
import { useI18n } from '../i18n/useI18n';
import type { MessageKey } from '../i18n/messages/en';
import type { SendTurnInput } from '../types/dodo';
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
    <PromptCard
      title={t(prompt.kind === 'questions' ? 'prompt.question' : `task.${prompt.kind}`)}
      icon={prompt.kind === 'questions' ? 'help' : 'warning'}
    >
      {prompt.kind === 'questions' ? (
        <>
          {prompt.questions.map((q) => (
            <fieldset key={q.id} disabled={disabled} className="space-y-2">
              <legend className="font-semibold text-ink">{q.question}</legend>
              {q.options.map((o) => (
                <button
                  type="button"
                  key={o.label}
                  aria-pressed={answers[q.id] === o.label}
                  className={`min-h-11 w-full rounded-xl px-4 py-2.5 text-left text-sm font-semibold ${answers[q.id] === o.label ? promptButtonTone.primary : promptButtonTone.neutral}`}
                  onClick={() => setAnswers({ ...answers, [q.id]: o.label })}
                >
                  {o.label}
                  {o.description && (
                    <span className="block text-xs font-normal opacity-80">{o.description}</span>
                  )}
                </button>
              ))}
              {q.freeText && (
                <textarea
                  rows={1}
                  aria-label={q.question}
                  maxLength={8000}
                  className="min-h-11 w-full resize-y rounded-xl bg-canvas px-3.5 py-3 text-sm text-ink"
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
          <pre className="max-h-64 overflow-auto font-mono text-sm wrap-anywhere whitespace-pre-wrap text-ink">
            {prompt.description}
          </pre>
          <div className="flex flex-wrap gap-2">
            {prompt.choices.map((choice) => (
              <button
                key={choice}
                className={`min-h-11 flex-1 rounded-xl px-4 text-sm font-semibold disabled:opacity-50 ${promptButtonTone[choice === 'accept' ? 'primary' : choice === 'decline' ? 'danger' : 'neutral']}`}
                disabled={disabled}
                onClick={() => onAnswer(choice)}
              >
                {t(prompt.kind === 'permissions' && choice === 'accept' ? 'task.allowTurn' : `task.${choice}`)}
              </button>
            ))}
          </div>
        </>
      )}
    </PromptCard>
  );
}

// The parent keys this control by connection and turn, and unmounts it while ineligible.
function StopTurn({
  target,
  onConfirm,
}: {
  target: TaskInterruptRequest;
  onConfirm: (target: TaskInterruptRequest) => void;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<TaskInterruptRequest | null>(null);
  if (!selected)
    return (
      <button
        type="button"
        onClick={() => setSelected(target)}
        className="rounded-full border border-danger/40 bg-danger/10 px-2.5 py-1 text-xs font-semibold text-danger"
      >
        {t('convo.stopRun')}
      </button>
    );
  return (
    <div
      role="group"
      aria-label={t('convo.stopConfirm')}
      className="flex flex-wrap items-center gap-2 rounded-xl bg-surface px-3 py-2 text-xs ring-1 ring-danger/35"
    >
      <span>{t('convo.stopConfirm')}</span>
      <button type="button" className="rounded-lg bg-soft px-2 py-1" onClick={() => setSelected(null)}>
        {t('common.cancel')}
      </button>
      <button
        type="button"
        className="rounded-lg bg-danger-strong px-2.5 py-1 font-semibold text-white"
        onClick={() => {
          setSelected(null);
          onConfirm(selected);
        }}
      >
        {t('task.confirmStop')}
      </button>
    </div>
  );
}

function actionError(err: unknown): MessageKey {
  const { code, status } = (err ?? {}) as { code?: string; status?: number };
  if (code === 'CODEX_STALE' || status === 409) return 'task.stale';
  if (code === 'CODEX_OFFLINE' || status === 503) return 'task.offline';
  if (status === 413) return 'task.requestTooLarge';
  if (code === 'SKILL_DIRECTORY_UNAVAILABLE') return 'task.skillDirectory';
  if (code === 'IMAGE_UPLOAD_FAILED') return 'task.imageUploadFailed';
  if (code === 'UNKNOWN_SKILL') return 'task.unknownSkill';
  if (code === 'TOO_MANY_IMAGES') return 'task.tooManyImages';
  if (code === 'INVALID_IMAGE_PAYLOAD') return 'task.invalidImage';
  if (code === 'INVALID_TASK_INPUT' || status === 400) return 'task.invalidInput';
  return 'task.actionError';
}

export function CodexTaskScreen({ id, back }: { id: string; back: () => void }) {
  const { t } = useI18n();
  const url = '/api/dodo/codex-tasks/' + encodeURIComponent(id);
  const { data, error, refresh } = useCodexResource<TaskDetail>(url, 2300);
  const attachment = data?.attachment;
  const [skillReload, setSkillReload] = useState(0);
  const [catalog, setCatalog] = useState<{ attachment: string; skills: TaskSkill[]; error?: MessageKey }>();
  const currentCatalog = catalog?.attachment === attachment ? catalog : undefined;
  useEffect(() => {
    if (!attachment) return;
    const controller = new AbortController();
    setCatalog(undefined);
    apiFetch<{ skills: TaskSkill[] }>(url + '/skills?' + new URLSearchParams({ attachment }), { signal: controller.signal })
      .then(({ skills }) => { if (!controller.signal.aborted) setCatalog({ attachment, skills }); })
      .catch(err => { if (!controller.signal.aborted) setCatalog({ attachment, skills: [], error: actionError(err) }); });
    return () => controller.abort();
  }, [url, attachment, data?.task.cwd, skillReload]);
  const [older, setOlder] = useState<(TaskPage & { attachment: string }) | null>(null);
  const draftTarget = useRef<Pick<TaskDetail, 'attachment' | 'activeTurnId' | 'lastStoredTurnId'> | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const height = useVisualViewportHeight();
  const olderPage = older?.attachment === data?.attachment ? older : null;
  const cursor = olderPage ? olderPage.nextCursor : data?.nextCursor;
  const messages = useMemo(() => {
    const all = new Map<string, TaskMessage>();
    for (const msg of [...(olderPage?.messages ?? []), ...(data?.messages ?? [])]) all.set(msg.id, msg);
    return Array.from(all.values());
  }, [data, olderPage]);

  function rememberTarget(detail: TaskDetail) {
    const { attachment, activeTurnId, lastStoredTurnId } = detail;
    draftTarget.current = { attachment, activeTurnId, lastStoredTurnId };
  }

  async function run(action: () => Promise<boolean>) {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setFailure(null);
    try {
      return await action();
    } catch (err) {
      setFailure(actionError(err));
      return false;
    } finally {
      await refresh();
      lock.current = false;
      setBusy(false);
    }
  }

  async function loadOlder() {
    if (!cursor || !data || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const query = new URLSearchParams({ cursor, attachment: data.attachment });
      const page = await apiFetch<TaskPage>(url + '/history?' + query);
      const all = new Map(page.messages.map((m) => [m.id, m]));
      for (const m of messages) all.set(m.id, m);
      setOlder({ ...page, messages: [...all.values()], attachment: data.attachment });
    } catch (err) {
      setFailure(actionError(err));
    } finally {
      setLoadingOlder(false);
    }
  }

  function interruptTurn(target: TaskInterruptRequest) {
    void run(async () => {
      await apiFetch<void>(url + '/interrupt', { method: 'POST', body: JSON.stringify(target) });
      return true;
    });
  }

  function sendDraft({ message: text, images, skillIds }: SendTurnInput) {
    return run(async () => {
      const target = draftTarget.current;
      const shown = target ?? data;
      if (!shown) return false;
      const payload: TaskSendRequest = {
        text, images, skillIds, attachment: shown.attachment,
        expectedTurnId: shown.activeTurnId, lastStoredTurnId: shown.lastStoredTurnId,
      };
      const body = JSON.stringify(payload);
      if (new Blob([body]).size > MAX_TASK_REQUEST_BYTES) {
        setFailure('task.requestTooLarge');
        return false;
      }
      // A desktop turn can start and finish entirely between two phone polls.
      const latest = await refresh(true);
      if (!latest) return false;
      if (latest.task.id !== id) throw Object.assign(new Error(), { status: 409 });
      if (
        !target ||
        target.attachment !== latest.attachment ||
        target.activeTurnId !== latest.activeTurnId ||
        target.lastStoredTurnId !== latest.lastStoredTurnId
      ) {
        rememberTarget(latest);
        setFailure('task.reviewDraft');
        return false;
      }
      await apiFetch<void>(url + '/messages', { method: 'POST', body });
      return true;
    });
  }

  const disabled = busy || error !== null || !data;
  return (
    <div className="flex h-dvh flex-col bg-canvas" style={height ? { height } : undefined}>
      <AppHeader
        left={
          <div className="flex min-w-0 items-center gap-2.5">
            <BackButton onClick={back} label={t('task.back')} />
            <ProviderIcon provider="codex" variant="badge" size={16} className="size-8" label="Codex" />
            <div className="flex min-w-0 items-center gap-1.5">
              {data?.task.unloaded ? (
                <span className="shrink-0 text-xs text-muted">{t('task.saved')}</span>
              ) : (
                data && <ConversationStatusDot status={data.task.status} />
              )}
              <h1 className="truncate font-display text-body-md leading-tight font-bold text-ink">
                {data?.task.title || t('task.title')}
              </h1>
            </div>
          </div>
        }
      />
      <ConversationView
        provider="codex"
        messages={messages}
        hasMore={!!cursor}
        loadingOlder={loadingOlder}
        disabled={disabled}
        onLoadOlder={loadOlder}
        showEmpty={!!data && error === null}
        pendingKey={data?.prompts.map((p) => p.token).join('/')}
        notice={
          error !== null ? (
            <p role="alert" className="text-pending">
              {t(actionError({ status: error }))}
              <button className={button} onClick={() => void refresh()}>
                {t('boot.retry')}
              </button>
            </p>
          ) : (
            !data && <p role="status">{t('common.loading')}</p>
          )
        }
        footer={
          <>
            {failure && (
              <p
                role="alert"
                className="rounded-2xl border-l-4 border-danger bg-surface p-4 text-sm text-danger"
              >
                {t(failure)}
              </p>
            )}
            {data?.interruption ? (
              <p role="status" className="px-1.5 text-xs font-medium text-muted">
                {t(data.interruption === 'interrupted' ? 'task.turnInterrupted' : 'task.stopRequested')}
              </p>
            ) : (
              data?.task.status === 'RUN' && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-1.5">
                  <p className="text-xs font-medium text-success">{t('convo.running')}</p>
                  {!disabled &&
                    !data.task.unloaded &&
                    data.task.id === id &&
                    data.activeTurnId &&
                    !data.prompts.length && (
                      <StopTurn
                        key={JSON.stringify([id, data.attachment, data.activeTurnId])}
                        target={{ attachment: data.attachment, expectedTurnId: data.activeTurnId }}
                        onConfirm={interruptTurn}
                      />
                    )}
                </div>
              )
            )}
            {currentCatalog?.error && (
              <p role="status" className="flex items-center justify-between gap-2 px-1.5 text-xs text-pending">
                {t(currentCatalog.error)}
                <button type="button" className={button} onClick={() => setSkillReload(n => n + 1)}>{t('boot.retry')}</button>
              </p>
            )}
            <ConversationComposer
              draftKey={'codex/' + id}
              agentLabel="Codex"
              inputLabel={t('convo.placeholder', { agent: 'Codex' })}
              skills={currentCatalog?.skills ?? []}
              skillsLoading={!currentCatalog}
              skillMode="structured"
              busy={busy}
              maxLength={16000}
              sendDisabled={disabled || (data?.task.status !== 'READY' && !data?.activeTurnId)}
              onDraftPresenceChange={(present) => {
                if (!present) draftTarget.current = null;
                else if (data && !error) rememberTarget(data);
              }}
              onSend={sendDraft}
            />
          </>
        }
      >
        {data?.prompts.map((prompt) => (
          <Decision
            key={prompt.token}
            prompt={prompt}
            disabled={disabled}
            onAnswer={(answer) =>
              void run(async () => {
                await apiFetch<void>(url + '/prompts/' + prompt.token, {
                  method: 'POST',
                  body: JSON.stringify({ attachment: data.attachment, answer }),
                });
                return true;
              })
            }
          />
        ))}
        {data?.task.status === 'WAIT' && !data.prompts.length && (
          <p className="text-sm text-pending">{t('task.wait')}</p>
        )}
      </ConversationView>
    </div>
  );
}
