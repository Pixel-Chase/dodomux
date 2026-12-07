import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { WorkspaceFilePage } from '../../shared/workspace-files';
import { useI18n } from '../i18n/useI18n';
import type { ProcessGeneration, TmuxCoordinate } from '../types/dodo';
import { apiFetch } from '../utils/dodoApi';
import { formatBytes } from '../utils/statusFormat';

import { MaterialIcon } from './MaterialIcon';

export type WorkspaceFileSource = {
  url: string;
  context: { expectedRoot: string } & ({ attachment: string } | { tmux: TmuxCoordinate; generation: ProcessGeneration });
};

export function WorkspaceFileButton({ source, onOpen, onFinish }: {
  source: WorkspaceFileSource;
  onOpen: () => void;
  onFinish: (file?: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-label={t('files.title')} title={t('files.title')} aria-haspopup="dialog" aria-expanded={open}
      onPointerDown={event => event.preventDefault()}
      onClick={() => { onOpen(); setOpen(true); }}
      className={`flex size-9 items-center justify-center rounded-full hover:bg-soft/60 active:scale-95 ${open ? 'bg-mint/20 text-mint' : 'text-body/80'}`}>
      <MaterialIcon name="folder_open" size={20} />
    </button>
    {open && <WorkspaceFileSheet source={source} onFinish={file => { setOpen(false); onFinish(file); }} />}
  </>;
}

function WorkspaceFileSheet({ source, onFinish }: {
  source: WorkspaceFileSource;
  onFinish: (file?: string) => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [directory, setDirectory] = useState('');
  const [page, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ body: string; data: WorkspaceFilePage | null }>();
  const body = JSON.stringify({ ...source.context, directory, page });
  const visible = result?.body === body ? result : undefined;
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const swipe = useRef<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    // showModal focuses the first button (close, while "up" is disabled), and iOS rings it.
    el.focus();
    return () => { el.close(); clearTimeout(hold.current); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<WorkspaceFilePage>(source.url, { method: 'POST', body, signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setResult({ body, data }); })
      .catch(() => { if (!controller.signal.aborted) setResult({ body, data: null }); });
    list.current?.scrollTo(0, 0);
    return () => controller.abort();
  }, [source.url, body, retry]);

  function cancelHold() {
    clearTimeout(hold.current);
    pointer.current = null;
  }
  function finish(file?: string) {
    if (!dialog.current?.open) return;
    cancelHold();
    dialog.current.close();
    onFinish(file);
  }
  function navigate(path: string) {
    cancelHold();
    setDirectory(path);
    setPage(0);
  }
  const navButton = 'min-h-11 rounded-lg px-3 text-sm text-body hover:bg-soft disabled:opacity-35';
  return (
    <dialog ref={dialog} data-bottom-surface="files" aria-label={t('files.title')} tabIndex={-1}
      onCancel={event => { event.preventDefault(); finish(); }}
      onClick={event => { if (event.target === dialog.current) finish(); }}
      className="fixed inset-0 m-0 h-auto max-h-none w-full max-w-none overflow-clip bg-transparent p-0 text-ink outline-hidden backdrop:bg-black/60 backdrop:backdrop-blur-[2px]">
      <section className="workspace-file-sheet pb-safe absolute inset-x-0 mx-auto flex h-[55dvh] max-w-2xl flex-col rounded-t-xl border-t border-line bg-surface shadow-2xl"
        onTouchStart={event => {
          const touch = event.touches[0];
          swipe.current = event.touches.length === 1 && (!list.current?.contains(event.target as Node) || list.current.scrollTop === 0)
            ? { x: touch.clientX, y: touch.clientY } : null;
        }}
        onTouchCancel={() => { swipe.current = null; }}
        onTouchEnd={event => {
          const start = swipe.current;
          swipe.current = null;
          const touch = event.changedTouches[0];
          if (start && touch.clientY - start.y > 64 && Math.abs(touch.clientX - start.x) < 42) finish();
        }}>
        <div className="flex touch-none justify-center pt-3 pb-1.5" aria-hidden="true"><span className="h-1 w-10 rounded-full bg-muted/60" /></div>
        <header className="flex items-center gap-2 border-b border-line/60 px-3">
          <button type="button" className={navButton} disabled={!directory} aria-label={t('files.up')}
            onClick={() => navigate(directory.split('/').slice(0, -1).join('/'))}><MaterialIcon name="arrow_back" size={19} /></button>
          <MaterialIcon name="folder_open" size={18} className="shrink-0 text-mint" />
          <h2 className="min-w-0 flex-1 truncate font-mono text-sm font-semibold" title={directory}>{directory || t('files.root')}</h2>
          <button type="button" aria-label={t('files.close')} title={t('files.close')} onClick={() => finish()}
            className="-mr-1 flex size-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-soft hover:text-ink active:bg-soft">
            <MaterialIcon name="close" size={20} />
          </button>
        </header>
        <p className="border-b border-line/50 bg-canvas/40 px-4 py-2 text-xs text-muted">{t('files.hint')}</p>
        <div ref={list} className="min-h-0 flex-1 divide-y divide-line/50 overflow-y-auto overscroll-contain px-2 py-1">
          {!visible ? <p role="status" className="p-4 text-sm text-muted">{t('common.loading')}</p>
            : !visible.data ? <p role="alert" className="p-3 text-sm text-body">{t('files.error')}
              <button type="button" className={navButton} onClick={() => { setResult(undefined); setRetry(value => value + 1); }}>{t('files.retry')}</button></p>
            : <>
              {!visible.data.entries.length && <p className="p-4 text-sm text-muted">{t('files.empty')}</p>}
              {visible.data.entries.map(entry => {
                const folder = entry.kind === 'directory';
                const path = directory ? directory + '/' + entry.name : entry.name;
                return <button key={path} type="button"
                  onClick={() => folder ? navigate(path) : finish(path)}
                  onPointerDown={event => {
                    cancelHold();
                    if (folder || event.button !== 0 || !event.isPrimary) return;
                    pointer.current = { x: event.clientX, y: event.clientY };
                    hold.current = setTimeout(() => finish(path), 500);
                  }}
                  onPointerMove={event => {
                    const start = pointer.current;
                    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) cancelHold();
                  }}
                  onPointerUp={cancelHold} onPointerCancel={cancelHold} onPointerLeave={cancelHold}
                  onContextMenu={event => event.preventDefault()}
                  className="group flex w-full touch-pan-y items-center gap-3 rounded-lg px-3 py-2.5 text-left select-none hover:bg-soft/70 active:bg-soft">
                  <span className={`grid size-9 shrink-0 place-items-center rounded-lg border text-mint ${folder ? 'border-mint/20 bg-mint/10' : 'border-line/80 bg-soft'}`}>
                    {folder ? <MaterialIcon name="folder_open" size={20} /> : <MaterialIcon name="code_blocks" size={20} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{entry.name}</span>
                    <span className="block truncate text-xs text-muted">{folder ? t('files.directory') : path + (entry.size === undefined ? '' : ' · ' + formatBytes(entry.size))}</span>
                  </span>
                  {folder && <MaterialIcon name="chevron_right" size={18} className="text-muted" />}
                </button>;
              })}
            </>}
        </div>
        {(page > 0 || visible?.data?.hasMore) && <nav className="flex justify-between border-t border-line px-3">
          <button type="button" className={navButton} disabled={!page} onClick={() => setPage(page - 1)}>{t('files.previous')}</button>
          <button type="button" className={navButton} disabled={!visible?.data?.hasMore} onClick={() => setPage(page + 1)}>{t('files.next')}</button>
        </nav>}
      </section>
    </dialog>
  );
}
