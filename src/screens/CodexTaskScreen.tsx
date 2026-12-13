import { useEffect, useMemo, useRef, useState } from 'react';

import {
  MAX_TASK_REQUEST_BYTES,
  type CodexBuiltinCommandId,
  type TaskCommandRequest,
  type TaskCommandResponse,
  type TaskDetail,
  type TaskInterruptRequest,
  type TaskMessage,
  type TaskModelOption,
  type TaskPage,
  type TaskPrompt,
  type TaskSendRequest,
  type TaskSkill,
} from '../../shared/codex-tasks';
import { AppHeader, BackButton } from '../components/AppHeader';
import { ConversationComposer } from '../components/ConversationComposer';
import { ConversationStatusDot } from '../components/ConversationStatusDot';
import { ConversationView } from '../components/ConversationView';
import { DiagnosticMark } from '../components/DiagnosticReporting';
import { MaterialIcon } from '../components/MaterialIcon';
import { PromptCard, promptButtonTone } from '../components/PromptCard';
import { ProviderIcon } from '../components/ProviderIcon';
import { RunningBar } from '../components/RunningBar';
import { useCodexResource } from '../hooks/useCodexResource';
import { useI18n } from '../i18n/useI18n';
import type { MessageKey } from '../i18n/messages/en';
import type { DodoCommandItem, SendTurnInput } from '../types/dodo';
import { apiFetch } from '../utils/dodoApi';
import { buildCodexModelOptions } from '../utils/modelCatalog';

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
                  className={`min-h-11 w-full rounded-xl px-4 py-2.5 text-left text-sm font-semibold transition-all active:scale-99 disabled:opacity-60 ${answers[q.id] === o.label ? promptButtonTone.primary : promptButtonTone.neutral}`}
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
                  placeholder={t('prompt.answerPlaceholder')}
                  className="min-h-11 w-full resize-none rounded-xl border-0 bg-canvas px-3.5 py-3 text-sm leading-5 text-ink placeholder:text-muted focus:ring-1 focus:ring-mint focus:outline-hidden"
                  value={answers[q.id] ?? ''}
                  onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })}
                />
              )}
            </fieldset>
          ))}
          <button
            type="button"
            className="h-11 w-full rounded-xl bg-mint-strong text-sm font-semibold text-mint-on transition-all hover:bg-mint active:scale-98 disabled:opacity-50"
            disabled={disabled || prompt.questions.some((q) => !answers[q.id]?.trim())}
            onClick={() => onAnswer(answers)}
          >
            {t('prompt.submit')}
          </button>
        </>
      ) : (
        <>
          <pre className="max-h-64 overflow-auto font-mono text-sm wrap-anywhere whitespace-pre-wrap text-ink">
            {prompt.description}
          </pre>
          <div className="flex items-center gap-3 pt-1">
            {prompt.choices.map((choice) => (
              <button
                key={choice}
                type="button"
                className={`flex h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 text-sm font-semibold transition-all active:scale-95 disabled:opacity-55 ${promptButtonTone[choice === 'accept' ? 'primary' : choice === 'decline' ? 'danger' : 'neutral']}`}
                disabled={disabled}
                onClick={() => onAnswer(choice)}
              >
                <MaterialIcon name={choice === 'accept' ? 'check' : 'close'} size={18} className="shrink-0" />
                <span className="truncate">
                  {t(prompt.kind === 'permissions' && choice === 'accept' ? 'task.allowTurn' : `task.${choice}`)}
                </span>
              </button>
            ))}
          </div>
        </>
      )}
    </PromptCard>
  );
}

// Reading the task: a lasting 409 means the thread left the catalog (archived or no longer eligible).
// Transient conflicts clear on the next poll. Actions map their own errors in actionError.
function loadError(status: number): MessageKey {
  return status === 409 ? 'task.gone' : 'task.offline';
}

