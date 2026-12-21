/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * describeRuleTest() is ported from FF-Auto-Containers
 * (https://github.com/Shajirr/FF-Auto-Containers), copyright (C) shajirr, licensed under the
 * GNU General Public License, version 3, with the cookie outcome added.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// Plain-language answers to "what would happen to this address", shared by the Rule Tester
// and the popup.  Pure, so the wording is unit-tested.

import {
  DEFAULT_CONTAINER,
  findMatchingRule,
  getDomain,
  getSite,
  matchesAnyPattern,
  matchesRule,
  IGNORE_CONTAINER,
} from './rules.js';
import { KeepMode, compileConfig } from './config.js';
import { patternSpecificity } from './sorting.js';

const PROMPT = 'Enter a web address, e.g. https://example.com/page';

/**
 * The patterns worth offering for a hostname: the host itself, its subdomains, and its
 * registrable domain and that domain's subdomains when they differ.  Cookie AutoDelete offers
 * the same three candidates for its lists.
 */
export function candidatePatterns(hostname) {
  if (!hostname) return [];
  const site = getSite(hostname);
  const candidates = [hostname, `*.${hostname}`];
  if (site && site !== hostname) candidates.push(`*.${site}`, site);
  return [...new Set(candidates)];
}

/** An address typed without a scheme is read as https. */
export function normalizeTestUrl(input) {
  const raw = (input || '').trim();
  if (!raw) return null;
  return /^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : `https://${raw}`;
}

/**
 * What the rules do with an address: which container it opens in, and whether its cookies
 * survive a cleanup there.  Returns a multi-line string for display.
 */
export function describeRuleTest(input, config) {
  const url = normalizeTestUrl(input);
  if (!url) return PROMPT;

  const domain = getDomain(url);
  if (!domain) return PROMPT;

  const { rules, keep } = compileConfig(config);
  const rule = findMatchingRule(url, rules);
  const container = rule ? rule.container : DEFAULT_CONTAINER;
  const entry = keep.get(container);

  const lines = [];
  if (rule) {
    lines.push(`Rule "${rule.pattern}": opens in container "${container}".`);
  } else {
    lines.push(`No matching rule: ${domain} opens outside every container.`);
  }

  if (!entry) {
    lines.push(`"${container}" has no configuration, so its cookies are cleaned.`);
  } else if (entry.mode === KeepMode.LIST) {
    // Outside every container the keep-list is checked domain by domain
    if (matchesAnyPattern(domain, entry.patterns ?? [])) {
      lines.push(`Cookies for ${domain} are kept, because it is on the keep-list.`);
    } else {
      lines.push(`${domain} is not on the keep-list, so its cookies are cleaned.`);
    }
  } else if (entry.mode === KeepMode.ALL) {
    lines.push(`Cookies are kept: "${container}" keeps everything in it.`);
  } else {
    lines.push(`Cookies are cleaned: "${container}" keeps nothing.`);
  }

  return lines.join('\n');
}

/**
 * Why adding `pattern` to `container` would achieve nothing, or null when it would.  The
 * popup offers one pattern and one container, and without this it happily adds rules that
 * cannot change anything - a duplicate of a pattern already listed, or a second route to the
 * container a site already opens in.
 *
 *   configuredIn     the container already listing this exact pattern, or null
 *   currentContainer where the address opens as things stand
 *   keepsCookies     whether its cookies already survive where it lands
 */
export function addRuleObjection({ pattern, container, configuredIn, currentContainer, keepsCookies }) {
  if (!pattern || !container) return 'Choose an address and a container.';

  if (configuredIn === container) {
    return `"${pattern}" is already on ${describeContainer(container)} list.`;
  }
  if (configuredIn) {
    return (
      `"${pattern}" is already on ${describeContainer(configuredIn)} list. ` +
      `Remove it there first, or choose a different address.`
    );
  }

  // The default container's list governs cookies rather than where a site opens, so being
  // there already is the thing that makes adding it pointless
  if (container === DEFAULT_CONTAINER) {
    if (keepsCookies && currentContainer === DEFAULT_CONTAINER) {
      return 'Its cookies are already kept outside every container.';
    }
    return null;
  }

  if (currentContainer === container) {
    return `This site already opens in "${container}".`;
  }
  return null;
}

/** "the Default" / "\"Google\"'s", so the sentences above read naturally. */
function describeContainer(container) {
  return container === DEFAULT_CONTAINER ? 'the Default keep-list' : `"${container}"'s`;
}

/**
 * Whether reloading the tab would move it: does the address open somewhere other than where
 * the tab currently is?
 *
 * The question is asked of the rules as they now stand, not of whatever was just edited, so
 * one check covers adding a rule, removing the rule that put the tab where it is, and
 * editing rules in the settings page while the tab sits there stale.  That also disposes of
 * the default container correctly in both directions: adding to its keep-list changes where
 * nothing opens, so `opensIn` does not move and no reload is offered, while removing the rule
 * that pulled a tab into a container leaves the address opening outside every container, which
 * a reload really does act on.
 *
 * "#Ignore" is not somewhere a tab can be sent: it means leave the tab where it opened.
 */
export function tabWouldMoveOnReload({ opensIn, currentContainer }) {
  if (!opensIn || opensIn === IGNORE_CONTAINER) return false;
  return opensIn !== currentContainer;
}

/**
 * Every configured pattern that bears on one address, with the container listing it.
 *
 * "Bears on" is deliberately wider than "decides where it opens".  It takes in the default
 * container's keep-list, which governs cookies rather than assignment and so never appears
 * among the compiled rules; patterns in containers the tab is not in, because a rule just
 * added from the popup points somewhere the tab has not moved to yet; and the patterns the
 * popup itself offers, since "google.com" is offered for mail.google.com without matching it.
 * Anything the popup can add, it can therefore also show and remove.
 */
export function rulesAffectingSite(url, config) {
  const domain = getDomain(url);
  if (!domain) return [];

  const offered = new Set(candidatePatterns(domain).map((pattern) => pattern.toLowerCase()));
  const affecting = [];

  const bears = (pattern) => matchesRule(url, pattern) || offered.has(pattern.trim().toLowerCase());

  for (const [container, entry] of Object.entries(config.containers ?? {})) {
    for (const pattern of entry.domains || []) {
      if (bears(pattern)) affecting.push({ pattern, container });
    }
  }
  for (const pattern of config.keepOutsideContainers ?? []) {
    if (bears(pattern)) affecting.push({ pattern, container: DEFAULT_CONTAINER });
  }

  // Narrowest first, so the rule actually deciding things is at the top
  return affecting.sort(
    (a, b) => patternSpecificity(b.pattern) - patternSpecificity(a.pattern) || a.pattern.localeCompare(b.pattern),
  );
}
