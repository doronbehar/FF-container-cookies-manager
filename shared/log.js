/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// Debug logging, off unless the debugMode setting is on.  The flag is read once per context
// and kept current from storage changes, so logging costs nothing when it is off.  Outside
// an extension - in the unit tests - there is no storage and logging stays off.

let debugEnabled = false;

const storage = globalThis.browser?.storage;

if (storage) {
  storage.sync
    .get('settings')
    .then((items) => {
      debugEnabled = items?.settings?.debugMode === true;
    })
    .catch((error) => {
      // Reading a setting must never take the add-on down, but a failure should be visible
      console.warn('[CCM] could not read debugMode:', error);
    });

  storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.settings) {
      debugEnabled = changes.settings.newValue?.debugMode === true;
    }
  });
}

/** A logger for one module, e.g. createLogger('History'). */
export function createLogger(scope) {
  const prefix = `[CCM] [${scope}]`;
  return (...args) => {
    if (debugEnabled) console.log(prefix, ...args);
  };
}

/** Whether debug logging is currently on. */
export function isDebugEnabled() {
  return debugEnabled;
}
