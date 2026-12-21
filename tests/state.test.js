/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// The background's configuration cache.  A message arriving while a write is in flight used to
// be answered from the cache the write was replacing, so the settings page re-rendered the old
// value over the change the user had just made - a checkbox that flipped back, and a pasted
// list that vanished.

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

/** storage plus the few container APIs the state module touches. */
function fakeBrowser() {
  const sync = {};
  const local = {};
  const listeners = [];

  return {
    sync,
    storage: {
      sync: {
        get: async () => structuredClone(sync),
        set: async (items) => {
          Object.assign(sync, structuredClone(items));
          for (const listener of listeners) listener({}, 'sync');
        },
        remove: async (keys) => {
          for (const key of keys) delete sync[key];
          for (const listener of listeners) listener({}, 'sync');
        },
      },
      local: {
        get: async () => structuredClone(local),
        set: async (items) => Object.assign(local, structuredClone(items)),
      },
      onChanged: { addListener: (listener) => listeners.push(listener) },
    },
    contextualIdentities: {
      query: async () => [],
      create: async () => ({ cookieStoreId: 'firefox-container-1', name: 'New' }),
      onCreated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
    },
  };
}

describe('background state', () => {
  let fake;
  let previousBrowser;
  let state;
  let containers;

  beforeEach(async () => {
    fake = fakeBrowser();
    previousBrowser = globalThis.browser;
    globalThis.browser = fake;

    // Fresh module instances, so one test's cache cannot leak into the next
    const stamp = Date.now() + Math.random();
    state = await import(`../background/state.js?${stamp}`);
    containers = await import(`../background/containers.js?${stamp}`);
    containers.invalidateContainers();
  });

  afterEach(() => {
    globalThis.browser = previousBrowser;
  });

  test('updateSettings returns the settings as stored, not the write receipt', async () => {
    const settings = await state.updateSettings({ activeMode: false });
    assert.equal(typeof settings, 'object');
    assert.equal(settings.activeMode, false);
    // Every setting comes back, so the form can be refreshed from it
    assert.deepEqual(Object.keys(settings).sort(), Object.keys(DEFAULT_SETTINGS).sort());
  });

  test('a number is clamped and the clamped value is what comes back', async () => {
    const settings = await state.updateSettings({ delayBeforeClean: 0 });
    assert.equal(settings.delayBeforeClean, 1);
  });

  // The flip-back: a read racing a write must not be answered from the old cache
  test('a read racing a write sees the new value, never the one being replaced', async () => {
    await state.updateSettings({ activeMode: false });
    assert.equal((await state.ensureReady()).settings.activeMode, false);

    // Start the write and read before it settles, as a message from the page would
    const write = state.updateSettings({ activeMode: true });
    const racingRead = state.ensureReady();

    const [, readState] = await Promise.all([write, racingRead]);
    assert.equal(readState.settings.activeMode, true);
    assert.equal((await state.ensureReady()).settings.activeMode, true);
  });

  test('a configuration write racing a read is seen whole', async () => {
    const domains = Array.from({ length: 800 }, (_, i) => `host${i}.example.com`);
    const write = state.updateConfig(
      { containers: { Work: { keepCookies: true, domains } }, keepOutsideContainers: [] },
      DEFAULT_SETTINGS,
    );
    const racingRead = state.ensureReady();

    const [, readState] = await Promise.all([write, racingRead]);
    assert.equal(readState.config.containers.Work.domains.length, 800);
    assert.equal(readState.compiled.rules.length, 800);
  });

  test('updateConfig reports what it stored', async () => {
    const result = await state.updateConfig(
      { containers: { Work: { keepCookies: false, domains: ['a.test'] } }, keepOutsideContainers: [] },
      DEFAULT_SETTINGS,
    );
    assert.deepEqual(result.config.containers.Work, { keepCookies: false, domains: ['a.test'] });
    assert.equal(result.settings.activeMode, DEFAULT_SETTINGS.activeMode);
    assert.ok(Array.isArray(result.written));
  });

  test('automatic cleaning is on by default', async () => {
    assert.equal(DEFAULT_SETTINGS.activeMode, true);
    assert.equal((await state.ensureReady()).settings.activeMode, true);
  });
});
