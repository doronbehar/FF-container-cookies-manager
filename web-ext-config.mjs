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
  // The README banner, which is artwork for the repository page, not for the browser.
  // Both patterns: 'assets/**' drops the file, 'assets' the empty directory entry with it.
  'assets',
  'assets/**',
  // Renderings of icons/icon.svg for the listing's icon, which addons.mozilla.org takes from
  // a PNG or JPEG uploaded in the Developer Hub rather than from the manifest.  The add-on
  // references only the SVG, so these would be dead weight in the package.
  'icons/*.png',
];

export default {
  ignoreFiles: notPartOfTheAddon,
  lint: { warningsAsErrors: false },
};
