/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// The backup payload: the whole configuration as one JSON document, for keeping a copy
// outside the browser.  storage.sync only leaves the machine when the profile is signed into
// a Firefox Account, so without one an uninstall takes the configuration with it.
//
// Pure, so the shape and its validation are tested without a browser.

import { emptyConfig } from './config.js';
import { validateSettings } from './settings.js';

/** Bumped only if the payload stops being readable by an older version. */
export const BACKUP_FORMAT = 1;

/** The backup document, as pretty JSON. */
export function toBackup({ config, settings, version }) {
  return JSON.stringify(
    {
      format: BACKUP_FORMAT,
      addon: 'Container Cookies Manager',
      addonVersion: version ?? null,
      exportedAt: new Date().toISOString(),
      config,
      settings,
    },
    null,
    2,
  );
}

/**
 * Read a backup document back.  Returns { config, settings }.
 *
 * Throws on anything it cannot make sense of rather than silently restoring a half-understood
 * configuration: a backup is restored precisely when the real one is already lost, so quietly
 * loading an empty one is the worst available outcome.
 */
export function fromBackup(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`That is not JSON: ${error.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('A backup is a JSON object; got ' + (Array.isArray(parsed) ? 'an array' : typeof parsed));
  }
  if (parsed.format !== BACKUP_FORMAT) {
    throw new Error(`Unknown backup format ${JSON.stringify(parsed.format)}; this version reads format ${BACKUP_FORMAT}`);
  }

  const source = parsed.config;
  if (!source || typeof source !== 'object') {
    throw new Error('The backup has no "config"');
  }
  if (source.containers !== undefined && (typeof source.containers !== 'object' || Array.isArray(source.containers))) {
    throw new Error('"config.containers" must be an object keyed by container name');
  }
  if (source.keepOutsideContainers !== undefined && !Array.isArray(source.keepOutsideContainers)) {
    throw new Error('"config.keepOutsideContainers" must be an array of patterns');
  }

  const config = emptyConfig();
  for (const [name, entry] of Object.entries(source.containers ?? {})) {
    if (!entry || typeof entry !== 'object') throw new Error(`Container "${name}" is not an object`);
    if (entry.domains !== undefined && !Array.isArray(entry.domains)) {
      throw new Error(`Container "${name}" has a "domains" that is not an array`);
    }
    config.containers[name] = {
      keepCookies: entry.keepCookies !== false,
      domains: (entry.domains ?? []).map(String).map((p) => p.trim()).filter(Boolean),
    };
  }
  config.keepOutsideContainers = (source.keepOutsideContainers ?? [])
    .map(String)
    .map((pattern) => pattern.trim())
    .filter(Boolean);

  return { config, settings: validateSettings(parsed.settings) };
}

/** A one-line summary of what a backup holds, for confirming before restoring it. */
export function describeBackup({ config }) {
  const containers = Object.keys(config.containers ?? {}).length;
  const patterns = Object.values(config.containers ?? {}).reduce((sum, e) => sum + (e.domains?.length ?? 0), 0);
  const keep = (config.keepOutsideContainers ?? []).length;
  return (
    `${containers} container${containers === 1 ? '' : 's'} holding ${patterns} pattern${patterns === 1 ? '' : 's'}, ` +
    `and ${keep} on the keep-list outside containers`
  );
}
