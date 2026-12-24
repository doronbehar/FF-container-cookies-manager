/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// The synced configuration: serialisation, chunking against Firefox's storage.sync quotas,
// and compilation into lookup tables.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KeepMode,
  SYNC_QUOTA,
  assertFitsQuota,
  chunkBlob,
  compileConfig,
  configToItems,
  configToRules,
  emptyConfig,
  itemSize,
  itemsToConfig,
  parseDomains,
  parseKeepList,
  pruneEmptyContainers,
  patternOwner,
  serializeKeepList,
  quotaUsage,
  serializeDomains,
  unchunkBlob,
} from '../shared/config.js';
import { resolveContainerName } from '../shared/rules.js';
import { DEFAULT_SETTINGS, validateSettings } from '../shared/settings.js';

const SAMPLE = {
  containers: {
    Google: { keepCookies: true, domains: ['*.google.com', 'google.com'] },
    Shopping: { keepCookies: false, domains: ['amazon.*'] },
  },
  keepOutsideContainers: ['*.adafruit.com', 'archlinux.org'],
};

describe('configToRules', () => {
  test('the keep-list contributes no assignment rules', () => {
    const rules = configToRules(SAMPLE);
    assert.equal(rules.some((rule) => rule.pattern === 'archlinux.org'), false);
    assert.equal(rules.length, 3);
  });

  test('every container contributes one rule per domain', () => {
    assert.deepEqual(
      configToRules({ containers: { Work: { keepCookies: true, domains: ['a.test', 'b.test'] } } }),
      [
        { pattern: 'a.test', container: 'Work' },
        { pattern: 'b.test', container: 'Work' },
      ],
    );
  });

  test('a configuration with nothing in it yields nothing', () => {
    assert.deepEqual(configToRules(emptyConfig()), []);
  });
});

describe('compileConfig', () => {
  test('rules come out in match order', () => {
    const { rules } = compileConfig(SAMPLE);
    assert.equal(resolveContainerName('https://mail.google.com/', rules), 'Google');
    assert.equal(resolveContainerName('https://amazon.de/', rules), 'Shopping');
    assert.equal(resolveContainerName('https://unknown.test/', rules), 'Default');
  });

  test('a container keeps its whole jar or none of it', () => {
    const { keep } = compileConfig(SAMPLE);
    assert.equal(keep.get('Google').mode, KeepMode.ALL);
    assert.equal(keep.get('Shopping').mode, KeepMode.NONE);
  });

  test('the default store is a keep-list, with no all-or-nothing switch to set', () => {
    const { keep } = compileConfig(SAMPLE);
    const outside = keep.get('Default');
    assert.equal(outside.mode, KeepMode.LIST);
    assert.deepEqual(outside.patterns, ['*.adafruit.com', 'archlinux.org']);
    assert.equal('keepCookies' in outside, false);
  });

  test('a domain claimed by two containers is reported as a conflict', () => {
    const { conflicts } = compileConfig({
      containers: {
        A: { keepCookies: true, domains: ['shared.test'] },
        B: { keepCookies: true, domains: ['shared.test'] },
      },
    });
    assert.deepEqual(conflicts, [{ pattern: 'shared.test', containers: ['A', 'B'] }]);
  });
});

describe('serialize / parse', () => {
  test('domains round-trip through the blob form', () => {
    assert.deepEqual(parseDomains(serializeDomains(SAMPLE)), {
      Google: ['*.google.com', 'google.com'],
      Shopping: ['amazon.*'],
    });
  });

  test('the keep-list round-trips through its own blob', () => {
    assert.deepEqual(parseKeepList(serializeKeepList(SAMPLE)), ['*.adafruit.com', 'archlinux.org']);
  });

  test('a container name containing a comma survives', () => {
    const config = { containers: { 'Work, Personal': { keepCookies: true, domains: ['a.test'] } } };
    assert.deepEqual(parseDomains(serializeDomains(config)), { 'Work, Personal': ['a.test'] });
  });

  test('blank and malformed lines are dropped', () => {
    assert.deepEqual(parseDomains('\n\na.test\tWork\nno-tab-here\n'), { Work: ['a.test'] });
  });

  test('the whole config round-trips through storage items', () => {
    const items = configToItems(SAMPLE, DEFAULT_SETTINGS);
    const { config, settings } = itemsToConfig(items);
    assert.deepEqual(config, SAMPLE);
    assert.deepEqual(settings, DEFAULT_SETTINGS);
  });

  test('a container with no domains still round-trips', () => {
    const config = {
      containers: { Empty: { keepCookies: false, domains: [] } },
      keepOutsideContainers: [],
    };
    assert.deepEqual(itemsToConfig(configToItems(config, {})).config, config);
  });

  test('an empty configuration round-trips', () => {
    assert.deepEqual(itemsToConfig(configToItems(emptyConfig(), {})).config, emptyConfig());
  });
});

