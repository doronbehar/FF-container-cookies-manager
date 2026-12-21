/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// The Rule Tester's wording: it is the main way to understand why a site goes where it does,
// so the four outcomes are pinned down.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addRuleObjection,
  tabWouldMoveOnReload,
  rulesAffectingSite,
  candidatePatterns,
  describeRuleTest,
  normalizeTestUrl,
} from '../shared/describe.js';

const CONFIG = {
  containers: {
    Google: { keepCookies: true, domains: ['*.google.com'] },
    Gmail: { keepCookies: true, domains: ['docs.google.com'] },
    Throwaway: { keepCookies: false, domains: ['*.tracker.test'] },
    Unlisted: { keepCookies: true, domains: ['listed.test'] },
  },
  keepOutsideContainers: ['archlinux.org'],
};

describe('normalizeTestUrl', () => {
  test('a scheme-less address is read as https', () => {
    assert.equal(normalizeTestUrl('example.com/page'), 'https://example.com/page');
    assert.equal(normalizeTestUrl('http://example.com'), 'http://example.com');
    assert.equal(normalizeTestUrl('  example.com  '), 'https://example.com');
  });

  test('empty input has no URL', () => {
    assert.equal(normalizeTestUrl(''), null);
    assert.equal(normalizeTestUrl('   '), null);
  });
});

describe('describeRuleTest', () => {
  const run = (input) => describeRuleTest(input, CONFIG);

  test('no input or an unusable address asks for one', () => {
    assert.match(run(''), /Enter a web address/);
    assert.match(run('about:blank'), /Enter a web address/);
  });

  test('the most specific rule is the one reported', () => {
    assert.match(run('docs.google.com'), /Rule "docs\.google\.com": opens in container "Gmail"/);
    assert.match(run('mail.google.com'), /Rule "\*\.google\.com": opens in container "Google"/);
  });

  test('an unassigned domain opens outside every container', () => {
    assert.match(run('news.ycombinator.com'), /opens outside every container/);
  });

  test('a named container that keeps cookies keeps the whole jar', () => {
    assert.match(run('docs.google.com'), /"Gmail" keeps everything in it/);
  });

  test('a named container that keeps nothing cleans the whole jar', () => {
    assert.match(run('tracker.test'), /"Throwaway" keeps nothing/);
  });

  test('outside every container, the keep-list decides', () => {
    // Nothing assigns these, so both land outside containers
    assert.match(run('archlinux.org'), /is on the keep-list/);
    assert.match(run('sub.listed.test'), /not on the keep-list/);
  });

  test('both lines are reported together', () => {
    const lines = run('https://docs.google.com/document/d/1').split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /opens in container "Gmail"/);
    assert.match(lines[1], /Cookies are kept/);
  });

  test('a container with no configuration at all cleans its cookies', () => {
    const config = { containers: { Orphan: { keepCookies: true, domains: ['x.test'] } }, keepOutsideContainers: [] };
    assert.match(describeRuleTest('x.test', config), /opens in container "Orphan"/);
    assert.match(describeRuleTest('y.test', config), /not on the keep-list/);
  });
});

describe('candidatePatterns', () => {
  test('a subdomain offers itself, its subdomains, and its registrable domain', () => {
    assert.deepEqual(candidatePatterns('mail.google.com'), [
      'mail.google.com',
      '*.mail.google.com',
      '*.google.com',
      'google.com',
    ]);
  });

  test('an apex domain offers only itself and its subdomains', () => {
    assert.deepEqual(candidatePatterns('google.com'), ['google.com', '*.google.com']);
  });

  test('a multi-label public suffix is handled by the suffix list', () => {
    assert.deepEqual(candidatePatterns('www2.bankleumi.co.il'), [
      'www2.bankleumi.co.il',
      '*.www2.bankleumi.co.il',
      '*.bankleumi.co.il',
      'bankleumi.co.il',
    ]);
  });

  test('no hostname, no candidates', () => {
    assert.deepEqual(candidatePatterns(''), []);
  });
});

