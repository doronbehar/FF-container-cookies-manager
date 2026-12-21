/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * The interception and tab-replacement model is ported from FF-Auto-Containers
 * (https://github.com/Shajirr/FF-Auto-Containers), copyright (C) shajirr, licensed under the
 * GNU General Public License, version 3.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// Deciding which container a page opens in, and moving the tab when it is in the wrong one.
//
// The decision is made in webRequest.onBeforeRequest with the "blocking" option, before the
// request is sent, and a move cancels the request.  That ordering is the whole point: if the
// page were allowed to load first, its Set-Cookie headers would land in the container the tab
// is about to leave.  Firefox cannot move a tab between containers, so "moving" means
// creating a replacement tab in the right container and closing the original.

import {
  DEFAULT_CONTAINER,
  DEFAULT_STORE_ID,
  IGNORE_CONTAINER,
  findMatchingRule,
  getDomain,
  matchesAnyPattern,
  resolveContainerName,
} from '../shared/rules.js';
import { createLogger } from '../shared/log.js';
import { isInert, storeIdForName } from './containers.js';
import { ensureReady } from './state.js';
import { getTabHistory, setTabHistory } from './tabHistory.js';

const logDebug = createLogger('Assign');

/** URL schemes the add-on never acts on. */
const PRIVILEGED_SCHEMES = ['about:', 'chrome:', 'resource:', 'moz-extension:', 'view-source:'];

/**
 * Requests already decided, by requestId.  A redirect reuses the id, so each navigation is
 * decided once.  In memory only: the event page stays alive while a blocking listener has a
 * request in flight, and ids do not outlive that.
 */
const checkedRequests = new Set();

/** Tabs with a decision in progress, so two events cannot replace the same tab twice. */
const processingTabs = new Set();

/** Tabs created by this add-on, skipped until they have finished loading. */
const addonCreatedTabs = new Set();

/** Whether a URL is one the add-on must leave alone. */
function isPrivileged(url) {
  return !url || PRIVILEGED_SCHEMES.some((scheme) => url.startsWith(scheme));
}

/**
 * The container a URL belongs in, as { name, cookieStoreId }, or null when the add-on should
 * not act.  Creates the container if the configuration names one Firefox does not have.
 */
export async function targetContainerFor(url) {
  const { compiled } = await ensureReady();
  const name = resolveContainerName(url, compiled.rules);
  if (name === IGNORE_CONTAINER) return null;
  const cookieStoreId = await storeIdForName(name);
  if (!cookieStoreId) return null;
  return { name, cookieStoreId };
}

/**
 * Replace a tab with one in `cookieStoreId`, keeping its position, window, focus, pinned
 * state, opener and muted state, and carrying the add-on's own history across.  Returns the
 * new tab, or null when nothing was done.
 */
export async function replaceTab(tab, url, cookieStoreId) {
  const targetUrl = url || tab.url;
  if (isPrivileged(targetUrl)) {
    logDebug(`Not replacing tab ${tab.id}: ${targetUrl} is a privileged URL`);
    return null;
  }

  const history = await getTabHistory(tab.id);

  const created = {
    url: targetUrl,
    cookieStoreId,
    index: tab.index,
    windowId: tab.windowId,
    active: tab.active,
    pinned: tab.pinned === true,
  };
  // An opener in another window is rejected by tabs.create
  if (tab.openerTabId !== undefined) created.openerTabId = tab.openerTabId;

  let newTab;
  try {
    newTab = await browser.tabs.create(created);
  } catch (error) {
    if (created.openerTabId === undefined) throw error;
    // The opener may have gone, or be in another window: retry without it rather than
    // leaving the page in the wrong container
    logDebug(`tabs.create rejected openerTabId ${created.openerTabId}, retrying without it:`, error);
    delete created.openerTabId;
    newTab = await browser.tabs.create(created);
  }

  addonCreatedTabs.add(newTab.id);

  if (history.length > 0) await setTabHistory(newTab.id, history);
  if (tab.mutedInfo?.muted) {
    await browser.tabs.update(newTab.id, { muted: true }).catch((error) => {
      logDebug(`Could not restore muted state on tab ${newTab.id}:`, error);
    });
  }

  try {
    await browser.tabs.get(tab.id);
    await browser.tabs.remove(tab.id);
  } catch {
    logDebug(`Original tab ${tab.id} was already gone, nothing to remove`);
  }

  logDebug(`Replaced tab ${tab.id} with ${newTab.id} in ${cookieStoreId} for ${targetUrl}`);
  return newTab;
}

/**
 * Decide for one tab and URL, replacing the tab when it is in the wrong container.
 * Returns true when the tab was replaced, so the caller can cancel the request.
 *
 * Unassigned domains are confined to the default container, so a link followed out of a
 * container lands outside it.  There is deliberately no inheritance from the opening tab:
 * that is what confinement means, and it reproduces the "*, #Default" catch-all rule.
 */
export async function decideForTab(tab, url) {
  if (!tab || tab.id === undefined || tab.id < 0) return false;
  if (isPrivileged(url) || !getDomain(url)) return false;

  const { settings } = await ensureReady();
  if (settings.paused) return false;
  if (await isInert()) {
    logDebug('Two containers share a name; standing down');
    return false;
  }

  if (processingTabs.has(tab.id)) {
    logDebug(`Tab ${tab.id} is already being decided`);
    return false;
  }
  processingTabs.add(tab.id);

  try {
    const target = await targetContainerFor(url);
    if (!target) return false;

    const current = tab.cookieStoreId || DEFAULT_STORE_ID;
    if (current === target.cookieStoreId) {
      logDebug(`Tab ${tab.id} is already in ${target.name}`);
      return false;
    }

    const newTab = await replaceTab(tab, url, target.cookieStoreId);
    return newTab !== null;
  } finally {
    processingTabs.delete(tab.id);
  }
}

/**
 * webRequest.onBeforeRequest, registered with "blocking": the one decision point that runs
 * before the request is sent.  Returning { cancel: true } drops the request for the tab that
 * is being replaced; the replacement tab issues its own.
 */
export async function onBeforeRequest(details) {
  const { tabId, url, requestId } = details;
  if (tabId < 0) return {};
  if (checkedRequests.has(requestId)) return {};
  checkedRequests.add(requestId);

  if (addonCreatedTabs.has(tabId)) {
    logDebug(`Tab ${tabId} was created by the add-on; letting its first request through`);
    return {};
  }

  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) return {};

  // tab.url may still be about:blank at this point, so the request's URL is used
  const replaced = await decideForTab(tab, url);
  return replaced ? { cancel: true } : {};
}