describe('chunkBlob', () => {
  test('a small blob is one item', () => {
    assert.deepEqual(chunkBlob('a.test\tWork'), { d_0: 'a.test\tWork' });
  });

  test('empty input produces no items', () => {
    assert.deepEqual(chunkBlob(''), {});
  });

  test('chunks split on line boundaries and stay under the budget', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `host${i}.example.com\tContainer`);
    const chunks = chunkBlob(lines.join('\n'));
    assert.ok(Object.keys(chunks).length > 1);
    for (const [key, value] of Object.entries(chunks)) {
      assert.ok(itemSize(key, value) <= SYNC_QUOTA.BYTES_PER_ITEM, `${key} is too large`);
      assert.equal(value.startsWith('\n'), false);
      assert.equal(value.endsWith('\n'), false);
    }
    assert.equal(unchunkBlob(chunks), lines.join('\n'));
  });

  test('chunks rejoin in numeric, not lexicographic, order', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `host${i}.example.com\tContainer`);
    const chunks = chunkBlob(lines.join('\n'));
    // Lexicographic ordering would put d_10 before d_2
    assert.ok(Object.keys(chunks).length >= 11, 'need enough chunks to expose the ordering bug');
    assert.equal(unchunkBlob(chunks), lines.join('\n'));
  });

  test('a single rule too long to store is refused with a readable message', () => {
    const huge = `${'x'.repeat(9000)}.test\tWork`;
    assert.throws(() => chunkBlob(huge), /too long to store/);
  });
});

describe('quota', () => {
  test('a normal config fits with room to spare', () => {
    const usage = assertFitsQuota(configToItems(SAMPLE, DEFAULT_SETTINGS));
    assert.ok(usage.bytes < SYNC_QUOTA.BYTES);
    assert.ok(usage.items < SYNC_QUOTA.ITEMS);
  });

  test('an oversized config is refused by name', () => {
    const items = { settings: {}, d_0: 'x'.repeat(9000) };
    assert.throws(() => assertFitsQuota(items), /bytes per item: d_0/);
  });

  test('a config over the total limit is refused', () => {
    const items = {};
    for (let i = 0; i < 20; i++) items[`d_${i}`] = 'x'.repeat(7000);
    assert.throws(() => assertFitsQuota(items), /over the 102400-byte/);
  });
});

describe('settings', () => {
  test('unknown keys are dropped and missing ones defaulted', () => {
    const settings = validateSettings({ activeMode: true, nonsense: 1 });
    assert.equal(settings.activeMode, true);
    assert.equal('nonsense' in settings, false);
    assert.equal(settings.delayBeforeClean, DEFAULT_SETTINGS.delayBeforeClean);
  });

  test('numbers are clamped and coerced from strings', () => {
    assert.equal(validateSettings({ delayBeforeClean: 0 }).delayBeforeClean, 1);
    assert.equal(validateSettings({ delayBeforeClean: 99999999 }).delayBeforeClean, 2147483);
    assert.equal(validateSettings({ delayBeforeClean: '30' }).delayBeforeClean, 30);
    assert.equal(validateSettings({ notificationOnScreen: 50 }).notificationOnScreen, 10);
  });

  test('wrong types fall back to the default', () => {
    assert.equal(validateSettings({ activeMode: 'yes' }).activeMode, DEFAULT_SETTINGS.activeMode);
    assert.equal(validateSettings({ delayBeforeClean: 'abc' }).delayBeforeClean, 15);
    assert.deepEqual(validateSettings(null), DEFAULT_SETTINGS);
  });
});

