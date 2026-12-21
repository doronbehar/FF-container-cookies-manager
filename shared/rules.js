/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * Derived from FF-Auto-Containers (https://github.com/Shajirr/FF-Auto-Containers),
 * copyright (C) shajirr, licensed under version 3 of the GNU General Public License.
 * The pattern semantics in matchesDomainPattern() and matchesRule() are ported from
 * that project's shared/containerRules.js and are intended to behave identically.
 *
 * This program is free software: you can redistribute it and/or modify it under
 * the terms of the GNU General Public License as published by the Free Software
 * Foundation, version 3.  See the LICENSE file for the full text.
 */

// Pure domain/URL pattern matching.  No browser APIs are used here, so this module is
// loadable both in the extension and in plain node for the unit tests.

import { getPublicSuffix, getRegistrableDomain } from './publicSuffix.js';

/** The cookie store id of Firefox's no-container state. */
export const DEFAULT_STORE_ID = 'firefox-default';

/** The config key standing for "no container".  Its domain list is a keep-list only. */
export const DEFAULT_CONTAINER = 'Default';

/** Container name that means: leave the tab in whichever container it opened in. */
export const IGNORE_CONTAINER = '#Ignore';

/** Names that are not real containers and are never created in Firefox. */
export const RESERVED_NAMES = new Set([DEFAULT_CONTAINER, IGNORE_CONTAINER]);

/**
 * The hostname a URL is matched by: no "www." prefix, and empty for blank pages, extension
 * pages and anything without a parsable host.
 */
export function getDomain(url) {
  if (!url || url === 'about:blank' || url === 'about:newtab' || url === 'about:home') {
    return '';
  }
  if (url.startsWith('moz-extension://')) {
    return '';
  }
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * The site of a hostname: its registrable domain by the Public Suffix List (example.com for
 * mail.example.com, example.co.uk for a.example.co.uk, user1.github.io for
 * a.user1.github.io).  IP addresses and single-label hosts are returned as they are.
 */
export function getSite(hostname) {
  return getRegistrableDomain(hostname);
}

/**
 * The part of a URL that decides whether two pages belong to the same isolation unit: the
 * domain, or its site when isolating by site.  Empty for blank and add-on pages.
 */
export function getIsolationKey(url, isolateBySite) {
  const domain = getDomain(url);
  return isolateBySite ? getSite(domain) : domain;
}

/** Regex source matching `text` literally, except that each "*" matches any characters. */
function wildcardToRegexSource(text) {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
}

/**
 * Whether a domain matches the domain part of a rule pattern (www. is ignored on both):
 * - "*" and "*.*": every domain
 * - "google.com": that host only
 * - "*.google.com": google.com and every subdomain of it
 * - "google.*": google with any public suffix (google.com, google.co.uk), not subdomains
 * - "*.google.*": google with any public suffix, and every subdomain of it
 * - any other "*" matches any characters (e.g. "goo*.com")
 *
 * "*.x" covering x itself is Cookie AutoDelete's reading, and it is the useful one: a single
 * line covers a site, where the stricter reading needed "x" and "*.x" side by side and
 * doubled every list.  Unlike Cookie AutoDelete's regex, the label boundary is required, so
 * "*.google.com" does not match "notgoogle.com".
 */
export function matchesDomainPattern(domain, pattern) {
  if (pattern === '*' || pattern === '*.*') return true; // valid global patterns

  let name = (domain || '').replace(/^www\./, '').toLowerCase();
  let base = (pattern || '').replace(/^www\./, '').toLowerCase();
  if (!name || !base) return false;

  // A trailing ".*" stands for the domain's public suffix: compare without it
  if (base.endsWith('.*')) {
    const suffix = getPublicSuffix(name);
    if (!suffix || name === suffix) return false;
    name = name.slice(0, -(suffix.length + 1));
    base = base.slice(0, -2);
  }

  try {
    if (base.startsWith('*.')) {
      // The domain itself, or any number of labels in front of it
      return new RegExp(`^(.+\\.)?${wildcardToRegexSource(base.slice(2))}$`).test(name);
    }
    return new RegExp(`^${wildcardToRegexSource(base)}$`).test(name);
  } catch {
    // An unparsable pattern matches nothing rather than throwing on every navigation
    return false;
  }
}

/**
 * Whether a URL matches a rule pattern.  A pattern without "/" matches on the domain alone;
 * with "/" the path (and an optional "?query" of required parameters) must match too.
 */
export function matchesRule(url, rulePattern) {
  let urlObj;
  try {
    urlObj = new URL(url);
  } catch {
    return false;
  }
  const urlDomain = urlObj.hostname.replace(/^www\./, '');

  // Domain-only patterns
  if (!rulePattern.includes('/')) {
    return matchesDomainPattern(urlDomain, rulePattern);
  }

  // Path and query patterns
  const [patternDomain, ...pathAndQueryParts] = rulePattern.split('/');
  const patternPathFull = '/' + pathAndQueryParts.join('/');
  const queryIndex = patternPathFull.indexOf('?');
  const hasQuery = queryIndex !== -1;
  const patternPath = hasQuery ? patternPathFull.substring(0, queryIndex) : patternPathFull;
  const patternQuery = hasQuery ? patternPathFull.substring(queryIndex) : '';

  if (!matchesDomainPattern(urlDomain, patternDomain)) return false;

  if (patternPath.includes('*')) {
    // Wildcard path: match the path and any trailing segments
    try {
      const regexPath = `^${wildcardToRegexSource(patternPath)}(/.*)?$`;
      return new RegExp(regexPath).test(urlObj.pathname);
    } catch {
      return false;
    }
  }

  // Exact path, path with a trailing slash, a deeper path, or the path plus a query
  const pathMatches =
    urlObj.pathname === patternPath ||
    urlObj.pathname === patternPath + '/' ||
    urlObj.pathname.startsWith(patternPath + '/') ||
    urlObj.pathname.startsWith(patternPath + '?');
  if (!pathMatches) return false;

  if (hasQuery) {
    // Every parameter named by the pattern must be present, and equal when a value is given
    const patternParams = new URLSearchParams(patternQuery);
    const urlParams = new URLSearchParams(urlObj.search);
    for (const [key, value] of patternParams) {
      if (!urlParams.has(key) || (value !== '' && urlParams.get(key) !== value)) return false;
    }
  }
  return true;
}

/**
 * The first rule in `rules` matching the URL, or null.  `rules` is an ordered array of
 * { pattern, container }; order is precedence, so the array must already be sorted by
 * specificity (see sorting.js).
 */
export function findMatchingRule(url, rules) {
  if (!getDomain(url)) return null;
  for (const rule of rules) {
    if (matchesRule(url, rule.pattern)) return rule;
  }
  return null;
}

/**
 * The container a URL belongs in, by name: the matching rule's container, or "Default" when
 * no rule matches (unassigned domains are confined to the default container).
 */
export function resolveContainerName(url, rules) {
  const rule = findMatchingRule(url, rules);
  return rule ? rule.container : DEFAULT_CONTAINER;
}

/**
 * Whether a cookie hostname is on a container's keep-list.  Hostnames are matched against
 * the container's own patterns only; there is no inheritance between containers.
 */
export function matchesAnyPattern(hostname, patterns) {
  if (!hostname) return false;
  for (const pattern of patterns) {
    if (matchesDomainPattern(hostname, pattern)) return true;
  }
  return false;
}
