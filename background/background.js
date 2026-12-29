/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// The event page.  Every listener is registered synchronously at the top level: an MV3 event
// page is unloaded when idle, and only listeners registered this way bring it back.  The
// blocking webRequest listener in particular has to be in place before the first request, so
// nothing here may wait on storage before registering.

import { DEFAULT_CONTAINER, DEFAULT_STORE_ID, getDomain, getSite } from '../shared/rules.js';
import { countCookies } from '../shared/cookies.js';
import { createLogger } from '../shared/log.js';
import * as assign from './assign.js';
import * as cleanup from './cleanup.js';
import * as hops from './hops.js';
import { getDuplicateNames, isInert, watchContainers } from './containers.js';
import { clearTabHistory, synchronizedUpdateHistory } from './tabHistory.js';
import { ensureReady, reloadContainers, updateConfig, updateSettings, watchStorage } from './state.js';
import { installConsoleApi } from './devtools.js';
import {
  SYNC_QUOTA,
  configToItems,
  patternOwner,
  pruneEmptyContainers,
  quotaUsage,
} from '../shared/config.js';
import { candidatePatterns, rulesAffectingSite } from '../shared/describe.js';

const logDebug = createLogger('Background');

/** Main-frame page requests: the only thing worth intercepting. */
const PAGE_REQUESTS = { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] };

// ---------------------------------------------------------------------------
// Container assignment
// ---------------------------------------------------------------------------

browser.webRequest.onBeforeRequest.addListener(assign.onBeforeRequest, PAGE_REQUESTS, ['blocking']);
browser.webRequest.onCompleted.addListener(assign.forgetRequest, PAGE_REQUESTS);
browser.webRequest.onErrorOccurred.addListener(assign.forgetRequest, PAGE_REQUESTS);

// ---------------------------------------------------------------------------
// Tab events: assignment fallback, cleanup triggers, history and the badge
// ---------------------------------------------------------------------------

browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await assign.onTabUpdated(tabId, changeInfo, tab);

  if (changeInfo.url) {
    await synchronizedUpdateHistory(tabId, changeInfo.url);
    const { settings } = await ensureReady();
    if (settings.domainChangeCleanup) await cleanup.scheduleCleanup();
  }

  if (changeInfo.discarded) {
    const { settings } = await ensureReady();
    if (settings.discardedCleanup) await cleanup.scheduleCleanup();
  }

  if (changeInfo.status === 'complete' || changeInfo.url) await refreshBadge(tab);
});

browser.tabs.onRemoved.addListener(async (tabId) => {
  assign.onTabRemoved(tabId);
  hops.onTabRemoved(tabId);
  clearTabHistory(tabId);
  await cleanup.scheduleCleanup();
});

browser.tabs.onActivated.addListener(async ({ tabId }) => {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (tab) await refreshBadge(tab);
});

// ---------------------------------------------------------------------------
// Cleanup, containers, storage and the domain hop tracker
// ---------------------------------------------------------------------------

browser.alarms.onAlarm.addListener(cleanup.onAlarm);

browser.webNavigation.onBeforeNavigate.addListener(hops.onBeforeNavigate, {
  url: [{ schemes: ['http', 'https'] }],
});

watchContainers(async () => {
  await reloadContainers();
  await refreshBadge();
  await warnAboutDuplicates();
});

watchStorage();

browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.isRecordingHops) {
    hops.setRecordingFlag(changes.isRecordingHops.newValue);
  }
});

// ---------------------------------------------------------------------------
// Startup and installation
// ---------------------------------------------------------------------------

browser.runtime.onStartup.addListener(async () => {
  const { settings } = await ensureReady();
  await warnAboutDuplicates();
  if (!settings.activeMode) return;
  await cleanup.cleanCookies({ ignoreOpenTabs: settings.cleanCookiesFromOpenTabsOnStartup });
});

browser.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') await browser.runtime.openOptionsPage();
  await ensureReady();
  await warnAboutDuplicates();
});

// ---------------------------------------------------------------------------
// The badge: the cookie count, or a warning when the add-on has stood down
// ---------------------------------------------------------------------------

