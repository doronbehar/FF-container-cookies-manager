/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// A small console API on the background page, for taking the configuration out and putting it
// back.  Reach it through about:debugging -> This Firefox -> this add-on -> Inspect, then:
//
//   copy(ccm.config())            the configuration, onto the clipboard
//   c = ccm.config()              ... or into a variable
//   ccm.restore(c)                put one back
//   ccm.help()                    this list
//
// copy() is the devtools console's own helper, which is why no clipboard permission is
// needed: a background page is never focused, so navigator.clipboard.writeText() and
// document.execCommand("copy") are both refused there unless "clipboardWrite" is in the
// manifest - measured, not assumed - and that is a lot to ask of every user for a developer
// convenience.
//
// Nothing here needs awaiting, which is the point.  An input containing "await" is wrapped by
// the console in a way that puts copy() out of scope, so "copy(await ...)" quietly copies
// nothing; and a console is a poor place to explain promises.  config() and state() read the
// in-memory state directly.  restore() validates what it is given straight away - that is
// where the realistic failures are - and reports the storage write, which cannot be
// synchronous, in a line of its own once it lands.
//
// There is deliberately no debugMode gate - needing the settings in order to rescue the
// settings would be a poor joke - and no risk in shipping it: reaching the background console
// at all means having about:debugging, which is already full control of the add-on.

import { describeBackup, fromBackup, toBackup } from '../shared/backup.js';
import { peek, updateConfig } from './state.js';

const HELP = `Container Cookies Manager - background console

  copy(ccm.config())         the configuration, onto the clipboard
  c = ccm.config()           ... or into a variable
  console.log(ccm.config())  ... or printed, with real newlines
  ccm.restore(c)             replace the configuration with one of these
  ccm.state()                the live state, compiled, for poking at
  ccm.help()                 this text
`;

/** What to say when the configuration is not in memory yet.  Rare, and self-correcting. */
const NOT_LOADED =
  'The configuration is not in memory yet. Run "ccm.state()" once, then try again.';

/** Put the console API on the background page's global scope. */
export function installConsoleApi() {
  globalThis.ccm = {
    /**
     * The whole configuration as a JSON string, ready to keep or to hand back to restore().
     * Synchronous on purpose, so copy(ccm.config()) works: an await in that expression would
     * put the console's copy() helper out of scope and silently copy nothing.
     */
    config() {
      const state = peek();
      if (!state) throw new Error(NOT_LOADED);
      return toBackup({
        config: state.config,
        settings: state.settings,
        version: browser.runtime.getManifest().version,
      });
    },

    /**
     * Replace the configuration with one that config() produced.
     *
     * Validation happens here and now, so a mistyped or truncated backup throws before
     * anything is touched.  The storage write cannot be synchronous, so it is reported in a
     * line of its own when it finishes rather than handed back as a promise to await.
     */
    restore(text) {
      if (typeof text !== 'string') {
        throw new TypeError('Pass the configuration as a string, the way ccm.config() returns it');
      }
      const current = peek();
      if (!current) throw new Error(NOT_LOADED);

      const { config, settings } = fromBackup(text);
      const incoming = describeBackup({ config });

      updateConfig(config, settings).then(
        () => console.log(`[CCM] restored: ${incoming}`),
        (error) => console.error('[CCM] restore failed, the configuration is unchanged:', error),
      );

      return `Restoring ${incoming}, replacing ${describeBackup({ config: current.config })}.`;
    },

    /** The live state: the configuration, the compiled rules, and the container map. */
    state() {
      const current = peek();
      if (!current) throw new Error(NOT_LOADED);
      const { config, settings, compiled, containers, source } = current;
      return {
        source,
        settings,
        config,
        rules: compiled.rules,
        keep: Object.fromEntries(compiled.keep),
        conflicts: compiled.conflicts,
        containers: {
          byName: Object.fromEntries(containers.byName),
          duplicateNames: containers.duplicateNames,
        },
      };
    },

    help() {
      // Returned rather than logged, so the console renders the newlines
      return HELP;
    },
  };

  console.debug('[CCM] console API ready - call ccm.help() for what it offers');
}
