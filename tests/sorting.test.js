/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * Derived from FF-Auto-Containers (https://github.com/Shajirr/FF-Auto-Containers),
 * copyright (C) shajirr, licensed under version 3 of the GNU General Public License.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.
 */

// Precedence is first-match-wins over the stored order, so sorting is what makes the most
// specific rule win.  These tests pin that down.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deduplicateRules, patternSpecificity, redundantPatterns, sortRules } from '../shared/sorting.js';
import { resolveContainerName } from '../shared/rules.js';

describe('patternSpecificity', () => {
  const narrower = (a, b) =>
    assert.ok(
      patternSpecificity(a) > patternSpecificity(b),
      `${a} (${patternSpecificity(a)}) should be narrower than ${b} (${patternSpecificity(b)})`,
    );

  test('one host beats that host and everything under it', () => {
    narrower('google.com', '*.google.com');
  });

  test('more labels is narrower', () => {
    narrower('docs.google.com', 'google.com');
    narrower('*.cloud.google.com', '*.google.com');
  });

  test('a named public suffix beats a wildcard one', () => {
    narrower('google.com', 'google.*');
    narrower('*.google.com', '*.google.*');
  });

  test('a path narrows a domain pattern further', () => {
    narrower('google.com/search', 'google.com');
    narrower('google.com/search/images', 'google.com/search');
  });

  test('a label containing a wildcard does not count as a literal one', () => {
    // The old grouping sort put goo*.com before google.com, which reversed precedence
    narrower('google.com', 'goo*.com');
  });

  test('the global patterns come last of all', () => {
    for (const pattern of ['*', '*.*', '*/*']) {
      assert.equal(patternSpecificity(pattern), -1);
      narrower('*.com', pattern);
    }
  });
});

describe('redundantPatterns', () => {
  test('a bare domain is redundant beside its own subtree pattern', () => {
    assert.deepEqual(redundantPatterns(['*.google.com', 'google.com']), [
      { pattern: 'google.com', coveredBy: '*.google.com' },
    ]);
  });

  test('nothing is redundant without the subtree pattern', () => {
    assert.deepEqual(redundantPatterns(['google.com', 'docs.google.com']), []);
  });

  test('a path pattern is never called redundant', () => {
    assert.deepEqual(redundantPatterns(['*.google.com', 'google.com/search']), []);
  });
});

describe('sortRules', () => {
  const order = (rules) => sortRules(rules).map((r) => `${r.pattern} -> ${r.container}`);

  test('a specific host comes before the subtree that contains it', () => {
    assert.deepEqual(
      order([
        { pattern: '*.google.com', container: 'Google' },
        { pattern: 'docs.google.com', container: 'Gmail' },
      ]),
      ['docs.google.com -> Gmail', '*.google.com -> Google'],
    );
  });

  test('order does not depend on the order it was given in', () => {
    const a = order([
      { pattern: '*.google.com', container: 'Google' },
      { pattern: 'docs.google.com', container: 'Gmail' },
    ]);
    const b = order([
      { pattern: 'docs.google.com', container: 'Gmail' },
      { pattern: '*.google.com', container: 'Google' },
    ]);
    assert.deepEqual(a, b);
  });

  test('the global catch-all goes last, a public-suffix wildcard just before it', () => {
    const sorted = order([
      { pattern: '*', container: 'Default' },
      { pattern: 'example.com', container: 'Work' },
      { pattern: '*.com', container: 'Spill' },
    ]);
    assert.deepEqual(sorted, ['example.com -> Work', '*.com -> Spill', '* -> Default']);
  });

  test('equally specific patterns keep the order they came in', () => {
    assert.deepEqual(
      order([
        { pattern: 'zebra.com', container: 'Z' },
        { pattern: 'apple.com', container: 'A' },
        { pattern: 'mango.com', container: 'M' },
      ]),
      ['zebra.com -> Z', 'apple.com -> A', 'mango.com -> M'],
    );
  });

  test('blank and incomplete rules are dropped', () => {
    assert.deepEqual(
      order([
        { pattern: '', container: 'A' },
        { pattern: 'b.test', container: '' },
        { pattern: 'c.test', container: 'C' },
      ]),
      ['c.test -> C'],
    );
  });

  test('sorting does not modify its input', () => {
    const input = [
      { pattern: '*.google.com', container: 'Google' },
      { pattern: 'docs.google.com', container: 'Gmail' },
    ];
    const snapshot = JSON.stringify(input);
    sortRules(input);
    assert.equal(JSON.stringify(input), snapshot);
  });

  test('sorting is idempotent', () => {
    const input = [
      { pattern: '*.google.com', container: 'Google' },
      { pattern: 'docs.google.com', container: 'Gmail' },
      { pattern: 'google.com', container: 'Google' },
      { pattern: '*.cloud.google.com', container: 'Gmail' },
    ];
    const once = sortRules(input);
    assert.deepEqual(sortRules(once), once);
  });
});

describe('deduplicateRules', () => {
  test('identical rules collapse, case-insensitively on the pattern', () => {
    const { rules, duplicates, conflicts } = deduplicateRules([
      { pattern: 'example.com', container: 'Work' },
      { pattern: 'EXAMPLE.com', container: 'Work' },
    ]);
    assert.deepEqual(rules, [{ pattern: 'example.com', container: 'Work' }]);
    assert.equal(duplicates.length, 1);
    assert.equal(conflicts.length, 0);
  });

  test('a pattern claimed by two containers is reported, first wins', () => {
    const { rules, conflicts } = deduplicateRules([
      { pattern: 'example.com', container: 'Work' },
      { pattern: 'example.com', container: 'Personal' },
    ]);
    assert.deepEqual(rules, [{ pattern: 'example.com', container: 'Work' }]);
    assert.deepEqual(conflicts, [{ pattern: 'example.com', containers: ['Work', 'Personal'] }]);
  });

  test('blank patterns and containers are dropped', () => {
    const { rules } = deduplicateRules([
      { pattern: '', container: 'Work' },
      { pattern: 'example.com', container: '' },
      { pattern: '  spaced.com  ', container: '  Work  ' },
    ]);
    assert.deepEqual(rules, [{ pattern: 'spaced.com', container: 'Work' }]);
  });
});

// Precedence is the thing most likely to regress, and the Google/Gmail split is the case that
// catches it: "*.google.com" belongs to Google while a dozen specific Google hosts belong to
// Gmail.  tests/sample-rules.csv holds that shape so this runs everywhere; a real export in the
// same directory is checked as well.
describe('precedence over a rule set', () => {
  const parse = (text) => {
    const rules = [];
    for (const line of text.split('\n')) {
      if (!line.trim() || line.startsWith('#')) continue;
      const comma = line.indexOf(',');
      if (comma === -1) continue;
      const pattern = line.slice(0, comma).trim();
      const container = line.slice(comma + 1).trim();
      // The catch-all is not needed: confinement to the default container is built in
      if (pattern === '*') continue;
      rules.push({ pattern, container: container === '#Default' ? 'Default' : container });
    }
    return sortRules(rules);
  };

  const load = (name) => parse(readFileSync(new URL(name, import.meta.url), 'utf8'));

  /** The checks that must hold for any rule set shaped like the real one. */
  const checkGoogleSplit = (rules) => {
    const where = (url) => resolveContainerName(url, rules);

    assert.equal(where('https://docs.google.com/document/d/1'), 'Gmail');
    assert.equal(where('https://drive.google.com/'), 'Gmail');
    assert.equal(where('https://calendar.google.com/'), 'Gmail');
    assert.equal(where('https://accounts.google.com/signin'), 'Gmail');
    assert.equal(where('https://cloud.google.com/run'), 'Gmail');
    assert.equal(where('https://console.cloud.google.com/'), 'Gmail');

    assert.equal(where('https://www.google.com/search?q=a'), 'Google');
    assert.equal(where('https://google.com/'), 'Google');
    assert.equal(where('https://maps.google.com/'), 'Google');
    assert.equal(where('https://www.youtube.com/watch?v=a'), 'Google');

    assert.equal(where('https://www.amazon.de/'), 'Amazon');
    assert.equal(where('https://x.com/home'), 'Twitter');
    assert.equal(where('https://www.ynet.co.il/'), 'News');
    assert.equal(where('https://web.whatsapp.com/'), 'WhatsApp Web');
    assert.equal(where('https://www.bankleumi.co.il/'), 'Finance');

    // Nothing matches: confined to the default container
    assert.equal(where('https://news.ycombinator.com/'), 'Default');
    assert.equal(where('https://nixos.org/'), 'Default');
  };

  test('the sample rule set resolves as expected', () => {
    checkGoogleSplit(load('./sample-rules.csv'));
  });

  test('order within the file does not change the outcome', () => {
    const text = readFileSync(new URL('./sample-rules.csv', import.meta.url), 'utf8');
    const reversed = text.split('\n').reverse().join('\n');
    checkGoogleSplit(parse(reversed));
  });

});
