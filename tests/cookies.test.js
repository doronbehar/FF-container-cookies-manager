/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// Which cookies survive a cleanup, and the mechanics of removing them.

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Reason, cookieHostname, cookieRemovalUrl, shouldCleanCookie } from '../shared/cookies.js';
import { compileConfig } from '../shared/config.js';

const cookie = (overrides = {}) => ({
  name: 'session',
  domain: '.example.com',
  path: '/',
  secure: true,
  storeId: 'firefox-container-1',
  ...overrides,
});

const CONFIG = {
  containers: {
    Google: { keepCookies: true, domains: ['*.google.com'] },
    Throwaway: { keepCookies: false, domains: ['*.tracker.test'] },
  },
  keepOutsideContainers: ['*.archlinux.org'],
};
const { keep } = compileConfig(CONFIG);

describe('cookieHostname', () => {
  test('the leading dot of a domain cookie is dropped', () => {
    assert.equal(cookieHostname(cookie({ domain: '.example.com' })), 'example.com');
    assert.equal(cookieHostname(cookie({ domain: 'example.com' })), 'example.com');
  });

  test('case is normalised and a missing domain is empty', () => {
    assert.equal(cookieHostname(cookie({ domain: '.EXAMPLE.com' })), 'example.com');
    assert.equal(cookieHostname(cookie({ domain: '' })), '');
  });
});

describe('cookieRemovalUrl', () => {
  test('scheme follows the secure flag, host loses the leading dot', () => {
    assert.equal(cookieRemovalUrl(cookie({ domain: '.example.com', path: '/app', secure: true })), 'https://example.com/app');
    assert.equal(cookieRemovalUrl(cookie({ domain: 'example.com', path: '/', secure: false })), 'http://example.com/');
  });

  test('an IPv6 literal is bracketed', () => {
    assert.equal(cookieRemovalUrl(cookie({ domain: '::1', path: '/' })), 'https://[::1]/');
  });

  test('a cookie with no domain came from a local file', () => {
    assert.equal(cookieRemovalUrl(cookie({ domain: '', path: '/home/u/page.html' })), 'file:///home/u/page.html');
  });
});

