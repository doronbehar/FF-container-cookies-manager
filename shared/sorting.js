/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * The problem this solves - first-match-wins over a stored order, so the order has to put the
 * most specific rule first - comes from FF-Auto-Containers
 * (https://github.com/Shajirr/FF-Auto-Containers), copyright (C) shajirr, GPL-3.0-only.  Its
 * pairwise "does this pattern cover that one" sort is not used here: it encoded the rule that
 * "*.x" excludes x, which no longer holds, and grouping by registrable domain could order a
 * broader pattern first ("goo*.com" sorted before "google.com").  Specificity is scored
 * directly instead.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

// Rules are matched first-match-wins, so precedence is decided by the stored order.  Sorting
// puts the narrowest pattern first, which is what lets "docs.google.com -> Gmail" win over
// "*.google.com -> Google".
//
// Specificity is a score, not a comparison between pairs: it is total, so the order is a plain
// sort with no iteration to converge, and any two patterns that both match a URL are ordered
// correctly relative to each other.

/** Patterns that match every domain.  Always last, whatever else is in the list. */
const GLOBAL_PATTERNS = new Set(['*', '*.*', '*/*']);

/**
 * How narrow a pattern is.  Higher is narrower, so sorting descending puts the most specific
 * first.  The weights only have to order the cases correctly against each other:
 *
 *   google.com          2 literal labels, exact host, named suffix   270
 *   google.com/search   the same, plus a path segment                275
 *   docs.google.com     3 literal labels, exact host                 370
 *   *.cloud.google.com  4 literal labels, a subtree                  420
 *   *.google.com        2 literal labels, a subtree                  220
 *   goo*.com            1 literal label (goo* has a wildcard)         170
 *   google.*            1 literal label, exact host, wildcard suffix  150
 *   *.google.*          1 literal label, subtree, wildcard suffix     100
 *   *                   everything                                    -1
 */
export function patternSpecificity(pattern) {
  const trimmed = (pattern || '').trim();
  if (trimmed === '' || GLOBAL_PATTERNS.has(trimmed)) return -1;

  const slash = trimmed.indexOf('/');
  const domain = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const pathAndQuery = slash === -1 ? '' : trimmed.slice(slash);

  const isSubtree = domain.startsWith('*.');
  const hasWildcardSuffix = domain.endsWith('.*');
  const core = domain.slice(isSubtree ? 2 : 0, hasWildcardSuffix ? -2 : undefined);

  // A label holding a wildcard is not a literal one: "goo*" could be any of many hosts
  const literalLabels = core.split('.').filter((label) => label !== '' && !label.includes('*')).length;

  let score = literalLabels * 100;
  if (!isSubtree) score += 50; // one host beats that host and everything under it
  if (!hasWildcardSuffix) score += 20; // a named public suffix beats any public suffix

  const path = pathAndQuery.split('?')[0];
  score += path.split('/').filter((segment) => segment !== '').length * 5;
  if (pathAndQuery.includes('?')) score += 1;

  return score;
}

/**
 * Sort rules into match order: narrowest pattern first, with the global catch-all last.
 * Input and output are arrays of { pattern, container }.  Equally specific patterns keep the
 * order they came in, so the result is stable and the same configuration always compiles to
 * the same order on every device.  Pure: the input array is not modified.
 */
export function sortRules(rules) {
  return rules
    .filter((rule) => rule && rule.pattern && rule.container)
    .map((rule, index) => ({
      pattern: rule.pattern.trim(),
      container: rule.container,
      index,
      score: patternSpecificity(rule.pattern),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ pattern, container }) => ({ pattern, container }));
}

/**
 * Drop duplicate patterns, case-insensitively on the pattern.  Returns
 * { rules, duplicates, conflicts }: `conflicts` are patterns claimed by more than one
 * container, where the first container wins and the UI reports it.
 */
export function deduplicateRules(rules) {
  const byPattern = new Map();
  const duplicates = [];
  const conflicts = [];

  for (const rule of rules) {
    const pattern = (rule.pattern || '').trim();
    const container = (rule.container || '').trim();
    if (!pattern || !container) continue;

    const key = pattern.toLowerCase();
    const existing = byPattern.get(key);
    if (!existing) {
      byPattern.set(key, { pattern, container });
      continue;
    }
    if (existing.container === container) {
      duplicates.push({ pattern, container });
    } else {
      conflicts.push({ pattern, containers: [existing.container, container] });
    }
  }

  return { rules: [...byPattern.values()], duplicates, conflicts };
}

/**
 * Patterns made redundant by a broader one in the same list: "x" when "*.x" is also there,
 * since "*.x" now covers x itself.  Used by the handover tool and reported by the settings
 * page; nothing is removed from a list without being asked for.
 */
export function redundantPatterns(patterns) {
  const present = new Set(patterns.map((pattern) => pattern.trim().toLowerCase()));
  const redundant = [];

  for (const pattern of patterns) {
    const trimmed = pattern.trim().toLowerCase();
    if (trimmed.startsWith('*.') || trimmed.includes('/')) continue;
    if (present.has(`*.${trimmed}`)) redundant.push({ pattern, coveredBy: `*.${trimmed}` });
  }
  return redundant;
}