function actionError(err: unknown): MessageKey {
  const { code, status } = (err ?? {}) as { code?: string; status?: number };
  if (code === 'CODEX_ACTIVE_WRITER') return 'apiErr.codexActiveWriter';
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

export function CodexTaskScreen({
  id,
  back,
  onOpenTask,
}: {
  id: string;
  back: () => void;
  onOpenTask?: (nextId: string) => void;
}) {
  const { t } = useI18n();
  const url = '/api/dodo/codex-tasks/' + encodeURIComponent(id);
  const { data, error, refresh } = useCodexResource<TaskDetail>(url, 2300);
  const attachment = data?.attachment;
  const [skillReload, setSkillReload] = useState(0);
  const [catalog, setCatalog] = useState<{ attachment: string; skills: TaskSkill[]; error?: MessageKey }>();
  const [modelCatalog, setModelCatalog] = useState<{ attachment: string; models: TaskModelOption[] }>();
  const [modelOverride, setModelOverride] = useState<{ model: string; effort?: string } | null>(null);
  const [commandNotice, setCommandNotice] = useState<MessageKey | null>(null);
  const currentCatalog = catalog?.attachment === attachment ? catalog : undefined;
  const currentModelCatalog = modelCatalog?.attachment === attachment ? modelCatalog : undefined;
  useEffect(() => {
    if (!attachment) return;
    const controller = new AbortController();
    setCatalog(undefined);
    apiFetch<{ skills: TaskSkill[] }>(url + '/skills?' + new URLSearchParams({ attachment }), { signal: controller.signal })
      .then(({ skills }) => { if (!controller.signal.aborted) setCatalog({ attachment, skills }); })
      .catch(err => { if (!controller.signal.aborted) setCatalog({ attachment, skills: [], error: actionError(err) }); });
    return () => controller.abort();
  }, [url, attachment, data?.task.cwd, skillReload]);
  useEffect(() => {
    if (!attachment) return;
    const controller = new AbortController();
    setModelCatalog(undefined);
    apiFetch<{ models: TaskModelOption[] }>(url + '/models?' + new URLSearchParams({ attachment }), { signal: controller.signal })
      .then(({ models }) => { if (!controller.signal.aborted) setModelCatalog({ attachment, models }); })
      .catch(() => { if (!controller.signal.aborted) setModelCatalog({ attachment, models: [] }); });
    return () => controller.abort();
  }, [url, attachment]);
  const [older, setOlder] = useState<(TaskPage & { attachment: string }) | null>(null);
  const draftTarget = useRef<Pick<TaskDetail, 'attachment' | 'activeTurnId' | 'lastStoredTurnId'> | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const olderPage = older?.attachment === data?.attachment ? older : null;
  const cursor = olderPage ? olderPage.nextCursor : data?.nextCursor;
  const messages = useMemo(() => {
    const all = new Map<string, TaskMessage>();
    for (const msg of [...(olderPage?.messages ?? []), ...(data?.messages ?? [])]) all.set(msg.id, msg);
    return Array.from(all.values());
  }, [data, olderPage]);

  const codexModelOptions = useMemo(
    () => buildCodexModelOptions(currentModelCatalog?.models ?? [], t),
    [currentModelCatalog?.models, t],
  );
  const effectiveModel =
    modelOverride?.model
    ?? data?.task.model
    ?? codexModelOptions.find((item) => item.isDefault)?.id
    ?? null;
  const effectiveEffort =
    modelOverride?.effort
    ?? data?.task.reasoningEffort
    ?? codexModelOptions.find((item) => item.id === effectiveModel)?.defaultEffort
    ?? null;

  const builtinCommands = useMemo<DodoCommandItem[]>(
    () => [
      {
        id: 'clear',
        name: 'clear',
        description: t('task.cmd.clearDesc'),
        keywords: ['new', 'reset', 'fresh', '新建'],
        acceptsArgs: false,
      },
      {
        id: 'compact',
        name: 'compact',
        description: t('task.cmd.compactDesc'),
        keywords: ['compress', '压缩'],
        acceptsArgs: false,
      },
      {
        id: 'review',
        name: 'review',
        description: t('task.cmd.reviewDesc'),
        keywords: ['diff', '审查'],
        acceptsArgs: true,
      },
    ],
    [t],
  );

  function rememberTarget(detail: TaskDetail) {
    const { attachment, activeTurnId, lastStoredTurnId } = detail;
    draftTarget.current = { attachment, activeTurnId, lastStoredTurnId };
  }

  async function run(action: () => Promise<{ ok: boolean; skipRefresh?: boolean }>) {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setFailure(null);
    setCommandNotice(null);
    let skipRefresh = false;
    try {
      const outcome = await action();
      skipRefresh = Boolean(outcome.skipRefresh);
      return outcome.ok;
    } catch (err) {
      setFailure(actionError(err));
      return false;
    } finally {
      if (!skipRefresh) await refresh();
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
      return { ok: true };
    });
  }

  function runBuiltinCommand(cmd: DodoCommandItem, args: string) {
    return run(async () => {
      const commandId = cmd.id as CodexBuiltinCommandId;
      if (commandId === 'clear') {
        if (!data) return { ok: false };
        const reqBody: TaskCommandRequest = {
          attachment: data.attachment,
          command: 'clear',
          ...(effectiveModel ? { model: effectiveModel } : {}),
        };
        const res = await apiFetch<TaskCommandResponse>(url + '/commands', {
          method: 'POST',
          body: JSON.stringify(reqBody),
        });
        if (res.newThreadId && onOpenTask) {
          onOpenTask(res.newThreadId);
          return { ok: true, skipRefresh: true };
        }
        return { ok: true };
      }

      const target = draftTarget.current;
      const latest = await refresh(true);
      if (!latest) return { ok: false };
      if (latest.task.id !== id) throw Object.assign(new Error(), { status: 409 });
      if (latest.task.status !== 'READY' || latest.activeTurnId !== null) {
        rememberTarget(latest);
        setFailure('task.stale');
        return { ok: false };
      }
      if (
        target &&
        (target.attachment !== latest.attachment
          || target.activeTurnId !== latest.activeTurnId
          || target.lastStoredTurnId !== latest.lastStoredTurnId)
      ) {
        rememberTarget(latest);
        setFailure('task.reviewDraft');
        return { ok: false };
      }
      const reqBody: TaskCommandRequest = {
        attachment: latest.attachment,
        command: commandId,
        expectedTurnId: null,
        lastStoredTurnId: latest.lastStoredTurnId,
        ...(args ? { instructions: args } : {}),
      };
      await apiFetch<TaskCommandResponse>(url + '/commands', {
        method: 'POST',
        body: JSON.stringify(reqBody),
      });
      setCommandNotice(commandId === 'compact' ? 'task.cmd.compacted' : 'task.cmd.reviewStarted');
      return { ok: true };
    });
  }

  function sendDraft({ message: text, images, skillIds, model, effort }: SendTurnInput) {
    return run(async () => {
      const target = draftTarget.current;
      const shown = target ?? data;
      if (!shown) return { ok: false };
      const shouldSendModel =
        shown.activeTurnId === null
        && Boolean(model)
        && (Boolean(modelOverride) || model !== data?.task.model);
      const shouldSendEffort =
        shown.activeTurnId === null
        && Boolean(effort)
        && (Boolean(modelOverride) || effort !== data?.task.reasoningEffort);
      const payload: TaskSendRequest = {
        text,
        images,
        skillIds,
        attachment: shown.attachment,
        expectedTurnId: shown.activeTurnId,
        lastStoredTurnId: shown.lastStoredTurnId,
        ...(shouldSendModel && model ? { model } : {}),
        ...(shouldSendEffort && effort ? { effort } : {}),
      };
      const body = JSON.stringify(payload);
      if (new Blob([body]).size > MAX_TASK_REQUEST_BYTES) {
        setFailure('task.requestTooLarge');
        return { ok: false };
      }
      // A desktop turn can start and finish entirely between two phone polls.
      const latest = await refresh(true);
      if (!latest) return { ok: false };
      if (latest.task.id !== id) throw Object.assign(new Error(), { status: 409 });
      if (
        !target ||
        target.attachment !== latest.attachment ||
        target.activeTurnId !== latest.activeTurnId ||
        target.lastStoredTurnId !== latest.lastStoredTurnId
      ) {
        rememberTarget(latest);
        setFailure('task.reviewDraft');
        return { ok: false };
      }
      await apiFetch<void>(url + '/messages', { method: 'POST', body });
      return { ok: true };
    });
  }

  const disabled = busy || error !== null || !data;
  const stopTarget: TaskInterruptRequest | null =
    data && error === null && !data.task.unloaded && data.task.id === id && data.activeTurnId && !data.prompts.length
      ? { attachment: data.attachment, expectedTurnId: data.activeTurnId }
      : null;
  return (
    <div className="app-viewport flex flex-col bg-canvas">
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
            <DiagnosticMark />
          </div>
        }
      />
      <ConversationView
        provider="codex"
        sessionId={id}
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
              {t(loadError(error))}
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
            {commandNotice && !failure && (
              <p role="status" className="px-1.5 text-xs font-medium text-mint">
                {t(commandNotice)}
              </p>
            )}
            {data?.interruption ? (
              <p role="status" className="px-1.5 text-xs font-medium text-muted">
                {t(data.interruption === 'interrupted' ? 'task.turnInterrupted' : 'task.stopRequested')}
              </p>
            ) : (
              data?.task.status === 'RUN' && (
                // Keyed by connection and turn: a confirmation stops only the turn it was opened for.
                <RunningBar
                  key={JSON.stringify([id, data.attachment, data.activeTurnId])}
                  busy={busy}
                  messages={messages}
                  stopOptions={
                    stopTarget
                      ? [{ id: 'interrupt', label: t('task.confirmStop'), onSelect: () => interruptTurn(stopTarget) }]
                      : undefined
                  }
                />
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
              fileSource={data && !error ? {
                url: url + '/files',
                context: { attachment: data.attachment, expectedRoot: data.task.cwd },
              } : undefined}
              agentLabel="Codex"
              inputLabel={t('convo.placeholder', { agent: 'Codex' })}
              skills={currentCatalog?.skills ?? []}
              commands={builtinCommands}
              skillsLoading={!currentCatalog}
              skillMode="structured"
              busy={busy}
              maxLength={16000}
              sendDisabled={disabled || (data?.task.status !== 'READY' && !data?.activeTurnId)}
              commandSendDisabled={disabled}
              onDraftPresenceChange={(present) => {
                if (!present) draftTarget.current = null;
                else if (data && !error) rememberTarget(data);
              }}
              onSend={sendDraft}
              onCommand={runBuiltinCommand}
              modelOptions={
                codexModelOptions.length > 0
                  ? codexModelOptions
                  : data?.task.model
                    ? [{ id: data.task.model, label: data.task.model, shortLabel: data.task.model }]
                    : undefined
              }
              modelsLoading={!currentModelCatalog && Boolean(attachment)}
              selectedModel={effectiveModel}
              selectedEffort={effectiveEffort}
              modelDisabled={Boolean(data?.activeTurnId)}
              onSelectModel={(nextModel, nextEffort) => {
                setModelOverride({ model: nextModel, ...(nextEffort ? { effort: nextEffort } : {}) });
              }}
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
                return { ok: true };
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
