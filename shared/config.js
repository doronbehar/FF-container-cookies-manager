/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// The configuration: which container each domain opens in, and whose cookies are kept.
//
//   {
//     containers: {
//       "Google":    { keepCookies: true,  domains: ["*.google.com"] },
//       "Throwaway": { keepCookies: false, domains: ["*.tracker.test"] },
//     },
//     keepOutsideContainers: ["*.archlinux.org", "news.ycombinator.com"],
//   }
//
// A domain on a container's list opens in that container.  A domain on no list opens outside
// every container.
//
// The two halves govern cookies differently, which is why they are stored apart rather than as
// one map with a flag that means nothing in one case:
//
//   - A container is all or nothing.  keepCookies true keeps *every* cookie in its jar,
//     whatever domain set it; false cleans every one.  Its domain list says only what opens
//     there, so a service spread over several domains - Google's, say - keeps the cookies of
//     all of them without listing any.
//   - Outside every container there is no jar to take wholesale, so keepOutsideContainers is a
//     keep-list: those domains keep their cookies and everything else is cleaned.  That is what
//     keeps ordinary browsing swept.
//
// storage.sync is the source of truth.  Firefox enforces 8192 bytes per item, 102400 bytes in
// total and 512 items, measured as the JSON of the value plus the key, so each list is
// serialised into a blob and split across items.  storage.local holds a mirror so a restarted
// event page can read the compiled rules without waiting on the network.

import { DEFAULT_CONTAINER, RESERVED_NAMES } from './rules.js';
import { deduplicateRules, sortRules } from './sorting.js';
import { DEFAULT_SETTINGS, validateSettings } from './settings.js';

export const SCHEMA_VERSION = 2;

/** How a container's jar is treated when a cleanup runs. */
export const KeepMode = Object.freeze({
  /** Every cookie in the jar is kept. */
  ALL: 'all',
  /** Every cookie in the jar is cleaned. */
  NONE: 'none',
  /** Only the cookies of listed domains are kept.  Outside every container. */
  LIST: 'list',
});

/** Firefox's storage.sync quotas (also Chrome's). */
export const SYNC_QUOTA = Object.freeze({
  BYTES: 102400,
  BYTES_PER_ITEM: 8192,
  ITEMS: 512,
});

/** Leaves room under the per-item limit for the key and a little headroom. */
const CHUNK_BUDGET = SYNC_QUOTA.BYTES_PER_ITEM - 256;

const CHUNK_PREFIX = 'd_';
const KEEP_PREFIX = 'k_';
const KEY_META = 'meta';
const KEY_SETTINGS = 'settings';
const KEY_CONTAINERS = 'containers';
const MIRROR_KEY = 'configMirror';

/**
 * Drop container entries that say nothing: no domains, and not keeping cookies.  Such an entry
 * is indistinguishable from having no entry at all - both mean nothing opens there and its
 * cookies are cleaned - so keeping it would only spend sync quota and leave the Containers tab
 * showing a configured container that configures nothing.
 *
 * An entry with no domains but keeping cookies is NOT empty in this sense: it says "keep
 * everything that ends up in this container", which is a real instruction for a container you
 * only ever open by hand.
 */
export function pruneEmptyContainers(config) {
  const containers = {};
  for (const [name, entry] of Object.entries(config.containers ?? {})) {
    const saysNothing = (entry.domains ?? []).length === 0 && entry.keepCookies === false;
    if (!saysNothing) containers[name] = entry;
  }
  return { ...config, containers };
}

/** A configuration with nothing in it. */
export function emptyConfig() {
  return { containers: {}, keepOutsideContainers: [] };
}

/** The bytes an item costs against the sync quota: its key plus its JSON-encoded value. */
export function itemSize(key, value) {
  return key.length + JSON.stringify(value).length;
}

/** The config's rules as a flat, ordered array of { pattern, container }. */
export function configToRules(config) {
  const rules = [];
  for (const [container, entry] of Object.entries(config.containers ?? {})) {
    for (const pattern of entry.domains || []) {
      rules.push({ pattern, container });
    }
  }
  return rules;
}

/**
 * The config compiled for lookups: rules in match order, and how each cookie store's jar is
 * treated.  Returns { rules, keep, conflicts, duplicates }.
 *
 * `keep` is keyed by the name of a cookie store, which is why the default store appears in it
 * under DEFAULT_CONTAINER: unlike in the stored configuration, that *is* a real store, and the
 * cleanup engine asks about it the same way it asks about any other.
 */
export function compileConfig(config) {
  const { rules, duplicates, conflicts } = deduplicateRules(configToRules(config));

  const keep = new Map();
  for (const [container, entry] of Object.entries(config.containers ?? {})) {
    keep.set(container, { mode: entry.keepCookies === false ? KeepMode.NONE : KeepMode.ALL });
  }
  keep.set(DEFAULT_CONTAINER, {
    mode: KeepMode.LIST,
    patterns: config.keepOutsideContainers ?? [],
  });

  return { rules: sortRules(rules), keep, duplicates, conflicts };
}

