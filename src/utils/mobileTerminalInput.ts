/**
 * Typing into the live terminal on touch devices.
 *
 * xterm.js loses much of what a phone keyboard types. It ignores an `input`
 * event that follows a keydown it could not map (iOS reports keyCode 229 or 0
 * for IME punctuation, spaces and symbols such as `/`), and it reads only
 * `insertText`, not text committed from a composition. On touch devices
 * DodoMux handles the helper textarea itself: text is read from the field once
 * each edit settles (after a composition ends), and only named keys such as
 * Enter, Backspace or the arrows are mapped from keydown.
 */

export type MobileKeydown = {
  key: string;
  keyCode: number;
  isComposing?: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  preventDefault(): void;
};

export type MobileInputEvent = {
  inputType?: string;
  isComposing?: boolean;
  preventDefault?(): void;
};

export type MobileTerminalInput = {
  keydown(event: MobileKeydown): void;
  beforeinput(event: MobileInputEvent): void;
  input(event: MobileInputEvent): void;
  compositionstart(): void;
  compositionend(): void;
  dispose(): void;
};

type Schedule = (run: () => void) => () => void;

const defaultSchedule: Schedule = (run) => {
  const timer = setTimeout(run, 0);
  return () => clearTimeout(timer);
};

const ESC = '\u001b';
const BACKSPACE = '\u007f';

function arrow(letter: string, applicationCursorKeys: boolean): string {
  return `${ESC}${applicationCursorKeys ? 'O' : '['}${letter}`;
}

/** The bytes a terminal sends for a named key, or null when the key types text. */
export function namedKeySequence(event: MobileKeydown, applicationCursorKeys: boolean): string | null {
  if (event.ctrlKey && !event.altKey && !event.metaKey) {
    const key = event.key;
    if (/^[a-zA-Z]$/.test(key)) return String.fromCharCode(key.toUpperCase().charCodeAt(0) - 64);
    if (key === '[') return ESC;
    if (key === ' ' || key === '@') return '\u0000';
    if (key === '\\') return '\u001c';
    if (key === ']') return '\u001d';
  }
  switch (event.key) {
    case 'Enter': return '\r';
    case 'Backspace': return BACKSPACE;
    case 'Tab': return event.shiftKey ? `${ESC}[Z` : '\t';
    case 'Escape': return ESC;
    case 'ArrowUp': return arrow('A', applicationCursorKeys);
    case 'ArrowDown': return arrow('B', applicationCursorKeys);
    case 'ArrowRight': return arrow('C', applicationCursorKeys);
    case 'ArrowLeft': return arrow('D', applicationCursorKeys);
    case 'Home': return arrow('H', applicationCursorKeys);
    case 'End': return arrow('F', applicationCursorKeys);
    case 'Insert': return `${ESC}[2~`;
    case 'Delete': return `${ESC}[3~`;
    case 'PageUp': return `${ESC}[5~`;
    case 'PageDown': return `${ESC}[6~`;
    default: return null;
  }
}

export function createMobileTerminalInput(options: {
  /** The field the keyboard types into (xterm's helper textarea). */
  field: { value: string };
  send: (data: string) => void;
  applicationCursorKeys: () => boolean;
  schedule?: Schedule;
}): MobileTerminalInput {
  const { field, send } = options;
  const schedule = options.schedule ?? defaultSchedule;
  let composing = false;
  let cancelScheduled: (() => void) | null = null;

  const cancelFlush = () => {
    cancelScheduled?.();
    cancelScheduled = null;
  };

  // Everything typed since the last flush, as the terminal expects it.
  const flush = () => {
    cancelFlush();
    const value = field.value;
    if (!value) return;
    field.value = '';
    send(value.replace(/\r?\n/g, '\r'));
  };

  return {
    keydown(event) {
      // The keyboard is composing (pinyin, kana, …): its text arrives on commit.
      if (composing || event.isComposing || event.keyCode === 229) return;
      // OS and browser shortcuts (copy, paste, …) keep working.
      if (event.metaKey) return;
      const sequence = namedKeySequence(event, options.applicationCursorKeys());
      if (sequence === null) return;
      event.preventDefault();
      flush();
      send(sequence);
    },
    beforeinput(event) {
      if (composing || event.isComposing) return;
      // Keyboards that send no usable keydown for these still edit the field;
      // an empty field would swallow the deletion, so map them here.
      if (event.inputType === 'deleteContentBackward') {
        event.preventDefault?.();
        flush();
        send(BACKSPACE);
      } else if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') {
        event.preventDefault?.();
        flush();
        send('\r');
      }
    },
    input(event) {
      if (composing || event.isComposing) return;
      flush();
    },
    compositionstart() {
      composing = true;
      cancelFlush();
    },
    compositionend() {
      composing = false;
      // Engines differ on whether the committing `input` comes before or after
      // `compositionend`; read the field once both have run.
      cancelFlush();
      cancelScheduled = schedule(flush);
    },
    dispose() {
      cancelFlush();
    },
  };
}

/** Coarse pointers (phones, tablets) type through an on-screen keyboard. */
export function prefersMobileTerminalInput(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.matchMedia?.('(pointer: coarse)').matches) || navigator.maxTouchPoints > 0;
}

/**
 * Takes the helper textarea's typing away from xterm (capture listeners on an
 * ancestor run before xterm's own) and sends it through `send`.
 */
export function attachMobileTerminalInput(
  host: HTMLElement,
  textarea: HTMLTextAreaElement,
  send: (data: string) => void,
  applicationCursorKeys: () => boolean,
): () => void {
  const input = createMobileTerminalInput({ field: textarea, send, applicationCursorKeys });
  const own = <E extends Event>(handle: (event: E) => void) => (event: Event) => {
    if (event.target !== textarea) return;
    event.stopPropagation();
    handle(event as E);
  };
  const listeners: Array<[string, (event: Event) => void]> = [
    ['keydown', own<KeyboardEvent>((event) => input.keydown(event))],
    ['keypress', own<KeyboardEvent>(() => undefined)],
    ['beforeinput', own<InputEvent>((event) => input.beforeinput(event))],
    ['input', own<InputEvent>((event) => input.input(event))],
    ['compositionstart', own<CompositionEvent>(() => input.compositionstart())],
    ['compositionupdate', own<CompositionEvent>(() => undefined)],
    ['compositionend', own<CompositionEvent>(() => input.compositionend())],
  ];
  for (const [type, listener] of listeners) host.addEventListener(type, listener, true);
  return () => {
    for (const [type, listener] of listeners) host.removeEventListener(type, listener, true);
    input.dispose();
  };
}