// A configuration at the scale a real one reaches has to fit storage.sync, which splits it
// across items of at most 8 KB.  The shape is built here rather than read from anyone's export,
// so the measurement runs everywhere and no personal browsing list lives in the repository.
describe('a configuration at realistic scale fits storage.sync', () => {
  /**
   * Roughly what a long-standing setup looks like: a large default keep-list, one big
   * container, a handful of medium ones and a tail of small ones.  Domain names are given
   * realistic lengths, since the quota counts bytes.
   */
  const realisticConfig = () => {
    const words = ['news', 'shop', 'mail', 'cloud', 'login', 'static', 'cdn', 'media', 'account', 'secure'];
    const suffixes = ['com', 'org', 'net', 'co.uk', 'co.il', 'de'];
    const domain = (index) =>
      `${words[index % words.length]}${index}example${index % 7}.${suffixes[index % suffixes.length]}`;

    const config = emptyConfig();
    for (let i = 0; i < 300; i++) config.keepOutsideContainers.push(`*.${domain(i)}`);

    const sizes = { Google: 187, Amazon: 73, Gmail: 48, Alibaba: 42, Facebook: 44, Finance: 18, News: 6 };
    let seed = 1000;
    for (const [name, size] of Object.entries(sizes)) {
      config.containers[name] = { keepCookies: true, domains: [] };
      for (let i = 0; i < size; i++) config.containers[name].domains.push(`*.${domain(seed++)}`);
    }
    for (const name of ['Reddit', 'Twitter', 'Netflix', 'Spotify', 'Deezer', 'Discord', 'LinkedIn', 'Ebay']) {
      config.containers[name] = { keepCookies: true, domains: [`*.${domain(seed++)}`, `*.${domain(seed++)}`] };
    }
    config.containers.Throwaway = { keepCookies: false, domains: [`*.${domain(seed++)}`] };
    return config;
  };

  test('it is the size a real configuration reaches', () => {
    const config = realisticConfig();

    assert.equal(Object.keys(config.containers).length, 16);
    assert.ok(configToRules(config).length > 400, 'a few hundred assignment patterns');
    assert.ok(config.keepOutsideContainers.length >= 300, 'plus a large keep-list');
  });

  test('it serialises within every quota, with the usage reported', () => {
    const config = realisticConfig();
    const items = configToItems(config, DEFAULT_SETTINGS);
    const usage = assertFitsQuota(items);
    console.log(
      `    realistic config: ${configToRules(config).length} assignment patterns, ` +
        `${usage.items} sync items, ${usage.bytes} of ${SYNC_QUOTA.BYTES} bytes ` +
        `(${Math.round((usage.bytes / SYNC_QUOTA.BYTES) * 100)}%)`,
    );
    assert.ok(usage.bytes < SYNC_QUOTA.BYTES);
    assert.ok(usage.items < SYNC_QUOTA.ITEMS);
  });

  test('it round-trips through storage items unchanged', () => {
    const config = realisticConfig();
    assert.deepEqual(itemsToConfig(configToItems(config, DEFAULT_SETTINGS)).config, config);
  });

  test('no single chunk exceeds the per-item limit', () => {
    const usage = quotaUsage(configToItems(realisticConfig(), DEFAULT_SETTINGS));
    assert.deepEqual(usage.oversized, []);
  });
});