/** The containers' domain lists as one newline-delimited "pattern\tContainer" blob. */
export function serializeDomains(config) {
  const lines = [];
  for (const [container, entry] of Object.entries(config.containers ?? {})) {
    for (const pattern of entry.domains || []) {
      lines.push(`${pattern}\t${container}`);
    }
  }
  return lines.join('\n');
}

/**
 * Parse a "pattern\tContainer" blob back into { container: [patterns] }.
 *
 * Lines naming the default container come from a configuration written before the keep-list
 * was stored separately; they are returned under that name and the caller moves them.
 */
export function parseDomains(blob) {
  const byContainer = {};
  for (const line of (blob || '').split('\n')) {
    if (!line.trim()) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) continue; // a line without a container is not a rule
    const pattern = line.slice(0, tab).trim();
    const container = line.slice(tab + 1).trim();
    if (!pattern || !container) continue;
    (byContainer[container] ||= []).push(pattern);
  }
  return byContainer;
}

/** The keep-list as one pattern per line. */
export function serializeKeepList(config) {
  return (config.keepOutsideContainers ?? []).join('\n');
}

/** Parse a one-pattern-per-line keep-list. */
export function parseKeepList(blob) {
  return (blob || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * Split a blob into storage items small enough for the per-item quota, measuring the real
 * JSON length rather than estimating it (tabs and newlines double in JSON).  Splits only on
 * line boundaries.  Throws if a single line cannot fit.
 */
export function chunkBlob(blob, { prefix = CHUNK_PREFIX, budget = CHUNK_BUDGET } = {}) {
  if (!blob) return {};
  const chunks = {};
  let index = 0;
  let current = '';

  const flush = () => {
    if (current === '') return;
    chunks[`${prefix}${index}`] = current;
    index++;
    current = '';
  };

  for (const line of blob.split('\n')) {
    const candidate = current === '' ? line : `${current}\n${line}`;
    if (itemSize(`${prefix}${index}`, candidate) <= budget) {
      current = candidate;
      continue;
    }
    flush();
    if (itemSize(`${prefix}${index}`, line) > budget) {
      throw new Error(
        `Pattern "${line.split('\t')[0]}" is too long to store: one line must fit in ${budget} bytes`,
      );
    }
    current = line;
  }
  flush();
  return chunks;
}

/**
 * Rejoin d_0, d_1, ... in numeric order into the original blob.
 *
 * `count` is how many chunks the blob has, from meta.chunks.  It matters because a write that
 * shrinks the list leaves higher-numbered chunks behind until they are removed, and reading
 * them would append stale rules.  Without a count - a configuration written before meta
 * carried one - every chunk present is used.
 */
export function unchunkBlob(items, count, prefix = CHUNK_PREFIX) {
  let keys = Object.keys(items)
    .filter((key) => key.startsWith(prefix))
    .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));

  if (Number.isInteger(count)) {
    keys = keys.filter((key) => Number(key.slice(prefix.length)) < count);
  }
  return keys.map((key) => items[key]).join('\n');
}

/** Every storage.sync item the config serialises to, as a plain object. */
export function configToItems(config, settings) {
  const containers = Object.entries(config.containers ?? {}).map(([name, entry]) => ({
    name,
    keepCookies: entry.keepCookies !== false,
  }));

  const domains = chunkBlob(serializeDomains(config), { prefix: CHUNK_PREFIX });
  const keepList = chunkBlob(serializeKeepList(config), { prefix: KEEP_PREFIX });

  return {
    // The chunk counts are what make a write atomic for readers: they are set in the same
    // operation as the chunks themselves, so a reader either sees the old counts with the old
    // chunks or the new counts with the new ones, never a half-written list
    [KEY_META]: {
      schemaVersion: SCHEMA_VERSION,
      lastWrite: Date.now(),
      chunks: Object.keys(domains).length,
      keepChunks: Object.keys(keepList).length,
    },
    [KEY_SETTINGS]: validateSettings(settings),
    [KEY_CONTAINERS]: containers,
    ...domains,
    ...keepList,
  };
}

/**
 * Rebuild { config, settings } from a storage.sync snapshot.
 *
 * A configuration written before the keep-list moved out kept it as a container named
 * "Default", so anything found under that name is folded into keepOutsideContainers.  No
 * version check is needed: reading is simply tolerant, and the next write stores the new shape.
 */
export function itemsToConfig(items) {
  const meta = items[KEY_META] ?? {};
  const assigned = parseDomains(unchunkBlob(items, meta.chunks, CHUNK_PREFIX));
  const keepOutsideContainers = parseKeepList(unchunkBlob(items, meta.keepChunks, KEEP_PREFIX));

  const containers = {};
  for (const entry of items[KEY_CONTAINERS] || []) {
    if (!entry || !entry.name || entry.name === DEFAULT_CONTAINER) continue;
    containers[entry.name] = { keepCookies: entry.keepCookies !== false, domains: [] };
  }

  for (const [name, patterns] of Object.entries(assigned)) {
    if (name === DEFAULT_CONTAINER) {
      // Written under the older shape; it was never an assignment list
      for (const pattern of patterns) {
        if (!keepOutsideContainers.includes(pattern)) keepOutsideContainers.push(pattern);
      }
      continue;
    }
    containers[name] ||= { keepCookies: true, domains: [] };
    containers[name].domains = patterns;
  }

  return { config: { containers, keepOutsideContainers }, settings: validateSettings(items[KEY_SETTINGS]) };
}

