/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// Containers by name.  The configuration names containers, Firefox identifies them by
// cookieStoreId, and it allows two containers to share a name.  A shared name makes the
// configuration ambiguous, so the extension refuses to act at all until it is resolved -
// rather than silently picking the first match, which is what FF-Auto-Containers does.

import { DEFAULT_CONTAINER, DEFAULT_STORE_ID, IGNORE_CONTAINER } from '../shared/rules.js';

/** Resolved container state, rebuilt whenever Firefox's container list changes. */
let identities = null;

/** Container names that more than one container uses.  Non-empty means the add-on is inert. */
let duplicateNames = [];

/**
 * Containers currently being created, by name.  Two navigations to the same unseen container
 * arrive back to back, and creating it twice would give Firefox two containers with one name
 * - which is exactly the state the add-on refuses to run in.  Concurrent callers share one
 * creation.
 */
const pendingCreations = new Map();

/**
 * Re-read Firefox's containers.  Returns { byName, byStoreId, duplicateNames }.
 * byName maps a name to its single cookieStoreId; a duplicated name is left out of it.
 */
export async function refreshContainers() {
  const list = await browser.contextualIdentities.query({});

  const seen = new Map(); // name -> [cookieStoreId]
  for (const identity of list) {
    const ids = seen.get(identity.name) || [];
    ids.push(identity.cookieStoreId);
    seen.set(identity.name, ids);
  }

  const byName = new Map();
  const byStoreId = new Map([
    [DEFAULT_STORE_ID, DEFAULT_CONTAINER],
    ['firefox-private', 'Private'],
  ]);
  const duplicates = [];

  for (const [name, ids] of seen) {
    if (ids.length > 1) {
      duplicates.push({ name, cookieStoreIds: ids });
      // Deliberately not added to byName: the name does not identify one container
    } else {
      byName.set(name, ids[0]);
    }
    for (const id of ids) byStoreId.set(id, name);
  }

  identities = { byName, byStoreId };
  duplicateNames = duplicates;
  return { byName, byStoreId, duplicateNames: duplicates };
}

/** The cached container state, re-reading Firefox's list if this page has not yet. */
export async function getContainers() {
  if (!identities) await refreshContainers();
  return { ...identities, duplicateNames };
}

/**
 * Whether the add-on must stand down: two or more containers share a name, so a rule naming
 * that container cannot be resolved to one cookie jar.
 */
export async function isInert() {
  const { duplicateNames: duplicates } = await getContainers();
  return duplicates.length > 0;
}

/** The duplicated names, for the badge, the notification and the settings banner. */
export async function getDuplicateNames() {
  const { duplicateNames: duplicates } = await getContainers();
  return duplicates;
}

/** The container name a cookie store belongs to, or null for an unknown store. */
export async function nameForStoreId(cookieStoreId) {
  const { byStoreId } = await getContainers();
  return byStoreId.get(cookieStoreId) ?? null;
}

/**
 * The cookieStoreId for a container name, creating the container if Firefox does not have
 * it yet.  "Default" resolves to the no-container store and "#Ignore" to null, since neither
 * is a real container.  Colour and icon are left to Firefox's defaults: they are not part of
 * the synced configuration, because Firefox syncs container appearance itself.
 */
export async function storeIdForName(name) {
  if (!name || name === DEFAULT_CONTAINER) return DEFAULT_STORE_ID;
  if (name === IGNORE_CONTAINER) return null;

  const { byName } = await getContainers();
  const existing = byName.get(name);
  if (existing) return existing;

  const inFlight = pendingCreations.get(name);
  if (inFlight) return inFlight;

  const creation = (async () => {
    // Re-check against Firefox itself: the cache may predate a container made elsewhere
    const [found] = await browser.contextualIdentities.query({ name });
    const identity = found ?? (await browser.contextualIdentities.create({ name, color: 'blue', icon: 'circle' }));
    // Keep the cache in step without a full re-query
    identities.byName.set(name, identity.cookieStoreId);
    identities.byStoreId.set(identity.cookieStoreId, name);
    return identity.cookieStoreId;
  })().finally(() => {
    pendingCreations.delete(name);
  });

  pendingCreations.set(name, creation);
  return creation;
}

/** Register the listeners that keep the cache and the inert flag current. */
export function watchContainers(onChange) {
  const handler = async () => {
    const state = await refreshContainers();
    if (onChange) await onChange(state);
  };
  browser.contextualIdentities.onCreated.addListener(handler);
  browser.contextualIdentities.onRemoved.addListener(handler);
  browser.contextualIdentities.onUpdated.addListener(handler);
}

/** Drop the cache, so the next read re-queries Firefox. */
export function invalidateContainers() {
  identities = null;
  duplicateNames = [];
  pendingCreations.clear();
}