async function refreshBadge(knownTab) {
  if (await isInert()) {
    await browser.action.setBadgeBackgroundColor({ color: '#d70022' });
    await browser.action.setBadgeText({ text: '!' });
    await browser.action.setTitle({
      title: 'Container Cookies Manager: two containers share a name, so nothing is being applied',
    });
    return;
  }

  await browser.action.setTitle({ title: 'Container Cookies Manager' });

  const { settings } = await ensureReady();
  if (settings.paused) {
    await browser.action.setBadgeBackgroundColor({ color: '#a47f00' });
    await browser.action.setBadgeText({ text: 'off' });
    return;
  }
  if (!settings.showNumOfCookiesInIcon) {
    await browser.action.setBadgeText({ text: '' });
    return;
  }

  const tab = knownTab ?? (await browser.tabs.query({ active: true, currentWindow: true }))[0];
  const domain = getDomain(tab?.url);
  if (!tab || !domain) {
    await browser.action.setBadgeText({ text: '' });
    return;
  }

  const count = await countCookies(tab.cookieStoreId || DEFAULT_STORE_ID, getSite(domain));
  await browser.action.setBadgeBackgroundColor({ color: '#0a84ff' });
  await browser.action.setBadgeText({ tabId: tab.id, text: count > 0 ? String(count) : '' });
}

/** Say once, loudly, that duplicate container names have taken the add-on out of service. */
let warnedAboutNames = '';
async function warnAboutDuplicates() {
  const duplicates = await getDuplicateNames();
  const key = duplicates.map((entry) => entry.name).sort().join('|');
  if (key === warnedAboutNames) return;
  warnedAboutNames = key;
  if (duplicates.length === 0) return;

  const names = duplicates.map((entry) => `"${entry.name}"`).join(', ');
  logDebug(`Standing down: duplicate container names ${names}`);
  try {
    await browser.notifications.create('duplicate-container-names', {
      type: 'basic',
      iconUrl: browser.runtime.getURL('icons/icon.svg'),
      title: 'Container Cookies Manager has stood down',
      message:
        `More than one container is named ${names}. A rule naming it cannot be resolved to ` +
        'one cookie jar, so no tabs are being moved and no cookies cleaned. Rename or remove ' +
        'the duplicate to resume.',
    });
  } catch (error) {
    console.warn('[CCM] could not show the duplicate-name notification:', error);
  }
}

// ---------------------------------------------------------------------------
// Messages from the popup and the options page
// ---------------------------------------------------------------------------

browser.runtime.onMessage.addListener(async (message) => {
  switch (message?.action) {
    case 'getState': {
      const { config, settings, compiled, containers, source } = await ensureReady();
      return {
        config,
        settings,
        source,
        duplicateNames: await getDuplicateNames(),
        containerNames: [...containers.byName.keys()].sort(),
        conflicts: compiled.conflicts,
        ruleCount: compiled.rules.length,
      };
    }

    case 'getPopupState':
      return getPopupState();

    case 'saveConfig':
      return saveConfigFromUi(message.config);

    case 'setSetting':
      return setSettingFromUi(message.name, message.value);

    case 'addRule':
      return addRule(message.pattern, message.container);

    case 'removeRule':
      return removeRule(message.pattern, message.container);

    case 'getSyncUsage':
      return syncUsage();

    case 'describeAssignment':
      return assign.describeAssignment(message.url);

    case 'cleanNow':
      return cleanup.cleanCookies({ ignoreOpenTabs: message.ignoreOpenTabs === true });

    case 'cleanDomain':
      return cleanup.cleanDomain(message.storeId, message.domain);

    case 'startHops':
      return hops.startRecording();

    case 'stopHops':
      return hops.stopRecording();

    case 'getHops':
      return hops.getHops();

    case 'clearHops':
      return hops.clearHops();

    case 'refreshBadge':
      return refreshBadge();

    default:
      // An unknown message is a bug in a caller, not something to swallow quietly
      console.warn('[CCM] unknown message:', message);
      return undefined;
  }
});