/**
 * How much of the sync quota a config would use.  Returns the totals plus the items that are
 * individually too large, so the UI can say what is wrong before a write fails.
 */
export function quotaUsage(items) {
  const entries = Object.entries(items);
  const perItem = entries.map(([key, value]) => ({ key, bytes: itemSize(key, value) }));
  return {
    bytes: perItem.reduce((sum, item) => sum + item.bytes, 0),
    items: entries.length,
    oversized: perItem.filter((item) => item.bytes > SYNC_QUOTA.BYTES_PER_ITEM),
    perItem,
  };
}

/** Throw a readable error when a config cannot be stored. */
export function assertFitsQuota(items) {
  const usage = quotaUsage(items);
  if (usage.oversized.length > 0) {
    const names = usage.oversized.map((item) => `${item.key} (${item.bytes} bytes)`).join(', ');
    throw new Error(`Too large for storage.sync, ${SYNC_QUOTA.BYTES_PER_ITEM} bytes per item: ${names}`);
  }
  if (usage.bytes > SYNC_QUOTA.BYTES) {
    throw new Error(
      `Configuration is ${usage.bytes} bytes, over the ${SYNC_QUOTA.BYTES}-byte storage.sync limit. Remove some domains.`,
    );
  }
  if (usage.items > SYNC_QUOTA.ITEMS) {
    throw new Error(`Configuration needs ${usage.items} storage items, over the limit of ${SYNC_QUOTA.ITEMS}.`);
  }
  return usage;
}

/**
 * Where this exact pattern is already listed: a container name, DEFAULT_CONTAINER when it is
 * on the keep-list outside containers, or null.  Matching is on the pattern text,
 * case-insensitively, as the rest of the configuration compares them.
 */
export function patternOwner(pattern, config) {
  const needle = (pattern || '').trim().toLowerCase();
  if (!needle) return null;

  for (const [container, entry] of Object.entries(config.containers ?? {})) {
    for (const candidate of entry.domains || []) {
      if (candidate.trim().toLowerCase() === needle) return container;
    }
  }
  for (const candidate of config.keepOutsideContainers ?? []) {
    if (candidate.trim().toLowerCase() === needle) return DEFAULT_CONTAINER;
  }
  return null;
}

/** Container names that cannot be created in Firefox. */
export function isReservedName(name) {
  return RESERVED_NAMES.has(name);
}

// ---------------------------------------------------------------------------
// Browser-backed reads and writes.  Everything above is pure and unit-tested.
// ---------------------------------------------------------------------------

/**
 * Read the config from storage.sync, falling back to the storage.local mirror when sync has
 * nothing yet (a fresh profile, or a profile that has never signed in).
 */
export async function loadConfig() {
  const items = await browser.storage.sync.get(null);
  if (items && Object.keys(items).length > 0) {
    return { ...itemsToConfig(items), source: 'sync' };
  }

  const local = await browser.storage.local.get(MIRROR_KEY);
  if (local[MIRROR_KEY]) {
    return { ...itemsToConfig(local[MIRROR_KEY]), source: 'mirror' };
  }

  return { config: emptyConfig(), settings: { ...DEFAULT_SETTINGS }, source: 'empty' };
}

/**
 * Write the config to storage.sync, touching only the items that changed and removing
 * chunks that are no longer needed, then refresh the storage.local mirror.
 */
export async function saveConfig(config, settings) {
  const items = configToItems(config, settings);
  assertFitsQuota(items);

  const existing = await browser.storage.sync.get(null);
  const changed = {};
  for (const [key, value] of Object.entries(items)) {
    if (key === KEY_META) continue; // written below, once, with the rest
    if (JSON.stringify(existing[key]) !== JSON.stringify(value)) changed[key] = value;
  }

  const stale = Object.keys(existing).filter(
    (key) => (key.startsWith(CHUNK_PREFIX) || key.startsWith(KEEP_PREFIX)) && !(key in items),
  );

  if (Object.keys(changed).length === 0 && stale.length === 0) return { written: [], removed: [] };

  changed[KEY_META] = items[KEY_META];

  // One set() for the chunks and the count together.  A set is atomic, so no reader - this
  // page, the background's own storage listener, or another device - can observe the list
  // half-written.  Chunks left over from a longer list are removed afterwards; meta.chunks
  // already excludes them, so they are inert in the meantime.
  await browser.storage.sync.set(changed);
  if (stale.length > 0) await browser.storage.sync.remove(stale);
  await browser.storage.local.set({ [MIRROR_KEY]: items });

  return { written: Object.keys(changed), removed: stale };
}

/** Refresh the storage.local mirror from a storage.sync snapshot. */
export async function refreshMirror() {
  const items = await browser.storage.sync.get(null);
  await browser.storage.local.set({ [MIRROR_KEY]: items });
  return items;
}
