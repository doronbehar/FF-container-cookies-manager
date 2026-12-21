/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * The setting names and defaults are taken from Cookie AutoDelete
 * (https://github.com/Cookie-AutoDelete/Cookie-AutoDelete), copyright (c) 2017-2022 Kenny Do
 * and CAD Team, licensed under MIT; see LICENSE.Cookie-AutoDelete.  Relicensed as part of
 * this combined work under version 3 of the GNU General Public License; see LICENSE.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.
 */

// Every setting, with its default.  Ids match Cookie AutoDelete's where the setting is the
// same one, so its translated labels stay usable.  Settings live in one storage.sync item.

export const DEFAULT_SETTINGS = Object.freeze({
  // Automatic cleaning.  On by default: an add-on whose job is to clean cookies should do it
  // without being switched on first.
  activeMode: true,
  delayBeforeClean: 15, // seconds; 1 .. 2147483
  discardedCleanup: false,
  domainChangeCleanup: false,
  cleanCookiesFromOpenTabsOnStartup: false,
  cleanExpiredCookies: false,

  // Container assignment
  paused: false,
  isolateBySite: false,

  // Interface
  showNumOfCookiesInIcon: true,
  keepDefaultIcon: false,
  showNotificationAfterCleanup: true,
  manualNotifications: true,
  notificationOnScreen: 3, // seconds; 1 .. 10
  sizePopup: 16, // px; 10 .. 24
  sizeSetting: 16, // px; 10 .. 24
  contextMenus: true,
  debugMode: false,
});

/** Settings that are whole numbers, with the range they are clamped to. */
const NUMERIC_RANGES = Object.freeze({
  delayBeforeClean: [1, 2147483], // seconds, capped by setTimeout's signed 32-bit ms
  notificationOnScreen: [1, 10],
  sizePopup: [10, 24],
  sizeSetting: [10, 24],
});

/**
 * Settings with unknown keys dropped, wrong types replaced by the default, and numbers
 * clamped to their range.  Always returns a complete settings object.
 */
export function validateSettings(raw) {
  const result = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== 'object') return result;

  for (const [name, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(name in raw)) continue;
    const value = raw[name];

    if (typeof fallback === 'boolean') {
      if (typeof value === 'boolean') result[name] = value;
      continue;
    }

    const parsed = typeof value === 'number' ? value : Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) continue;
    const [min, max] = NUMERIC_RANGES[name];
    result[name] = Math.min(max, Math.max(min, Math.round(parsed)));
  }
  return result;
}
