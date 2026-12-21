/*
 * Container Cookies Manager - web-ext configuration
 * Copyright (C) 2026 Container Cookies Manager contributors
 * Licensed under version 3 of the GNU General Public License; see LICENSE.
 */

// Shared by `web-ext lint` and `web-ext build`, so the two never disagree about what the
// add-on actually consists of.  The licence files do ship: MIT requires its notice to travel
// with the code it covers.

const notPartOfTheAddon = [
  'tests/**',
  'web-ext-config.mjs',
  'flake.nix',
  'flake.lock',
  '*.md',
  // Metadata for the AMO listing, passed to `web-ext sign --amo-metadata`, not shipped
  'amo-metadata.json',
];

export default {
  ignoreFiles: notPartOfTheAddon,
  lint: { warningsAsErrors: false },
};