/** Forget a finished request so the set does not grow for the life of the page. */
export function forgetRequest(details) {
  checkedRequests.delete(details.requestId);
}

/**
 * tabs.onUpdated: the fallback for navigations that produce no request - pages restored from
 * the back-forward cache, and session restore.  Also releases add-on-created tabs once they
 * have finished loading.
 */
export async function onTabUpdated(tabId, changeInfo, tab) {
  if (changeInfo.status === 'complete' && addonCreatedTabs.has(tabId)) {
    addonCreatedTabs.delete(tabId);
    return;
  }
  if (addonCreatedTabs.has(tabId)) return;
  if (!changeInfo.url) return;
  if (isPrivileged(changeInfo.url)) return;

  await decideForTab(tab, changeInfo.url);
}

/** Drop per-tab bookkeeping when a tab goes away. */
export function onTabRemoved(tabId) {
  addonCreatedTabs.delete(tabId);
  processingTabs.delete(tabId);
}

/** For the popup, the rule tester and the options page: where a URL would open. */
export async function describeAssignment(url) {
  const { compiled } = await ensureReady();
  const rule = findMatchingRule(url, compiled.rules);
  const container = rule ? rule.container : DEFAULT_CONTAINER;
  const keep = compiled.keep.get(container);
  // Whether cookies for this URL survive a cleanup where it lands.  A named container keeps
  // its whole jar or none of it; the default container is filtered by its keep-list.
  let keepsCookies = false;
  if (keep) {
    keepsCookies = keep.isDefault ? matchesAnyPattern(getDomain(url), keep.patterns) : keep.keepCookies;
  }

  return {
    container,
    pattern: rule ? rule.pattern : null,
    isDefault: container === DEFAULT_CONTAINER,
    keepsCookies,
  };
}
