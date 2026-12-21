/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * The cleanup triggers and the open-tab protection follow Cookie AutoDelete
 * (https://github.com/Cookie-AutoDelete/Cookie-AutoDelete), copyright (c) 2017-2022 Kenny Do
 * and CAD Team, licensed under MIT; see LICENSE.Cookie-AutoDelete.  Relicensed as part of
 * this combined work under version 3 of the GNU General Public License; see LICENSE.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.
 */

// Removing the cookies no container keeps.  Cleaning is event-driven: a tab closing or
// changing domain schedules a sweep, which runs after the configured delay.
//
// The delay is a browser.alarms alarm rather than a setTimeout.  Cookie AutoDelete uses
// setTimeout, which is fine in its persistent MV2 background page but would be lost here:
// an MV3 event page is unloaded when idle, and an alarm wakes it back up.

import { DEFAULT_CONTAINER, DEFAULT_STORE_ID, getSite } from '../shared/rules.js';
import { Reason, cookieHostname, getAllCookies, removeCookie, shouldCleanCookie } from '../shared/cookies.js';
import { createLogger } from '../shared/log.js';
import { getContainers, isInert } from './containers.js';
import { ensureReady } from './state.js';

const logDebug = createLogger('Cleanup');

export const CLEANUP_ALARM = 'cleanupDelay';

/** Cookie stores that exist whether or not any container does. */
const BASE_STORE_IDS = [DEFAULT_STORE_ID];

/** Private windows are never touched: their cookies go when the window closes. */
const PRIVATE_STORE_IDS = new Set(['firefox-private', 'private']);

/** Guards against two sweeps overlapping, which would double-count and double-remove. */
let sweepInProgress = null;

/**
 * The registrable domains with an open tab, grouped by container name.  A cookie is kept
 * when a tab in the *same* container still has its site open.
 */
export async function openSitesByContainer() {
  const [tabs, { byStoreId }] = await Promise.all([browser.tabs.query({}), getContainers()]);
  const sites = new Map();

  for (const tab of tabs) {
    if (!tab.url) continue;
    let hostname;
    try {
      hostname = new URL(tab.url).hostname;
    } catch {
      continue; // about:, moz-extension: and friends have no host to protect
    }
    if (!hostname) continue;

    const storeId = tab.cookieStoreId || DEFAULT_STORE_ID;
    const container = byStoreId.get(storeId) ?? DEFAULT_CONTAINER;
    if (!sites.has(container)) sites.set(container, new Set());
    sites.get(container).add(getSite(hostname.replace(/^www\./, '')));
  }
  return sites;
}

/** Every cookie store worth sweeping: the default one plus each container. */
async function sweepableStoreIds() {
  const { byStoreId } = await getContainers();
  const ids = new Set(BASE_STORE_IDS);
  for (const storeId of byStoreId.keys()) {
    if (!PRIVATE_STORE_IDS.has(storeId)) ids.add(storeId);
  }
  return [...ids];
}

/**
 * Remove every cookie no container keeps.
 *
 * `ignoreOpenTabs` drops the open-tab protection, for the popup's "clean ignoring open tabs".
 * Returns { removed, kept, failed, byContainer }.
 */
export async function cleanCookies({ ignoreOpenTabs = false } = {}) {
  if (sweepInProgress) {
    logDebug('A sweep is already running; joining it');
    return sweepInProgress;
  }
  sweepInProgress = runSweep({ ignoreOpenTabs }).finally(() => {
    sweepInProgress = null;
  });
  return sweepInProgress;
}

async function runSweep({ ignoreOpenTabs }) {
  if (await isInert()) {
    logDebug('Two containers share a name; not cleaning anything');
    return { removed: 0, kept: 0, failed: 0, byContainer: new Map(), inert: true };
  }

  const { settings, compiled } = await ensureReady();
  const { byStoreId } = await getContainers();
  const openSites = ignoreOpenTabs ? new Map() : await openSitesByContainer();
  const now = Date.now();

  let removed = 0;
  let kept = 0;
  let failed = 0;
  const byContainer = new Map();

  for (const storeId of await sweepableStoreIds()) {
    const container = byStoreId.get(storeId) ?? DEFAULT_CONTAINER;
    const keepEntry = compiled.keep.get(container);
    const open = openSites.get(container) ?? new Set();

    const cookies = await getAllCookies(storeId);
    for (const cookie of cookies) {
      const { clean, reason, hostname } = shouldCleanCookie({
        cookie,
        keepEntry,
        openSites: open,
        cleanExpiredCookies: settings.cleanExpiredCookies,
        now,
      });

      if (!clean) {
        kept++;
        continue;
      }

      try {
        await removeCookie(cookie);
        removed++;
        const list = byContainer.get(container) ?? new Set();
        list.add(hostname);
        byContainer.set(container, list);
        logDebug(`Removed ${cookie.name} for ${hostname} in ${container}: ${reason}`);
      } catch (error) {
        // One stubborn cookie must not abandon the rest of the sweep, but it is reported
        failed++;
        console.warn(`[CCM] could not remove cookie ${cookie.name} for ${hostname} in ${container}:`, error);
      }
    }
  }

  logDebug(`Sweep finished: ${removed} removed, ${kept} kept, ${failed} failed`);
  if (removed > 0 && settings.showNotificationAfterCleanup) await notifyCleaned(byContainer, removed, settings);
  return { removed, kept, failed, byContainer };
}

/** Tell the user what was cleaned, briefly. */
async function notifyCleaned(byContainer, removed, settings) {
  const lines = [...byContainer.entries()].map(
    ([container, hostnames]) => `${container}: ${[...hostnames].sort().join(', ')}`,
  );
  try {
    const id = await browser.notifications.create({
      type: 'basic',
      iconUrl: browser.runtime.getURL('icons/icon.svg'),
      title: `Removed ${removed} cookie${removed === 1 ? '' : 's'}`,
      message: lines.join('\n').slice(0, 1000),
    });
    setTimeout(() => browser.notifications.clear(id), settings.notificationOnScreen * 1000);
  } catch (error) {
    console.warn('[CCM] could not show the cleanup notification:', error);
  }
}

/**
 * Schedule a sweep for `delayBeforeClean` seconds from now, replacing any sweep already
 * scheduled.  Firefox honours sub-minute alarm delays.
 */
export async function scheduleCleanup() {
  const { settings } = await ensureReady();
  // Only activeMode governs cleaning.  "paused" stops tabs being moved between containers and
  // nothing else: the popup offers the two as separate switches, so one must not quietly
  // disable the other.
  if (!settings.activeMode) return false;

  const seconds = Math.max(1, settings.delayBeforeClean);
  await browser.alarms.create(CLEANUP_ALARM, { delayInMinutes: seconds / 60 });
  logDebug(`Cleanup scheduled in ${seconds}s`);
  return true;
}

/** Cancel a scheduled sweep, for instance when automatic cleaning is switched off. */
export async function cancelScheduledCleanup() {
  await browser.alarms.clear(CLEANUP_ALARM);
}

/** Run the sweep an alarm asked for. */
export async function onAlarm(alarm) {
  if (alarm.name !== CLEANUP_ALARM) return;
  const { settings } = await ensureReady();
  if (!settings.activeMode) return;
  await cleanCookies();
}

/**
 * Remove every cookie for one domain in one container, whatever the configuration says.
 * For the popup's manual "clean this site" action.
 */
export async function cleanDomain(storeId, domain) {
  const cookies = await getAllCookies(storeId);
  const site = getSite(domain.replace(/^www\./, ''));
  let removed = 0;
  let failed = 0;

  for (const cookie of cookies) {
    const hostname = cookieHostname(cookie);
    if (getSite(hostname) !== site) continue;
    try {
      await removeCookie(cookie);
      removed++;
    } catch (error) {
      failed++;
      console.warn(`[CCM] could not remove cookie ${cookie.name} for ${hostname}:`, error);
    }
  }
  return { removed, failed };
}

export { Reason };
