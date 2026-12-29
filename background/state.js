/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// The configuration, compiled for lookups and cached for the life of the event page.  An
// MV3 event page is unloaded when idle, so nothing here may be treated as durable: every
// entry point calls ensureReady() and the cache is rebuilt from storage after a wake-up.

import { compileConfig, loadConfig, refreshMirror, saveConfig } from '../shared/config.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';
import { getContainers, refreshContainers } from './containers.js';

let cache = null;
let loading = null;

/**
 * A write in progress.  Readers wait for it before being answered, because a cache that a
 * write is about to replace is worse than no cache: a message arriving mid-write would be
 * served the old value, and the page that sent it would render that over what the user just
 * did.  The write's own reads happen before the barrier is raised.
 */
let writing = null;

/** Build the cache from storage.  Concurrent callers share one load. */
async function load() {
  const { config, settings, source } = await loadConfig();
  const compiled = compileConfig(config);
  const containers = await getContainers();
  cache = { config, settings, compiled, containers, source };
  return cache;
}

/**
 * The state if it is already in memory, or null.  For callers that cannot await: the console
 * helpers build a one-line "copy(ccm.config())" out of this, and an expression containing
 * "await" is wrapped by the devtools console in a way that puts its copy() helper out of
 * scope.  Null while a write is in flight, so it can never hand back a configuration that is
 * halfway through being replaced.  Everything else should use ensureReady().
 */
export function peek() {
  return writing ? null : cache;
}

/**
 * The state without waiting for a write to finish.  Only a write itself may use this: it is
 * how the write reads what it is about to change without waiting on its own barrier.
 */
async function readNow() {
  if (cache) return cache;
  loading ||= load().finally(() => {
    loading = null;
  });
  return loading;
}

/**
 * The current state: { config, settings, compiled, containers, source }.
 * `compiled.rules` is the ordered rule list, `compiled.keep` the per-container keep-lists.
 */
export async function ensureReady() {
  // A cache a write is replacing is worse than no cache at all
  while (writing) await writing;
  return readNow();
}

/**
 * Run a write with the barrier raised for the whole of it.  The barrier goes up synchronously,
 * before the first await: a read slipping in between "write requested" and "barrier raised"
 * would be answered from the state being replaced, which is the bug this exists to prevent.
 * Writes are serialised behind one another so the last one wins predictably.
 */
function withWriteBarrier(write) {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const previous = writing;
  writing = barrier;

  return (async () => {
    try {
      if (previous) await previous;
      return await write();
    } finally {
      // Only the last writer clears it; one queued behind us owns it now
      if (writing === barrier) writing = null;
      release();
    }
  })();
}

/** Store a configuration and rebuild the cache from what landed.  Call inside a barrier. */
async function writeNow(config, settings) {
  const result = await saveConfig(config, settings);
  cache = null;
  loading = null;
  const next = await load();
  return { ...result, config: next.config, settings: next.settings };
}

/** A single setting, without forcing callers to destructure the whole state. */
export async function getSetting(name) {
  const { settings } = await ensureReady();
  return settings[name] ?? DEFAULT_SETTINGS[name];
}

/** Drop the cache so the next read rebuilds it from storage. */
export function invalidate() {
  cache = null;
}

/** Rebuild the cache now, after a change made elsewhere (the options page, sync, a popup). */
export async function reload() {
  cache = null;
  loading = null;
  return ensureReady();
}

/**
 * Persist a changed configuration and refresh the cache from it.  Returns
 * { written, removed, config, settings } - the state as stored, so a caller can show what
 * actually landed rather than what it asked for.
 */
export function updateConfig(config, settings) {
  return withWriteBarrier(async () => writeNow(config, settings ?? (await readNow()).settings));
}

/** Persist changed settings, leaving the configuration alone.  Returns the stored settings. */
export function updateSettings(partial) {
  return withWriteBarrier(async () => {
    const current = await readNow();
    const stored = await writeNow(current.config, { ...current.settings, ...partial });
    return stored.settings;
  });
}

/**
 * Keep the cache in step with changes from anywhere else.  A write by another device lands
 * as a storage.sync change; a write by our own options page lands the same way.
 */
export function watchStorage() {
  browser.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'sync') return;
    // Our own write rebuilds the cache itself; re-reading here would only add churn
    if (writing) return;
    await refreshMirror();
    invalidate();
    await ensureReady();
  });
}

/** Re-read Firefox's container list and rebuild the cached view of it. */
export async function reloadContainers() {
  const containers = await refreshContainers();
  if (cache) cache.containers = containers;
  return containers;
}