/** Persist a configuration edited in the options page, then refresh the badge. */
async function saveConfigFromUi(config) {
  // Emptying a container's list in the settings page is how a container is taken out of the
  // configuration, now that there is no button for it, so the entry it leaves behind goes too
  const { written, removed } = await updateConfig(pruneEmptyContainers(config));
  await refreshBadge();
  // The config itself is not sent back: the page already has it, and it is the largest thing
  // in the message
  return { written, removed };
}

/** Persist one changed setting, and act on the ones that need immediate effect. */
async function setSettingFromUi(name, value) {
  const settings = await updateSettings({ [name]: value });
  if (name === 'activeMode' && value !== true) await cleanup.cancelScheduledCleanup();
  if (name === 'paused' && value === true) await cleanup.cancelScheduledCleanup();
  await refreshBadge();
  return settings;
}

/**
 * Add one pattern, from the popup or the hop tracker.  DEFAULT_CONTAINER means the keep-list
 * outside containers, which is not a container's domain list and lives apart from them.
 */
async function addRule(pattern, container) {
  const { config } = await ensureReady();
  const next = structuredClone(config);

  if (container === DEFAULT_CONTAINER) {
    if (!next.keepOutsideContainers.includes(pattern)) next.keepOutsideContainers.push(pattern);
  } else {
    next.containers[container] ||= { keepCookies: true, domains: [] };
    if (!next.containers[container].domains.includes(pattern)) {
      next.containers[container].domains.push(pattern);
    }
  }
  return saveConfigFromUi(next);
}

/** Remove one pattern from a container's list, or from the keep-list. */
async function removeRule(pattern, container) {
  const { config } = await ensureReady();
  const next = structuredClone(config);

  if (container === DEFAULT_CONTAINER) {
    next.keepOutsideContainers = next.keepOutsideContainers.filter((candidate) => candidate !== pattern);
  } else if (next.containers[container]) {
    next.containers[container].domains = next.containers[container].domains.filter(
      (candidate) => candidate !== pattern,
    );
  }
  return saveConfigFromUi(next);
}

/** How much of the storage.sync quota the current configuration uses. */
async function syncUsage() {
  const { config, settings } = await ensureReady();
  const usage = quotaUsage(configToItems(config, settings));
  // perItem is only useful for debugging and would bloat every message
  const { perItem, ...summary } = usage;
  return { ...summary, limits: SYNC_QUOTA };
}

/** Everything the popup needs about the current tab, in one round trip. */
async function getPopupState() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const { settings, containers, config } = await ensureReady();
  const url = tab?.url ?? '';
  const domain = getDomain(url);
  const storeId = tab?.cookieStoreId || DEFAULT_STORE_ID;

  return {
    settings,
    duplicateNames: await getDuplicateNames(),
    containerNames: [...containers.byName.keys()].sort(),
    tab: tab ? { id: tab.id, title: tab.title, url, favIconUrl: tab.favIconUrl } : null,
    domain,
    site: domain ? getSite(domain) : '',
    currentContainer: containers.byStoreId.get(storeId) ?? DEFAULT_CONTAINER,
    assignment: domain ? await assign.describeAssignment(url) : null,
    cookieCount: domain ? await countCookies(storeId, getSite(domain)) : 0,
    // Each pattern the popup can offer, with the container already listing it, so the popup
    // can refuse an addition that would change nothing
    candidates: candidatePatterns(domain).map((pattern) => ({
      pattern,
      configuredIn: patternOwner(pattern, config),
    })),
    // Not "rules for the container the tab is in": that excludes the default container's
    // keep-list altogether, and hides a rule just added to a container the tab has not moved
    // to yet - so there was no way to take either back
    siteRules: domain ? rulesAffectingSite(url, config) : [],
  };
}

// ccm.* in the background page's own console: see background/devtools.js
installConsoleApi();

// A line at startup, so a user looking at the add-on's console can see the event page woke up
// and which listeners it brought with it.  console.debug is hidden unless debug levels are
// shown, and is what the headless smoke test looks for.
console.debug('[CCM] event page started, blocking webRequest listener registered');

// Warm the cache so the first navigation does not wait on storage
ensureReady()
  .then(async () => {
    await refreshBadge();
    await warnAboutDuplicates();
    console.debug('[CCM] configuration loaded');
  })
  .catch((error) => {
    console.error('[CCM] could not load the configuration:', error);
  });
