/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// Backing the configuration up and reading it back.  A backup is restored exactly when the
// real configuration is already gone, so quietly accepting a damaged one is the worst thing
// this code could do; most of these tests are about refusing clearly rather than guessing.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKUP_FORMAT, describeBackup, fromBackup, toBackup } from '../shared/backup.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

const CONFIG = {
  containers: {
    Google: { keepCookies: true, domains: ['*.google.com', 'youtube.com'] },
    Throwaway: { keepCookies: false, domains: ['*.tracker.test'] },
  },
  keepOutsideContainers: ['*.archlinux.org', 'news.ycombinator.com'],
};

describe('toBackup', () => {
  test('a configuration round-trips unchanged', () => {
    const { config, settings } = fromBackup(toBackup({ config: CONFIG, settings: DEFAULT_SETTINGS }));
    assert.deepEqual(config, CONFIG);
    assert.deepEqual(settings, DEFAULT_SETTINGS);
  });

  test('it is readable JSON carrying its own provenance', () => {
    const parsed = JSON.parse(toBackup({ config: CONFIG, settings: DEFAULT_SETTINGS, version: '0.2.2' }));
    assert.equal(parsed.format, BACKUP_FORMAT);
    assert.equal(parsed.addonVersion, '0.2.2');
    assert.match(parsed.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
    // Pretty-printed, so it survives a glance in an editor
    assert.ok(toBackup({ config: CONFIG, settings: DEFAULT_SETTINGS }).includes('\n  '));
  });

  test('an empty configuration round-trips too', () => {
    const empty = { containers: {}, keepOutsideContainers: [] };
    assert.deepEqual(fromBackup(toBackup({ config: empty, settings: DEFAULT_SETTINGS })).config, empty);
  });
});

describe('fromBackup', () => {
  const backup = (overrides) =>
    JSON.stringify({ format: BACKUP_FORMAT, config: CONFIG, settings: DEFAULT_SETTINGS, ...overrides });

  test('settings are validated, not trusted', () => {
    const { settings } = fromBackup(backup({ settings: { delayBeforeClean: 0, nonsense: true } }));
    assert.equal(settings.delayBeforeClean, 1); // clamped
    assert.equal('nonsense' in settings, false);
    assert.equal(settings.activeMode, DEFAULT_SETTINGS.activeMode); // missing keys defaulted
  });

  test('patterns are trimmed and blanks dropped', () => {
    const { config } = fromBackup(
      backup({
        config: {
          containers: { Work: { keepCookies: true, domains: ['  a.test  ', '', '   '] } },
          keepOutsideContainers: [' b.test ', ''],
        },
      }),
    );
    assert.deepEqual(config.containers.Work.domains, ['a.test']);
    assert.deepEqual(config.keepOutsideContainers, ['b.test']);
  });

  test('keepCookies defaults to true, and only an explicit false turns it off', () => {
    const { config } = fromBackup(
      backup({ config: { containers: { A: { domains: [] }, B: { keepCookies: false, domains: [] } } } }),
    );
    assert.equal(config.containers.A.keepCookies, true);
    assert.equal(config.containers.B.keepCookies, false);
  });

  test('a missing keep-list or container map is an empty one, not a failure', () => {
    const { config } = fromBackup(backup({ config: {} }));
    assert.deepEqual(config, { containers: {}, keepOutsideContainers: [] });
  });

  for (const [label, text, pattern] of [
    ['not JSON at all', 'hello', /not JSON/],
    ['JSON that is not an object', '[1,2]', /is a JSON object/],
    ['a bare string', '"nope"', /is a JSON object/],
    ['an unknown format', '{"format":99,"config":{}}', /Unknown backup format/],
    ['no format at all', '{"config":{}}', /Unknown backup format/],
    ['no config', `{"format":${BACKUP_FORMAT}}`, /has no "config"/],
    ['containers as an array', `{"format":${BACKUP_FORMAT},"config":{"containers":[]}}`, /keyed by container name/],
    ['a keep-list that is not a list', `{"format":${BACKUP_FORMAT},"config":{"keepOutsideContainers":"a.test"}}`, /must be an array/],
    ['a container that is not an object', `{"format":${BACKUP_FORMAT},"config":{"containers":{"A":7}}}`, /is not an object/],
    ['domains that are not a list', `{"format":${BACKUP_FORMAT},"config":{"containers":{"A":{"domains":"x"}}}}`, /not an array/],
  ]) {
    test(`refuses ${label}, and says why`, () => {
      assert.throws(() => fromBackup(text), pattern);
    });
  }
});

describe('describeBackup', () => {
  test('counts what is there, for confirming before replacing anything', () => {
    assert.equal(describeBackup({ config: CONFIG }), '2 containers holding 3 patterns, and 2 on the keep-list outside containers');
  });

  test('singulars read correctly', () => {
    const one = { containers: { A: { keepCookies: true, domains: ['a.test'] } }, keepOutsideContainers: ['b.test'] };
    assert.equal(describeBackup({ config: one }), '1 container holding 1 pattern, and 1 on the keep-list outside containers');
  });

  test('an empty configuration describes itself without throwing', () => {
    assert.equal(describeBackup({ config: {} }), '0 containers holding 0 patterns, and 0 on the keep-list outside containers');
  });
});