// The popup offers one pattern and one container.  Adding a rule that cannot change anything
// is the bug this guards; refusing one that *would* change something is the worse bug it must
// not cause.
describe('addRuleObjection', () => {
  const objection = (overrides) =>
    addRuleObjection({
      pattern: 'mail.google.com',
      container: 'Gmail',
      configuredIn: null,
      currentContainer: 'Default',
      keepsCookies: false,
      ...overrides,
    });

  test('a pattern already on the chosen container list is refused', () => {
    assert.match(objection({ configuredIn: 'Gmail' }), /already on "Gmail"'s list/);
  });

  test('a pattern on another container list is refused, naming that container', () => {
    assert.match(objection({ configuredIn: 'Google' }), /already on "Google"'s list/);
  });

  test('a site that already opens in the chosen container is refused', () => {
    assert.match(objection({ currentContainer: 'Gmail' }), /already opens in "Gmail"/);
  });

  test('a narrower pattern pointing somewhere else is allowed', () => {
    // mail.google.com opens in Google via *.google.com; sending it to Gmail is the point
    assert.equal(objection({ currentContainer: 'Google', container: 'Gmail' }), null);
  });

  test('an unassigned site is allowed into any container', () => {
    assert.equal(objection({ currentContainer: 'Default', container: 'Gmail' }), null);
  });

  // The default container's list governs cookies, not where a site opens, so "it already
  // opens outside containers" must not block adding it to the keep-list
  test('adding to the Default keep-list is allowed while its cookies are not kept', () => {
    assert.equal(objection({ container: 'Default', currentContainer: 'Default', keepsCookies: false }), null);
  });

  test('adding to the Default keep-list is refused once its cookies are kept', () => {
    assert.match(
      objection({ container: 'Default', currentContainer: 'Default', keepsCookies: true }),
      /already kept outside every container/,
    );
  });

  test('a site in a container can still be added to the Default keep-list', () => {
    // It keeps cookies because its container does, which says nothing about the keep-list
    assert.equal(objection({ container: 'Default', currentContainer: 'Google', keepsCookies: true }), null);
  });

  test('a pattern already on the Default list is refused by name', () => {
    assert.match(
      objection({ container: 'Default', configuredIn: 'Default' }),
      /already on the Default keep-list/,
    );
  });

  test('nothing chosen, nothing to say but ask', () => {
    assert.match(objection({ pattern: '' }), /Choose an address and a container/);
  });
});

// The popup offers to reload the tab, which only makes sense when the reload would move it.
// The question is asked of where the address opens now against where the tab is, so one check
// serves adding a rule, removing the rule that put the tab where it is, and finding the rules
// changed from elsewhere.
describe('tabWouldMoveOnReload', () => {
  test('the address opens in a container the tab is not in', () => {
    assert.equal(tabWouldMoveOnReload({ opensIn: 'Gmail', currentContainer: 'Default' }), true);
    assert.equal(tabWouldMoveOnReload({ opensIn: 'Gmail', currentContainer: 'Google' }), true);
  });

  test('the address opens where the tab already is', () => {
    assert.equal(tabWouldMoveOnReload({ opensIn: 'Gmail', currentContainer: 'Gmail' }), false);
    assert.equal(tabWouldMoveOnReload({ opensIn: 'Default', currentContainer: 'Default' }), false);
  });

  // Removing the rule that pulled a tab into a container leaves the address opening outside
  // every container, and a reload does act on that
  test('a tab left stranded in a container would move out to the default one', () => {
    assert.equal(tabWouldMoveOnReload({ opensIn: 'Default', currentContainer: 'Google' }), true);
  });

  test('#Ignore is not somewhere a tab can be sent', () => {
    assert.equal(tabWouldMoveOnReload({ opensIn: '#Ignore', currentContainer: 'Google' }), false);
  });

  test('nothing known, nothing offered', () => {
    assert.equal(tabWouldMoveOnReload({ opensIn: undefined, currentContainer: 'Google' }), false);
  });
});

// The popup lists the rules bearing on the current site so each can be taken back.  Scoping
// that list to the container the tab happens to be in left two things unreachable: the default
// container's keep-list, which is not an assignment rule at all, and a rule just added to a
// container the tab has not moved to yet.
describe('rulesAffectingSite', () => {
  const CONFIG = {
    containers: {
      Google: { keepCookies: true, domains: ['*.google.com'] },
      Gmail: { keepCookies: true, domains: ['docs.google.com', 'google.com'] },
      Elsewhere: { keepCookies: true, domains: ['*.example.org'] },
    },
    keepOutsideContainers: ['*.archlinux.org', 'news.ycombinator.com'],
  };

  const patterns = (url, config = CONFIG) =>
    rulesAffectingSite(url, config).map((rule) => `${rule.pattern} -> ${rule.container}`);

  test('a keep-list entry is listed, so it can be removed', () => {
    assert.deepEqual(patterns('https://news.ycombinator.com/'), ['news.ycombinator.com -> Default']);
    assert.deepEqual(patterns('https://wiki.archlinux.org/'), ['*.archlinux.org -> Default']);
  });

  test('rules in containers the tab is not in are listed too', () => {
    // Each of these bears on docs.google.com whichever container the tab is in: the exact rule
    // and "google.com" are in Gmail, the subtree rule in Google.  "google.com" earns its place
    // by being one of the patterns the popup offers here, not by matching the address.
    assert.deepEqual(patterns('https://docs.google.com/d/1'), [
      'docs.google.com -> Gmail',
      'google.com -> Gmail',
      '*.google.com -> Google',
    ]);
  });

  test('an offered pattern is listed even when it does not match the address', () => {
    // "google.com" is offered for mail.google.com as the registrable domain, but being an
    // exact-host pattern it does not match it - and must still be removable
    assert.deepEqual(patterns('https://mail.google.com/'), [
      'google.com -> Gmail',
      '*.google.com -> Google',
    ]);
  });

  test('narrowest first, so the rule that decides is at the top', () => {
    const listed = rulesAffectingSite('https://docs.google.com/', CONFIG);
    assert.equal(listed[0].pattern, 'docs.google.com');
  });

  test('unrelated containers are left out', () => {
    assert.equal(patterns('https://docs.google.com/').some((entry) => entry.includes('Elsewhere')), false);
  });

  test('a site no rule mentions lists nothing', () => {
    assert.deepEqual(patterns('https://nixos.org/'), []);
  });

  test('an address with no host lists nothing', () => {
    assert.deepEqual(patterns('about:blank'), []);
    assert.deepEqual(patterns('moz-extension://abc/popup.html'), []);
  });

  test('a path rule is listed for an address under that path', () => {
    const config = { containers: { Work: { keepCookies: true, domains: ['example.com/admin'] } }, keepOutsideContainers: [] };
    assert.deepEqual(patterns('https://example.com/admin/users', config), ['example.com/admin -> Work']);
    assert.deepEqual(patterns('https://example.com/other', config), []);
  });
});
