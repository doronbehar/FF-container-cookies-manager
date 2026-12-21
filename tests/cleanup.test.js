/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// When a cleanup is scheduled, and when it is not.  The popup presents container assignment and
// cookie cleanup as two switches, so each setting must govern only its own half.

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

function fakeBrowser() {
  const sync = {};
  const alarms = new Map();

  return {
    alarms,
    api: {
      storage: {
        sync: {
          get: async () => structuredClone(sync),
          set: async (items) => Object.assign(sync, structuredClone(items)),
          remove: async (keys) => {
            for (const key of keys) delete sync[key];
          },
        },
        local: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener: () => {} },
      },
      alarms: {
        create: async (name, info) => alarms.set(name, info),
        clear: async (name) => alarms.delete(name),
      },
      contextualIdentities: {
        query: async () => [],
        create: async () => ({ cookieStoreId: 'firefox-container-1', name: 'New' }),
        onCreated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: () => {} },
      },
      tabs: { query: async () => [] },
      cookies: { getAll: async () => [], remove: async () => null },
      notifications: { create: async () => 'id', clear: async () => {} },
      runtime: { getURL: (path) => path },
    },
  };
}

describe('scheduleCleanup', () => {
  let fake;
  let previousBrowser;
  let cleanup;
  let state;

  // Imported without a cache-busting query on purpose: cleanup.js imports './state.js' by a
  // fixed specifier, so a query here would hand it a second, separate state module - which
  // then goes stale as soon as a test writes a setting through the first one.  One instance,
  // reset between tests, is what the add-on itself has.
  beforeEach(async () => {
    fake = fakeBrowser();
    previousBrowser = globalThis.browser;
    globalThis.browser = fake.api;

    state = await import('../background/state.js');
    cleanup = await import('../background/cleanup.js');
    const containers = await import('../background/containers.js');
    state.invalidate();
    containers.invalidateContainers();
  });

  afterEach(() => {
    globalThis.browser = previousBrowser;
  });

  test('automatic cleaning on: a sweep is scheduled after the delay', async () => {
    await state.updateSettings({ activeMode: true, delayBeforeClean: 30 });
    assert.equal(await cleanup.scheduleCleanup(), true);
    assert.deepEqual(fake.alarms.get(cleanup.CLEANUP_ALARM), { delayInMinutes: 0.5 });
  });

  test('automatic cleaning off: nothing is scheduled', async () => {
    await state.updateSettings({ activeMode: false });
    assert.equal(await cleanup.scheduleCleanup(), false);
    assert.equal(fake.alarms.has(cleanup.CLEANUP_ALARM), false);
  });

  // The two popup switches are independent: pausing tab moves must not stop cleaning
  test('assignment paused: cleaning carries on', async () => {
    await state.updateSettings({ activeMode: true, paused: true });
    assert.equal(await cleanup.scheduleCleanup(), true);
    assert.ok(fake.alarms.has(cleanup.CLEANUP_ALARM));
  });

  test('a scheduled sweep can be cancelled', async () => {
    await state.updateSettings({ activeMode: true });
    await cleanup.scheduleCleanup();
    await cleanup.cancelScheduledCleanup();
    assert.equal(fake.alarms.has(cleanup.CLEANUP_ALARM), false);
  });

  test('an alarm for something else is ignored', async () => {
    await state.updateSettings({ activeMode: true });
    // Would throw on the fakes if it tried to sweep, since nothing else is stubbed for it
    await cleanup.onAlarm({ name: 'something-else' });
  });

  test('a sweep over an empty browser removes nothing and reports it', async () => {
    await state.updateSettings({ activeMode: true });
    const result = await cleanup.cleanCookies();
    assert.deepEqual([result.removed, result.kept, result.failed], [0, 0, 0]);
  });
});
