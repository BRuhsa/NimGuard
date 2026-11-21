/**
 * Terminal rendering helper tests: color policy, styling, and alignment.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  colorEnabled,
  createStyler,
  stripAnsi,
  visibleLength,
  padRight,
  termWidth,
  rule,
} from '../src/terminal.js';

/**
 * Run `fn` with the given environment variables temporarily set (undefined
 * deletes a variable), restoring the previous values afterwards.
 * @param {Record<string, string|undefined>} vars
 * @param {() => void} fn
 */
function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('colorEnabled honors FORCE_COLOR, NO_COLOR, and TTY', () => {
  withEnv({ FORCE_COLOR: '1', NO_COLOR: undefined }, () => {
    assert.strictEqual(colorEnabled({ isTTY: false }), true);
  });

  withEnv({ FORCE_COLOR: '0', NO_COLOR: '1' }, () => {
    assert.strictEqual(colorEnabled({ isTTY: true }), false);
  });

  withEnv({ FORCE_COLOR: undefined, NO_COLOR: undefined }, () => {
    assert.strictEqual(colorEnabled({ isTTY: true }), true);
    assert.strictEqual(colorEnabled({ isTTY: false }), false);
  });
});

test('createStyler is the identity when color is disabled', () => {
  const plain = createStyler({ color: false });
  assert.strictEqual(plain.bold('x'), 'x');
  assert.strictEqual(plain.cyan(''), '');
  assert.strictEqual(plain.dim(null), '');
  assert.strictEqual(plain.red(undefined), '');
});

test('createStyler wraps text in ANSI codes when color is enabled', () => {
  const styler = createStyler({ color: true });
  assert.strictEqual(styler.red('boom'), '\u001b[31mboom\u001b[0m');
  assert.strictEqual(styler.bold('hi'), '\u001b[1mhi\u001b[0m');
  assert.strictEqual(styler.cyan(''), '');
});

test('stripAnsi and visibleLength ignore escape sequences', () => {
  const styler = createStyler({ color: true });
  const styled = styler.cyan('abc');
  assert.strictEqual(stripAnsi(styled), 'abc');
  assert.strictEqual(visibleLength(styled), 3);
  assert.strictEqual(padRight(styled, 5), styled + '  ');
  assert.strictEqual(padRight('abcd', 2), 'abcd');
});

test('termWidth prefers stream columns, then COLUMNS, then fallback', () => {
  assert.strictEqual(termWidth({ columns: 120 }), 120);
  withEnv({ COLUMNS: '100' }, () => {
    assert.strictEqual(termWidth({}), 100);
  });
  withEnv({ COLUMNS: undefined }, () => {
    assert.strictEqual(termWidth({}), 80);
    assert.strictEqual(termWidth({}, 40), 40);
  });
});

test('rule repeats a character to width', () => {
  assert.strictEqual(rule(3), '───');
  assert.strictEqual(rule(-1), '');
});
