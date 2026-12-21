/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * Test cases ported from FF-Auto-Containers (https://github.com/Shajirr/FF-Auto-Containers),
 * copyright (C) shajirr, licensed under version 3 of the GNU General Public License.  Upstream runs
 * them under bun:test; here they run under node's built-in test runner.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.
 */

// Rule matching without a browser: which rule applies to a URL.
// Expectations follow the pattern help text on the Options page.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findMatchingRule,
  getDomain,
  getIsolationKey,
  getSite,
  matchesRule,
  matchesAnyPattern,
  resolveContainerName,
} from '../shared/rules.js';

/** Whether the pattern matches the URL, as the add-on checks it */
const matches = (pattern, url) => matchesRule(url, pattern);

describe('getDomain', () => {
  test('hostname without www.', () => {
    assert.equal(getDomain('https://www.example.com/a?b=1'), 'example.com');
    assert.equal(getDomain('https://mail.example.com/'), 'mail.example.com');
  });

  test('empty for blank pages and add-on pages', () => {
    assert.equal(getDomain('about:blank'), '');
    assert.equal(getDomain('about:newtab'), '');
    assert.equal(getDomain('moz-extension://abc/page.html'), '');
    assert.equal(getDomain(''), '');
  });
});

describe('getSite / getIsolationKey', () => {
  test('site: the registrable domain by the Public Suffix List', () => {
    assert.equal(getSite('mail.example.com'), 'example.com');
    assert.equal(getSite('example.com'), 'example.com');
    assert.equal(getSite('a.b.example.co.uk'), 'example.co.uk');
    assert.equal(getSite('a.b.example.com.tr'), 'example.com.tr');
    assert.equal(getSite('a.user1.github.io'), 'user1.github.io');
  });

  test('IP addresses and single-label hosts stay as they are', () => {
    assert.equal(getSite('192.168.1.10'), '192.168.1.10');
    assert.equal(getSite('localhost'), 'localhost');
  });

  test('isolation key: the domain, or the site when isolating by site', () => {
    assert.equal(getIsolationKey('https://login.example.com/x', false), 'login.example.com');
    assert.equal(getIsolationKey('https://login.example.com/x', true), 'example.com');
    assert.equal(getIsolationKey('about:blank', true), '');
  });
});

describe('domain patterns', () => {
  test('exact domain: the domain and its www. form, no subdomains, no other endings', () => {
    assert.equal(matches('google.com', 'https://google.com/x'), true);
    assert.equal(matches('google.com', 'https://www.google.com/'), true);
    assert.equal(matches('google.com', 'https://mail.google.com/'), false);
    assert.equal(matches('google.com', 'https://google.fr/'), false);
  });

  test('subdomain: mail.google.com matches only that subdomain', () => {
    assert.equal(matches('mail.google.com', 'https://mail.google.com/'), true);
    assert.equal(matches('mail.google.com', 'https://google.com/'), false);
  });

  test('google.* matches google with any single-label ending', () => {
    assert.equal(matches('google.*', 'https://google.com/'), true);
    assert.equal(matches('google.*', 'https://google.fr/'), true);
    assert.equal(matches('google.*', 'https://mail.google.com/'), false);
  });

  // The trailing ".*" stands for the domain's public suffix, which can have several labels
  test('google.* matches google with a multi-part ending (google.co.uk)', () => {
    assert.equal(matches('google.*', 'https://google.co.uk/'), true);
  });

  test('*.google.com matches the domain and its subdomains', () => {
    assert.equal(matches('*.google.com', 'https://google.com/'), true);
    assert.equal(matches('*.google.com', 'https://www.google.com/'), true);
    assert.equal(matches('*.google.com', 'https://mail.google.com/'), true);
    assert.equal(matches('*.google.com', 'https://a.b.google.com/'), true);
  });

  // Cookie AutoDelete's own regex for "*.x" is "(^|.)x$", which also matches "notx" because
  // "." there is any character rather than a label boundary.  That looseness is not copied.
  test('*.google.com requires a label boundary, so notgoogle.com does not match', () => {
    assert.equal(matches('*.google.com', 'https://notgoogle.com/'), false);
    assert.equal(matches('*.google.com', 'https://xgoogle.com/'), false);
  });

  test('*.google.* matches google with any ending, and its subdomains', () => {
    assert.equal(matches('*.google.*', 'https://docs.google.com/'), true);
    assert.equal(matches('*.google.*', 'https://mail.google.co.uk/'), true);
    assert.equal(matches('*.google.*', 'https://google.com/'), true);
    assert.equal(matches('*.google.*', 'https://notgoogle.com/'), false);
  });

  test('* and *.* match every domain', () => {
    assert.equal(matches('*', 'https://anything.example/'), true);
    assert.equal(matches('*.*', 'https://anything.example/'), true);
  });

  test('the real config uses public-suffix wildcards', () => {
    assert.equal(matches('amazon.*', 'https://amazon.de/'), true);
    assert.equal(matches('amazon.*', 'https://amazon.co.uk/'), true);
    assert.equal(matches('amazon.*', 'https://smile.amazon.de/'), false);
  });

  // "name.*" strips the host's public suffix and compares the rest, so it cannot match a
  // host that *is* a public suffix.  blogspot.com is one (PSL private section), so
  // "blogspot.*" matches blogspot.co.uk but never blogspot.com.  Upstream behaves the same;
  // the pattern is close to dead weight and the rules handover file says so.
  test('a "name.*" pattern cannot match a host that is itself a public suffix', () => {
    assert.equal(matches('blogspot.*', 'https://blogspot.com/'), false);
    assert.equal(matches('blogspot.*', 'https://blogspot.co.uk/'), true);
    assert.equal(matches('blogspot.com', 'https://blogspot.com/'), true);
  });
});

