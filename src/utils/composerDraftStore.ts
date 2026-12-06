import type { DodoSkillItem } from '../types/dodo';

import type { DraftImageAttachment } from './imageUpload';

const STORAGE_PREFIX = 'dodomux.composerDraft.v1:';

export type StoredComposerDraft = {
  draft: string;
  selectedSkills: DodoSkillItem[];
};

// Staged image attachments stay in memory per session so switching between
// Chat and Terminal (or hopping between sessions) never drops them, without
// bloating sessionStorage with base64 blobs.
const stagedImagesBySession = new Map<string, DraftImageAttachment[]>();

export function loadComposerDraft(sessionId: string): StoredComposerDraft {
  try {
    const raw = window.sessionStorage.getItem(`${STORAGE_PREFIX}${sessionId}`);
    if (!raw) return { draft: '', selectedSkills: [] };
    const parsed = JSON.parse(raw) as Partial<StoredComposerDraft>;
    return {
      draft: typeof parsed.draft === 'string' ? parsed.draft : '',
      selectedSkills: Array.isArray(parsed.selectedSkills) ? parsed.selectedSkills : [],
    };
  } catch {
    return { draft: '', selectedSkills: [] };
  }
}

export function saveComposerDraft(sessionId: string, value: StoredComposerDraft): void {
  try {
    if (!value.draft && value.selectedSkills.length === 0) {
      window.sessionStorage.removeItem(`${STORAGE_PREFIX}${sessionId}`);
      return;
    }
    window.sessionStorage.setItem(`${STORAGE_PREFIX}${sessionId}`, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function loadStagedImages(sessionId: string): DraftImageAttachment[] {
  return stagedImagesBySession.get(sessionId) ?? [];
}

export function saveStagedImages(sessionId: string, images: DraftImageAttachment[]): void {
  if (images.length === 0) {
    stagedImagesBySession.delete(sessionId);
  } else {
    stagedImagesBySession.set(sessionId, images);
  }
}

export function clearComposerDraft(sessionId: string): void {
  stagedImagesBySession.delete(sessionId);
  try {
    window.sessionStorage.removeItem(`${STORAGE_PREFIX}${sessionId}`);
  } catch {
    // Ignore storage errors.
  }
}

/** Clears every stored draft and staged attachment on sign-out. */
export function clearAllComposerDrafts(): void {
  stagedImagesBySession.clear();
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (key?.startsWith(STORAGE_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}
