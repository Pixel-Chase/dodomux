import test from 'node:test';
import assert from 'node:assert/strict';

import { createMobileTerminalInput, type MobileKeydown } from './mobileTerminalInput';

function harness(applicationCursorKeys = false) {
  const field = { value: '' };
  const sent: string[] = [];
  const pending: Array<() => void> = [];
  const input = createMobileTerminalInput({
    field,
    send: (data) => sent.push(data),
    applicationCursorKeys: () => applicationCursorKeys,
    schedule: (run) => {
      pending.push(run);
      return () => {
        const index = pending.indexOf(run);
        if (index >= 0) pending.splice(index, 1);
      };
    },
  });
  const runScheduled = () => pending.splice(0).forEach((run) => run());
  return { field, sent, input, runScheduled };
}

function key(init: Partial<MobileKeydown> & { key: string }): MobileKeydown & { prevented: boolean } {
  const event = {
    keyCode: 0,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    prevented: false,
    preventDefault() { event.prevented = true; },
    ...init,
  };
  return event;
}

/** The keyboard edits the field, then reports it with `input`. */
function type(h: ReturnType<typeof harness>, text: string, inputType = 'insertText', isComposing = false) {
  h.field.value += text;
  h.input.input({ inputType, isComposing });
}

test('a symbol whose keydown xterm cannot map, such as iOS "/", is sent once', () => {
  const h = harness();
  const down = key({ key: '/', keyCode: 0 });
  h.input.keydown(down);
  assert.equal(down.prevented, false, 'the keyboard still types it into the field');
  type(h, '/');
  assert.deepEqual(h.sent, ['/']);
  assert.equal(h.field.value, '');
});

test('IME punctuation and spaces after a 229 keydown are sent', () => {
  const h = harness();
  for (const text of ['，', ' ', '。']) {
    h.input.keydown(key({ key: 'Unidentified', keyCode: 229 }));
    type(h, text);
  }
  assert.deepEqual(h.sent, ['，', ' ', '。']);
});

test('a pinyin composition is sent once, when it is committed', () => {
  for (const commitOrder of ['input-then-end', 'end-then-input'] as const) {
    const h = harness();
    h.input.compositionstart();
    for (const step of ['n', 'ni', 'ni h', 'ni ha', 'ni hao']) {
      h.input.keydown(key({ key: 'Unidentified', keyCode: 229, isComposing: true }));
      h.field.value = step;
      h.input.input({ inputType: 'insertCompositionText', isComposing: true });
    }
    assert.deepEqual(h.sent, [], 'nothing is sent while composing');
    if (commitOrder === 'input-then-end') {
      h.field.value = '你好';
      h.input.input({ inputType: 'insertFromComposition', isComposing: true });
      h.input.compositionend();
    } else {
      h.input.compositionend();
      h.field.value = '你好';
      h.input.input({ inputType: 'insertText' });
    }
    h.runScheduled();
    assert.deepEqual(h.sent, ['你好'], commitOrder);
    assert.equal(h.field.value, '');
  }
});

test('named keys are mapped from keydown and keep the field untouched', () => {
  const h = harness();
  const cases: Array<[Partial<MobileKeydown> & { key: string }, string]> = [
    [{ key: 'Enter', keyCode: 13 }, '\r'],
    [{ key: 'Backspace', keyCode: 8 }, '\u007f'],
    [{ key: 'Tab', keyCode: 9 }, '\t'],
    [{ key: 'Tab', keyCode: 9, shiftKey: true }, '\u001b[Z'],
    [{ key: 'Escape', keyCode: 27 }, '\u001b'],
    [{ key: 'ArrowUp', keyCode: 38 }, '\u001b[A'],
    [{ key: 'c', keyCode: 67, ctrlKey: true }, '\u0003'],
    [{ key: '[', keyCode: 219, ctrlKey: true }, '\u001b'],
  ];
  for (const [init, expected] of cases) {
    const down = key(init);
    h.input.keydown(down);
    assert.equal(down.prevented, true, init.key);
    assert.equal(h.sent.pop(), expected, init.key);
  }
});

test('arrows follow application cursor mode', () => {
  const h = harness(true);
  h.input.keydown(key({ key: 'ArrowDown', keyCode: 40 }));
  assert.deepEqual(h.sent, ['\u001bOB']);
});

test('printable keys, command shortcuts and composing keys are left to the keyboard', () => {
  const h = harness();
  for (const init of [
    { key: 'a', keyCode: 65 },
    { key: 'v', keyCode: 86, metaKey: true },
    { key: 'Enter', keyCode: 229 },
    { key: 'Backspace', keyCode: 8, isComposing: true },
  ]) {
    const down = key(init);
    h.input.keydown(down);
    assert.equal(down.prevented, false, init.key);
  }
  assert.deepEqual(h.sent, []);
});

test('deletion and line breaks reported only as input types are still sent', () => {
  const h = harness();
  let prevented = 0;
  const preventDefault = () => { prevented += 1; };
  h.input.beforeinput({ inputType: 'deleteContentBackward', preventDefault });
  h.input.beforeinput({ inputType: 'insertLineBreak', preventDefault });
  h.input.beforeinput({ inputType: 'deleteContentBackward', isComposing: true, preventDefault });
  assert.deepEqual(h.sent, ['\u007f', '\r']);
  assert.equal(prevented, 2, 'an edit inside a composition belongs to the keyboard');
});

test('pasted or dictated text with newlines is sent with terminal line endings', () => {
  const h = harness();
  type(h, 'first\nsecond\r\nthird', 'insertFromPaste');
  assert.deepEqual(h.sent, ['first\rsecond\rthird']);
});
