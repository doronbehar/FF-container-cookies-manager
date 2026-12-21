/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * Ported from FF-Auto-Containers (https://github.com/Shajirr/FF-Auto-Containers),
 * copyright (C) shajirr, licensed under version 3 of the GNU General Public License.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// The domain hop tracker: a recorder for working out which intermediary domains a login or
// payment flow passes through, so they can be assigned to the same container as the site
// that needs them.  Start it, perform the flow, stop it, and the options page lists each hop
// with a one-click "add to this container" button.
//
// It tracks main-frame navigations on its own, independently of the assignment engine, so it
// records what actually happened rather than what the rules decided.

import { DEFAULT_CONTAINER, DEFAULT_STORE_ID, getDomain } from '../shared/rules.js';
import { createLogger } from '../shared/log.js';
import { nameForStoreId } from './containers.js';

const logDebug = createLogger('Hops');

const STORAGE_KEY = 'domainHops';
const RECORDING_KEY = 'isRecordingHops';

/** Oldest entries are dropped past this many. */
const MAX_HOPS = 50;

/** The last domain seen per tab, kept only for the tracker. */
const trackerTabDomains = new Map();

/** Whether recording is on.  Cached per event page, refreshed from storage. */
let recording = null;

/** Recordings and the tracker state live in storage.local: they are diagnostics, not config. */
export async function isRecording() {
  if (recording === null) {
    const items = await browser.storage.local.get(RECORDING_KEY);
    recording = items[RECORDING_KEY] === true;
  }
  return recording;
}

/** Begin recording, discarding whatever the last session recorded. */
export async function startRecording() {
  recording = true;
  trackerTabDomains.clear();
  await browser.storage.local.set({ [RECORDING_KEY]: true, [STORAGE_KEY]: [] });
  logDebug('Recording started');
}

/** Stop recording and hand back what was recorded. */
export async function stopRecording() {
  recording = false;
  await browser.storage.local.set({ [RECORDING_KEY]: false });
  logDebug('Recording stopped');
  return getHops();
}

/** The recorded hops, oldest first. */
export async function getHops() {
  const items = await browser.storage.local.get(STORAGE_KEY);
  return items[STORAGE_KEY] || [];
}

/** Discard the recorded hops. */
export async function clearHops() {
  await browser.storage.local.set({ [STORAGE_KEY]: [] });
}

/** Note that recording was switched on or off somewhere else. */
export function setRecordingFlag(value) {
  recording = value === true;
}

/**
 * Record one cross-domain navigation.  The container is stored by name so the options page
 * can offer to add the destination to it; the default container and unknown stores are
 * recorded as null, because there is nothing useful to add them to.
 */
async function recordHop(fromDomain, toDomain, tabId, cookieStoreId) {
  const container = await nameForStoreId(cookieStoreId);
  const entry = {
    time: Date.now(),
    from: fromDomain || '(new tab)',
    to: toDomain,
    container: container && container !== DEFAULT_CONTAINER ? container : null,
  };

  const hops = await getHops();
  hops.push(entry);
  while (hops.length > MAX_HOPS) hops.shift();
  await browser.storage.local.set({ [STORAGE_KEY]: hops });
  logDebug(`${entry.from} -> ${entry.to}${entry.container ? ` (in ${entry.container})` : ''}`);
}

/**
 * webNavigation.onBeforeNavigate, main frame only.  Works out the domain the tab is coming
 * from: from its own record, or from the tab's current URL, or from the tab that opened it.
 */
export async function onBeforeNavigate(details) {
  if (details.frameId !== 0) return;
  if (!(await isRecording())) return;

  const toDomain = getDomain(details.url);
  if (!toDomain) return;

  const tab = await browser.tabs.get(details.tabId).catch(() => null);

  let fromDomain = trackerTabDomains.get(details.tabId);
  if (fromDomain === undefined) {
    fromDomain = getDomain(tab?.url);
    if (!fromDomain && tab?.openerTabId !== undefined) {
      const opener = await browser.tabs.get(tab.openerTabId).catch(() => null);
      fromDomain = getDomain(opener?.url) || '';
    }
  }

  trackerTabDomains.set(details.tabId, toDomain);
  if (fromDomain === toDomain) return; // not a hop

  await recordHop(fromDomain, toDomain, details.tabId, tab?.cookieStoreId ?? DEFAULT_STORE_ID);
}

/** Forget a tab that has gone. */
export function onTabRemoved(tabId) {
  trackerTabDomains.delete(tabId);
}