describe('path and query patterns', () => {
  test('path: the path itself, sub-paths and query strings, not longer path segments', () => {
    assert.equal(matches('google.com/search', 'https://google.com/search'), true);
    assert.equal(matches('google.com/search', 'https://google.com/search/'), true);
    assert.equal(matches('google.com/search', 'https://google.com/search/images'), true);
    assert.equal(matches('google.com/search', 'https://google.com/search?q=a'), true);
    assert.equal(matches('google.com/search', 'https://google.com/searching'), false);
    assert.equal(matches('google.com/search', 'https://google.com/'), false);
  });

  test('path with a domain wildcard: google.*/search', () => {
    assert.equal(matches('google.*/search', 'https://google.fr/search?q=a'), true);
    assert.equal(matches('google.*/search', 'https://google.fr/maps'), false);
  });

  test('path with a wildcard segment', () => {
    assert.equal(matches('example.com/user/*/settings', 'https://example.com/user/42/settings'), true);
    assert.equal(matches('example.com/user/*/settings', 'https://example.com/user/42/profile'), false);
  });

  test('query parameter with a value must match exactly', () => {
    assert.equal(matches('example.com/watch?v=abc', 'https://example.com/watch?v=abc&t=1'), true);
    assert.equal(matches('example.com/watch?v=abc', 'https://example.com/watch?v=xyz'), false);
  });

  test('query parameter without a value must be present', () => {
    assert.equal(matches('example.com/watch?list=', 'https://example.com/watch?list=1'), true);
    assert.equal(matches('example.com/watch?list=', 'https://example.com/watch?v=1'), false);
  });
});

describe('findMatchingRule', () => {
  const RULES = [
    { pattern: 'mail.example.com', container: 'Mail' },
    { pattern: 'example.com', container: 'Main' },
    { pattern: 'other.test', container: 'Work, Personal' },
    { pattern: 'default.test', container: 'Default' },
  ];

  test('first matching rule, with its container name', () => {
    assert.deepEqual(findMatchingRule('https://mail.example.com/', RULES), {
      pattern: 'mail.example.com',
      container: 'Mail',
    });
    assert.deepEqual(findMatchingRule('https://example.com/', RULES), {
      pattern: 'example.com',
      container: 'Main',
    });
  });

  test('container names may contain commas', () => {
    assert.equal(findMatchingRule('https://other.test/', RULES)?.container, 'Work, Personal');
  });

  test('no match, blank pages and empty rules: null', () => {
    assert.equal(findMatchingRule('https://unknown.test/', RULES), null);
    assert.equal(findMatchingRule('about:blank', RULES), null);
    assert.equal(findMatchingRule('https://example.com/', []), null);
  });

  test('unassigned domains resolve to the default container', () => {
    assert.equal(resolveContainerName('https://unknown.test/', RULES), 'Default');
    assert.equal(resolveContainerName('https://mail.example.com/', RULES), 'Mail');
  });
});

describe('matchesAnyPattern (cookie keep-lists)', () => {
  const KEEP = ['*.github.com', 'news.ycombinator.com'];

  test('a hostname on the list, by exact pattern or by subdomain wildcard', () => {
    assert.equal(matchesAnyPattern('github.com', KEEP), true);
    assert.equal(matchesAnyPattern('api.github.com', KEEP), true);
    assert.equal(matchesAnyPattern('news.ycombinator.com', KEEP), true);
  });

  test('a hostname off the list', () => {
    assert.equal(matchesAnyPattern('example.com', KEEP), false);
    assert.equal(matchesAnyPattern('ycombinator.com', KEEP), false);
    assert.equal(matchesAnyPattern('', KEEP), false);
  });
});