describe('shouldCleanCookie', () => {
  test('kept when its site has a tab open in the same container', () => {
    const result = shouldCleanCookie({
      cookie: cookie({ domain: '.tracker.test' }),
      keepEntry: keep.get('Throwaway'),
      openSites: new Set(['tracker.test']),
    });
    assert.deepEqual([result.clean, result.reason], [false, Reason.OPEN_TAB]);
  });

  test('open-tab protection is per container: another container does not protect it', () => {
    // The caller passes only the sites open in *this* container, so an empty set is what a
    // tab in a different container looks like from here
    const result = shouldCleanCookie({
      cookie: cookie({ domain: '.tracker.test' }),
      keepEntry: keep.get('Throwaway'),
      openSites: new Set(),
    });
    assert.equal(result.clean, true);
  });

  // The point of the whole-jar rule: a service spread over domains the list does not name
  // still keeps its cookies in the container it was opened in.
  test('a keeping container keeps every cookie in it, listed or not', () => {
    const listed = shouldCleanCookie({ cookie: cookie({ domain: '.google.com' }), keepEntry: keep.get('Google') });
    assert.deepEqual([listed.clean, listed.reason], [false, Reason.CONTAINER_KEEPS_COOKIES]);

    // Never named in Google's list, but reached from inside the container
    const unlisted = shouldCleanCookie({ cookie: cookie({ domain: '.gstatic.com' }), keepEntry: keep.get('Google') });
    assert.deepEqual([unlisted.clean, unlisted.reason], [false, Reason.CONTAINER_KEEPS_COOKIES]);

    const unrelated = shouldCleanCookie({ cookie: cookie({ domain: '.example.org' }), keepEntry: keep.get('Google') });
    assert.equal(unrelated.clean, false);
  });

  test('a container that keeps nothing cleans every cookie in it, listed or not', () => {
    for (const domain of ['.tracker.test', '.cdn.example.net']) {
      const result = shouldCleanCookie({ cookie: cookie({ domain }), keepEntry: keep.get('Throwaway') });
      assert.deepEqual([result.clean, result.reason], [true, Reason.CONTAINER_CLEANS_COOKIES]);
    }
  });

  test('a subdomain is protected by a tab on its registrable domain', () => {
    const result = shouldCleanCookie({
      cookie: cookie({ domain: '.cdn.tracker.test' }),
      keepEntry: keep.get('Throwaway'),
      openSites: new Set(['tracker.test']),
    });
    assert.deepEqual([result.clean, result.reason], [false, Reason.OPEN_TAB]);
  });

  test('cleaned when the configuration has no entry for the container', () => {
    const result = shouldCleanCookie({ cookie: cookie(), keepEntry: undefined });
    assert.deepEqual([result.clean, result.reason], [true, Reason.NO_CONTAINER_ENTRY]);
  });

  // Outside every container the keep-list still decides domain by domain, which is what
  // keeps ordinary browsing swept.
  test('in the default container, a listed domain is kept and anything else is cleaned', () => {
    const onList = shouldCleanCookie({ cookie: cookie({ domain: '.archlinux.org' }), keepEntry: keep.get('Default') });
    assert.deepEqual([onList.clean, onList.reason], [false, Reason.ON_KEEP_LIST]);

    const offList = shouldCleanCookie({ cookie: cookie({ domain: '.evil.test' }), keepEntry: keep.get('Default') });
    assert.deepEqual([offList.clean, offList.reason], [true, Reason.NOT_ON_KEEP_LIST]);
  });

  test('an unknown keep mode is a bug and is not guessed at', () => {
    assert.throws(
      () => shouldCleanCookie({ cookie: cookie(), keepEntry: { mode: 'sometimes' } }),
      /Unknown keep mode/,
    );
  });

  test('an expired cookie is cleaned despite being kept, but only when the setting is on', () => {
    const expired = cookie({ domain: '.google.com', expirationDate: Math.floor(Date.now() / 1000) - 60 });

    const withSetting = shouldCleanCookie({ cookie: expired, keepEntry: keep.get('Google'), cleanExpiredCookies: true });
    assert.deepEqual([withSetting.clean, withSetting.reason], [true, Reason.EXPIRED]);

    const withoutSetting = shouldCleanCookie({ cookie: expired, keepEntry: keep.get('Google'), cleanExpiredCookies: false });
    assert.equal(withoutSetting.clean, false);

    // The same applies on the default keep-list
    const expiredDefault = cookie({ domain: '.archlinux.org', expirationDate: Math.floor(Date.now() / 1000) - 60 });
    const onDefault = shouldCleanCookie({ cookie: expiredDefault, keepEntry: keep.get('Default'), cleanExpiredCookies: true });
    assert.deepEqual([onDefault.clean, onDefault.reason], [true, Reason.EXPIRED]);
  });

  test('a session cookie has no expiry and is not treated as expired', () => {
    const result = shouldCleanCookie({
      cookie: cookie({ domain: '.google.com', session: true }),
      keepEntry: keep.get('Google'),
      cleanExpiredCookies: true,
    });
    assert.equal(result.clean, false);
  });
});

// Firefox has partitioned third-party cookies by default since 141.  cookies.getAll returns
// only unpartitioned cookies unless partitionKey is passed, and cookies.remove only deletes a
// partitioned cookie when the same partitionKey comes back - the gap in both upstreams.
describe('partitioned cookies', () => {
  const calls = [];
  let previousBrowser;

  beforeEach(() => {
    calls.length = 0;
    previousBrowser = globalThis.browser;
    globalThis.browser = {
      cookies: {
        getAll: async (details) => {
          calls.push(['getAll', details]);
          return [];
        },
        remove: async (details) => {
          calls.push(['remove', details]);
          return null;
        },
      },
    };
  });

  afterEach(() => {
    globalThis.browser = previousBrowser;
  });

  test('getAll asks for partitioned storage and for isolated cookies', async () => {
    const { getAllCookies } = await import('../shared/cookies.js');
    await getAllCookies('firefox-container-1');
    const [, details] = calls[0];
    assert.deepEqual(details.partitionKey, {});
    assert.equal('firstPartyDomain' in details, true);
    assert.equal(details.firstPartyDomain, undefined);
  });

  test("remove carries the cookie's own partitionKey back", async () => {
    const { removeCookie } = await import('../shared/cookies.js');
    await removeCookie(cookie({ domain: '.ads.test', partitionKey: { topLevelSite: 'https://news.test' } }));
    const [, details] = calls[0];
    assert.deepEqual(details.partitionKey, { topLevelSite: 'https://news.test' });
    assert.equal(details.url, 'https://ads.test/');
  });

  test('an unpartitioned cookie is removed without a partitionKey', async () => {
    const { removeCookie } = await import('../shared/cookies.js');
    await removeCookie(cookie({ domain: '.example.com' }));
    const [, details] = calls[0];
    assert.equal('partitionKey' in details, false);
  });
});
