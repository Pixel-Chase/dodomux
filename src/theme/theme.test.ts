import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  DEFAULT_THEME_PREFERENCE,
  THEME_CHROME_COLORS,
  THEME_PREFERENCES,
  THEME_STORAGE_KEY,
  isThemePreference,
  resolveTheme,
  resolveThemePreference,
} from './theme';

test('following the system is the default and the first choice', () => {
  assert.equal(DEFAULT_THEME_PREFERENCE, 'system');
  assert.deepEqual(THEME_PREFERENCES, ['system', 'light', 'dark']);
});

test('a saved valid preference is kept; anything else falls back to system', () => {
  assert.equal(resolveThemePreference('light'), 'light');
  assert.equal(resolveThemePreference('dark'), 'dark');
  assert.equal(resolveThemePreference('system'), 'system');
  assert.equal(resolveThemePreference('sepia'), 'system');
  assert.equal(resolveThemePreference(null), 'system');
  assert.equal(isThemePreference(1), false);
});

test('an explicit choice ignores the OS; system follows it and stays dark without a reading', () => {
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('system', null), 'dark');
});

test('the pre-paint script in index.html uses the same key, query and colors', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  assert.ok(html.includes(`localStorage.getItem('${THEME_STORAGE_KEY}')`));
  assert.ok(html.includes("'(prefers-color-scheme: dark)'"));
  assert.ok(html.includes(`'${THEME_CHROME_COLORS.light}'`));
  assert.ok(html.includes(`'${THEME_CHROME_COLORS.dark}'`));
  assert.ok(!/<html[^>]*class="dark"/.test(html), 'the theme comes from data-theme, not a fixed class');
});

test('the light canvas in index.css matches the light chrome color', () => {
  const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
  const light = css.slice(css.indexOf(":root[data-theme='light']"));
  assert.match(light, new RegExp(`--dodo-canvas: ${THEME_CHROME_COLORS.light};`));
  assert.match(css, new RegExp(`--dodo-canvas: ${THEME_CHROME_COLORS.dark};`));
});