// A configuration written before the keep-list moved out of the container map stored it as a
// container named "Default".  Reading is tolerant of that, so an existing profile keeps
// working and the next write stores the new shape; there is no migration step to run.
describe('reading a configuration written under the older shape', () => {
  /** Items as the previous version wrote them: one blob, "Default" among the containers. */
  const legacyItems = () => ({
    meta: { schemaVersion: 1, lastWrite: 1, chunks: 1 },
    settings: DEFAULT_SETTINGS,
    containers: [
      { name: 'Default', keepCookies: true },
      { name: 'Google', keepCookies: true },
      { name: 'Throwaway', keepCookies: false },
    ],
    d_0: [
      '*.archlinux.org\tDefault',
      'news.ycombinator.com\tDefault',
      '*.google.com\tGoogle',
      '*.tracker.test\tThrowaway',
    ].join('\n'),
  });

  test('the old "Default" container becomes the keep-list', () => {
    const { config } = itemsToConfig(legacyItems());
    assert.deepEqual(config.keepOutsideContainers, ['*.archlinux.org', 'news.ycombinator.com']);
  });

  test('it is no longer a container', () => {
    const { config } = itemsToConfig(legacyItems());
    assert.equal('Default' in config.containers, false);
    assert.deepEqual(Object.keys(config.containers).sort(), ['Google', 'Throwaway']);
  });

  test('the other containers come through untouched', () => {
    const { config } = itemsToConfig(legacyItems());
    assert.deepEqual(config.containers.Google, { keepCookies: true, domains: ['*.google.com'] });
    assert.deepEqual(config.containers.Throwaway, { keepCookies: false, domains: ['*.tracker.test'] });
  });

  test('those entries never become assignment rules', () => {
    const { config } = itemsToConfig(legacyItems());
    const { rules, keep } = compileConfig(config);
    assert.equal(rules.some((rule) => rule.container === 'Default'), false);
    assert.equal(keep.get('Default').mode, KeepMode.LIST);
    assert.equal(keep.get('Default').patterns.length, 2);
  });

  test('writing it back stores the new shape, and that round-trips', () => {
    const { config } = itemsToConfig(legacyItems());
    const rewritten = configToItems(config, DEFAULT_SETTINGS);

    assert.equal(rewritten.meta.schemaVersion, 2);
    assert.equal(rewritten.containers.some((entry) => entry.name === 'Default'), false);
    assert.equal(typeof rewritten.k_0, 'string');
    assert.deepEqual(itemsToConfig(rewritten).config, config);
  });
});

// Clearing a container's box in the settings page is how a container leaves the configuration,
// now that there is no button for it.  What it leaves behind has to go too - but only when it
// genuinely says nothing.
describe('pruneEmptyContainers', () => {
  test('an entry with no domains and no kept cookies is dropped', () => {
    const config = {
      containers: {
        Google: { keepCookies: true, domains: ['*.google.com'] },
        Throwaway: { keepCookies: false, domains: [] },
      },
      keepOutsideContainers: [],
    };
    assert.deepEqual(Object.keys(pruneEmptyContainers(config).containers), ['Google']);
  });

  // "Keep everything that ends up here" is a real instruction, not an empty entry
  test('an entry with no domains but keeping cookies is left alone', () => {
    const config = {
      containers: { Manual: { keepCookies: true, domains: [] } },
      keepOutsideContainers: [],
    };
    assert.deepEqual(pruneEmptyContainers(config).containers, {
      Manual: { keepCookies: true, domains: [] },
    });
  });

  test('entries with domains are left alone whichever way the switch is set', () => {
    const config = {
      containers: {
        Keep: { keepCookies: true, domains: ['a.test'] },
        Clean: { keepCookies: false, domains: ['b.test'] },
      },
      keepOutsideContainers: [],
    };
    assert.deepEqual(pruneEmptyContainers(config).containers, config.containers);
  });

  test('the keep-list is untouched, and the input is not modified', () => {
    const config = {
      containers: { Gone: { keepCookies: false, domains: [] } },
      keepOutsideContainers: ['*.archlinux.org'],
    };
    const snapshot = JSON.stringify(config);
    const pruned = pruneEmptyContainers(config);

    assert.deepEqual(pruned.keepOutsideContainers, ['*.archlinux.org']);
    assert.equal(JSON.stringify(config), snapshot);
  });

  // A pruned entry and no entry at all must mean the same thing to the cleanup engine
  test('pruning does not change what the configuration does', () => {
    const withEmpty = {
      containers: { Throwaway: { keepCookies: false, domains: [] } },
      keepOutsideContainers: [],
    };
    const before = compileConfig(withEmpty);
    const after = compileConfig(pruneEmptyContainers(withEmpty));

    assert.deepEqual(before.rules, after.rules);
    // Both say the same thing about that container: nothing is kept there
    assert.equal(before.keep.get('Throwaway').mode, KeepMode.NONE);
    assert.equal(after.keep.get('Throwaway'), undefined);
  });
});
