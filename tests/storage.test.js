/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// Writing the configuration to storage.sync.  The list is split across items, so a write that
// changes its length touches several of them; a reader must never see a half-written list.
// Pasting a long list into a container used to trip exactly that, and the paste came back
// empty.

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { configToItems, itemsToConfig, loadConfig, saveConfig } from '../shared/config.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

/** A storage.sync stand-in that reports every state a reader could observe mid-write. */
function fakeStorage() {
  const sync = {};
  const local = {};
  const snapshots = [];
  const snapshot = () => snapshots.push(structuredClone(sync));

  return {
    snapshots,
    sync,
    api: {
      storage: {
        sync: {
          get: async (keys) => (keys === null ? structuredClone(sync) : structuredClone(sync)),
          set: async (items) => {
            Object.assign(sync, structuredClone(items));
            snapshot(); // a listener would run here
          },
          remove: async (keys) => {
            for (const key of keys) delete sync[key];
            snapshot();
          },
        },
        local: {
          get: async () => structuredClone(local),
          set: async (items) => Object.assign(local, structuredClone(items)),
        },
      },
    },
  };
}

const manyDomains = (count, prefix) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}.example.com`);

describe('saveConfig', () => {
  let storage;
  let previousBrowser;

  beforeEach(() => {
    storage = fakeStorage();
    previousBrowser = globalThis.browser;
    globalThis.browser = storage.api;
  });

  afterEach(() => {
    globalThis.browser = previousBrowser;
  });

  const withWork = (domains) => ({
    containers: { Work: { keepCookies: true, domains } },
    keepOutsideContainers: [],
  });

  test('a long list is stored and read back whole', async () => {
    const config = withWork(manyDomains(900, 'a'));
    await saveConfig(config, DEFAULT_SETTINGS);

    const { config: readBack } = await loadConfig();
    assert.deepEqual(readBack, config);
  });

  // The paste bug: the list shrinks, chunks are removed, and a read landing between the two
  // operations saw the list truncated.
  test('every state observable during a shrinking write holds a complete list', async () => {
    await saveConfig(withWork(manyDomains(900, 'a')), DEFAULT_SETTINGS);
    storage.snapshots.length = 0;

    await saveConfig(withWork(manyDomains(5, 'b')), DEFAULT_SETTINGS);

    assert.ok(storage.snapshots.length >= 2, 'a shrinking write should take more than one operation');
    for (const [index, snapshot] of storage.snapshots.entries()) {
      const { config } = itemsToConfig(snapshot);
      const domains = config.containers.Work?.domains ?? [];
      const isOld = domains.length === 900;
      const isNew = domains.length === 5;
      assert.ok(isOld || isNew, `snapshot ${index} held ${domains.length} domains, neither the old 900 nor the new 5`);
    }
  });

  test('every state observable during a growing write holds a complete list', async () => {
    await saveConfig(withWork(manyDomains(5, 'b')), DEFAULT_SETTINGS);
    storage.snapshots.length = 0;

    await saveConfig(withWork(manyDomains(900, 'a')), DEFAULT_SETTINGS);

    for (const [index, snapshot] of storage.snapshots.entries()) {
      const { config } = itemsToConfig(snapshot);
      const count = config.containers.Work?.domains.length ?? 0;
      assert.ok(count === 5 || count === 900, `snapshot ${index} held ${count} domains`);
    }
  });

  test('chunks left over from a longer list are ignored, then removed', async () => {
    await saveConfig(withWork(manyDomains(900, 'a')), DEFAULT_SETTINGS);
    const wide = Object.keys(storage.sync).filter((key) => key.startsWith('d_')).length;

    const result = await saveConfig(withWork(manyDomains(5, 'b')), DEFAULT_SETTINGS);
    const narrow = Object.keys(storage.sync).filter((key) => key.startsWith('d_')).length;

    assert.ok(wide > narrow, 'the shorter list should need fewer chunks');
    assert.equal(result.removed.length, wide - narrow);
    assert.equal(itemsToConfig(storage.sync).config.containers.Work.domains.length, 5);
  });

  test('an unchanged configuration is not rewritten', async () => {
    const config = withWork(manyDomains(20, 'a'));
    await saveConfig(config, DEFAULT_SETTINGS);
    const result = await saveConfig(config, DEFAULT_SETTINGS);
    assert.deepEqual(result, { written: [], removed: [] });
  });

  test('the chunk count travels with the chunks, in one operation', async () => {
    const items = configToItems(withWork(manyDomains(900, 'a')), DEFAULT_SETTINGS);
    const chunkKeys = Object.keys(items).filter((key) => key.startsWith('d_'));
    assert.ok(chunkKeys.length > 1);
    assert.equal(items.meta.chunks, chunkKeys.length);
  });

  test('a configuration written without a chunk count still reads back', async () => {
    // Forward compatibility is not the point; not breaking on the first profile is
    const items = configToItems(withWork(manyDomains(900, 'a')), DEFAULT_SETTINGS);
    delete items.meta.chunks;
    assert.equal(itemsToConfig(items).config.containers.Work.domains.length, 900);
  });
});
