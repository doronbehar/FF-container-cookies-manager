/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * prepareCookieDomain() and the firstPartyDomain handling follow Cookie AutoDelete
 * (https://github.com/Cookie-AutoDelete/Cookie-AutoDelete), copyright (c) 2017-2022 Kenny Do
 * and CAD Team, licensed under MIT; see LICENSE.Cookie-AutoDelete.  Relicensed as part of
 * this combined work under version 3 of the GNU General Public License; see LICENSE.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.
 */

// Reading and removing cookies, and the rule that decides whether one may be removed.
// Everything above the "browser-backed" line is pure, so the decision is unit-tested without
// a browser.

import { getSite, matchesAnyPattern } from './rules.js';
import { KeepMode } from './config.js';

/** Why a cookie was kept or removed.  Reported in notifications and debug logs. */
export const Reason = Object.freeze({
  OPEN_TAB: 'open-tab',
  CONTAINER_KEEPS_COOKIES: 'container-keeps-cookies',
  ON_KEEP_LIST: 'on-keep-list',
  NO_CONTAINER_ENTRY: 'no-container-entry',
  CONTAINER_CLEANS_COOKIES: 'container-cleans-cookies',
  NOT_ON_KEEP_LIST: 'not-on-keep-list',
  EXPIRED: 'expired',
});

/**
 * The hostname a cookie belongs to: its domain without the leading dot that marks a domain
 * cookie.  Patterns ignore a "www." prefix on both sides, so it is left in place here.
 */
export function cookieHostname(cookie) {
  const domain = (cookie.domain || '').trim().replace(/^\./, '');
  return domain.toLowerCase();
}

/**
 * The URL cookies.remove() needs: the cookie's own scheme, host and path.  A cookie with no
 * domain came from a local file.
 */
export function cookieRemovalUrl(cookie) {
  const domain = (cookie.domain || '').trim();
  const path = cookie.path || '/';
  if (domain.length === 0) return `file://${path}`;

  // An IPv6 literal has to be bracketed in a URL
  const host = domain.includes(':') ? `[${domain.replace(/^\[|\]$/g, '')}]` : domain.replace(/^\./, '');
  return `http${cookie.secure ? 's' : ''}://${host}${path}`;
}

/**
 * Whether a cookie may be removed.
 *
 *   { cookie, keepEntry, openSites, cleanExpiredCookies, now }
 *
 * `keepEntry` is how the compiled configuration treats that cookie store's jar - { mode } and,
 * for KeepMode.LIST, the patterns - or undefined when the configuration says nothing about it.
 * `openSites` is the set of registrable domains with an open tab *in that same container*.
 *
 * A container is all or nothing, so its domain list is not consulted and a service spread over
 * several domains keeps all of its cookies there.  Outside every container there is no jar to
 * take wholesale, so the keep-list is checked domain by domain.
 *
 * Returns { clean, reason, hostname }.
 */
export function shouldCleanCookie({
  cookie,
  keepEntry,
  openSites = new Set(),
  cleanExpiredCookies = false,
  now = Date.now(),
}) {
  const hostname = cookieHostname(cookie);
  const decision = (clean, reason) => ({ clean, reason, hostname });

  // A page using this cookie is open in this very container
  if (openSites.has(getSite(hostname))) return decision(false, Reason.OPEN_TAB);

  // The configuration says nothing about this store, so nothing in it is protected
  if (!keepEntry) return decision(true, Reason.NO_CONTAINER_ENTRY);

  let keeping;
  switch (keepEntry.mode) {
    case KeepMode.NONE:
      return decision(true, Reason.CONTAINER_CLEANS_COOKIES);

    case KeepMode.LIST:
      if (!matchesAnyPattern(hostname, keepEntry.patterns ?? [])) {
        return decision(true, Reason.NOT_ON_KEEP_LIST);
      }
      keeping = Reason.ON_KEEP_LIST;
      break;

    case KeepMode.ALL:
      keeping = Reason.CONTAINER_KEEPS_COOKIES;
      break;

    default:
      // An unknown mode is a bug, and guessing which way to err would hide it
      throw new Error(`Unknown keep mode: ${JSON.stringify(keepEntry.mode)}`);
  }

  // Kept, but discard it anyway once it has expired
  if (cleanExpiredCookies && cookie.expirationDate && cookie.expirationDate * 1000 < now) {
    return decision(true, Reason.EXPIRED);
  }

  return decision(false, keeping);
}

// ---------------------------------------------------------------------------
// Browser-backed.  Everything above is pure.
// ---------------------------------------------------------------------------

/**
 * Every cookie in a store, partitioned storage included.
 *
 * Without `partitionKey`, cookies.getAll returns only unpartitioned cookies - and Firefox has
 * partitioned third-party cookies by default since 141, so omitting it would hide most of
 * them.  `firstPartyDomain: undefined` likewise fetches first-party-isolated cookies whether
 * or not isolation is on; omitting it would match only cookies with no isolation.
 */
export async function getAllCookies(storeId) {
  return browser.cookies.getAll({
    storeId,
    firstPartyDomain: undefined,
    partitionKey: {},
  });
}

/**
 * Remove one cookie.  A partitioned cookie is only removed when its partitionKey is passed
 * back, so the value read from the cookie is carried through unchanged.
 */
export async function removeCookie(cookie) {
  const details = {
    url: cookieRemovalUrl(cookie),
    name: cookie.name,
    storeId: cookie.storeId,
    firstPartyDomain: cookie.firstPartyDomain,
  };
  if (cookie.partitionKey) details.partitionKey = cookie.partitionKey;
  return browser.cookies.remove(details);
}

/** The number of cookies a domain has in a container, for the popup's counter. */
export async function countCookies(storeId, domain) {
  const cookies = await browser.cookies.getAll({
    storeId,
    domain,
    firstPartyDomain: undefined,
    partitionKey: {},
  });
  return cookies.length;
}
