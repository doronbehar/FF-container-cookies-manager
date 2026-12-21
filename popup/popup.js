/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * The popup's shape follows Cookie AutoDelete (https://github.com/Cookie-AutoDelete/Cookie-AutoDelete),
 * copyright (c) 2017-2022 Kenny Do and CAD Team, licensed under MIT; see
 * LICENSE.Cookie-AutoDelete.  Its candidate-hostname list is reused for the pattern chooser.
 * The "rules for this container" list comes from FF-Auto-Containers, copyright (C) shajirr,
 * GPL-3.0-only.  Relicensed as part of this combined work under version 3 of the GNU
 * General Public License.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

import { DEFAULT_CONTAINER } from '../shared/rules.js';
import { addRuleObjection, tabWouldMoveOnReload } from '../shared/describe.js';

const IDS = [
  'version',
  'inertNotice',
  'stateNotice',
  'toggleAssignment',
  'assignmentState',
  'toggleCleanup',
  'cleanupState',
  'cleanAll',
  'cleanExcludingOpenTabs',
  'cleanResult',
  'openSettings',
  'favicon',
  'hostname',
  'cookieCount',
  'currentContainer',
  'appliedRule',
  'cookieState',
  'cleanThisSite',
  'assign',
  'patternChoice',
  'containerChoice',
  'addRule',
  'assignResult',
  'relatedSection',
  'relatedTitle',
  'relatedRules',
  'noHost',
];

const dom = {};
let state = null;

const send = (message) => browser.runtime.sendMessage(message);

function option(value, label) {
  const element = document.createElement('option');
  element.value = value;
  element.textContent = label ?? value;
  return element;
}

/**
 * The two switches, each carrying its own state in its label so the popup says what it is
 * doing without being read twice.  "Assignment" is the stored `paused` setting inverted;
 * "Cleanup" is `activeMode`.
 */
function renderSwitches(settings) {
  const assignmentOn = settings.paused !== true;
  const cleanupOn = settings.activeMode === true;

  dom.assignmentState.textContent = assignmentOn ? 'on' : 'paused';
  dom.toggleAssignment.setAttribute('aria-pressed', String(assignmentOn));
  dom.toggleAssignment.classList.toggle('is-off', !assignmentOn);
  dom.toggleAssignment.title = assignmentOn
    ? 'Stop moving tabs into containers'
    : 'Resume moving tabs into containers';

  dom.cleanupState.textContent = cleanupOn ? 'on' : 'off';
  dom.toggleCleanup.setAttribute('aria-pressed', String(cleanupOn));
  dom.toggleCleanup.classList.toggle('is-off', !cleanupOn);
  dom.toggleCleanup.title = cleanupOn
    ? 'Stop removing cookies automatically'
    : 'Resume removing cookies automatically';

  // One line covering whichever is off, rather than a banner for each
  const off = [];
  if (!assignmentOn) off.push('tabs are not being moved into containers');
  if (!cleanupOn) off.push('cookies are not being removed automatically');
  dom.stateNotice.hidden = off.length === 0;
  if (off.length > 0) {
    dom.stateNotice.textContent = `${off.join(', and ')}. The "Clean now" buttons still work.`;
    // Sentence case, after joining the clauses
    dom.stateNotice.textContent =
      dom.stateNotice.textContent.charAt(0).toUpperCase() + dom.stateNotice.textContent.slice(1);
  }
}

function renderAssignControls() {
  const { candidates, containerNames, currentContainer, assignment } = state;

  dom.patternChoice.replaceChildren();
  for (const candidate of candidates) {
    const label = candidate.configuredIn
      ? `${candidate.pattern} - already in ${candidate.configuredIn}`
      : candidate.pattern;
    const element = option(candidate.pattern, label);
    // A pattern some container already lists cannot be added anywhere else without a clash
    element.disabled = Boolean(candidate.configuredIn);
    dom.patternChoice.append(element);
  }

  dom.containerChoice.replaceChildren();
  dom.containerChoice.append(option(DEFAULT_CONTAINER, 'Default (keep cookies, no container)'));
  for (const name of containerNames) {
    dom.containerChoice.append(option(name));
  }

  // Start on the first pattern that can actually be added
  const addable = candidates.find((candidate) => !candidate.configuredIn);
  if (addable) dom.patternChoice.value = addable.pattern;

  // Default the container to where the tab already is, the common case for "also open this
  // subdomain here"
  const preferred = assignment?.container ?? currentContainer;
  if ([...dom.containerChoice.options].some((candidate) => candidate.value === preferred)) {
    dom.containerChoice.value = preferred;
  }

  refreshAddState();
}

/**
 * Enable Add only when the chosen rule would change something, and say why when it would not.
 * Both selects and every refresh run through here.
 */
function refreshAddState() {
  const { candidates, assignment, currentContainer } = state;
  const pattern = dom.patternChoice.value;
  const container = dom.containerChoice.value;
  const candidate = candidates.find((entry) => entry.pattern === pattern);

  const objection = addRuleObjection({
    pattern,
    container,
    configuredIn: candidate?.configuredIn ?? null,
    currentContainer: assignment?.container ?? currentContainer,
    keepsCookies: assignment?.keepsCookies ?? false,
  });

  dom.addRule.disabled = Boolean(objection);
  dom.addRule.title = objection ?? `Adds "${pattern}" to ${container}`;
  dom.assignResult.textContent = objection ?? '';
  updateReloadOffer();

  if (candidates.every((entry) => entry.configuredIn)) {
    dom.assignResult.textContent = 'Every address for this site is already assigned.';
  }
}

function renderRelatedRules() {
  const { siteRules, domain } = state;
  dom.relatedTitle.textContent = `Rules affecting ${domain}`;
  dom.relatedRules.replaceChildren();

  if (siteRules.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'subtle';
    empty.textContent = 'No rule mentions this site.';
    dom.relatedRules.append(empty);
    return;
  }

  for (const rule of siteRules) {
    const item = document.createElement('li');

    const label = document.createElement('span');
    label.className = 'rule-label';
    const pattern = document.createElement('code');
    pattern.textContent = rule.pattern;
    label.append(pattern);
    // Which container lists it, since the rules shown span all of them
    label.append(
      Object.assign(document.createElement('span'), {
        className: 'rule-container',
        textContent: ` ${rule.container}`,
      }),
    );
    item.append(label);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.title =
      rule.container === DEFAULT_CONTAINER
        ? `Stop keeping cookies for "${rule.pattern}" outside containers`
        : `Remove "${rule.pattern}" from "${rule.container}"`;
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      await send({ action: 'removeRule', pattern: rule.pattern, container: rule.container });
      await refresh();
    });
    item.append(remove);
    dom.relatedRules.append(item);
  }
}

function render() {
  const { settings, duplicateNames, tab, domain, currentContainer, assignment, cookieCount } = state;

  document.documentElement.style.fontSize = `${settings.sizePopup}px`;

  dom.inertNotice.hidden = duplicateNames.length === 0;
  if (duplicateNames.length > 0) {
    dom.inertNotice.textContent =
      `More than one container is named ${duplicateNames.map((entry) => `"${entry.name}"`).join(', ')}, ` +
      'so nothing is being applied. Rename or remove the duplicate in Firefox to resume.';
  }

  renderSwitches(settings);

  const hasHost = Boolean(domain);
  dom.noHost.hidden = hasHost;
  dom.assign.hidden = !hasHost;
  dom.relatedSection.hidden = !hasHost;
  dom.cleanThisSite.hidden = !hasHost;

  if (tab?.favIconUrl) dom.favicon.src = tab.favIconUrl;
  dom.hostname.textContent = domain || tab?.title || 'This page';
  dom.cookieCount.textContent = hasHost
    ? `${cookieCount} cookie${cookieCount === 1 ? '' : 's'} here`
    : '';
  dom.currentContainer.textContent = currentContainer;

  if (!hasHost) {
    dom.appliedRule.textContent = '-';
    dom.cookieState.textContent = '-';
    return;
  }

  if (!assignment.pattern) {
    dom.appliedRule.textContent = 'None: opens outside every container';
  } else {
    dom.appliedRule.textContent = `${assignment.pattern} to "${assignment.container}"`;
  }

  dom.cookieState.textContent = assignment.keepsCookies
    ? `Kept in "${assignment.container}"`
    : `Cleaned when nothing has ${domain} open`;

  renderAssignControls();
  renderRelatedRules();
}

async function refresh() {
  state = await send({ action: 'getPopupState' });
  render();
}

/** Run a sweep and report what it removed, then get out of the way. */
async function clean(button, { ignoreOpenTabs }) {
  dom.cleanAll.disabled = true;
  dom.cleanExcludingOpenTabs.disabled = true;
  dom.cleanResult.textContent = 'cleaning...';

  try {
    const result = await send({ action: 'cleanNow', ignoreOpenTabs });
    dom.cleanResult.textContent = result.inert
      ? 'stood down'
      : `removed ${result.removed} cookie${result.removed === 1 ? '' : 's'}`;
    await refresh();
    if (!result.inert) setTimeout(() => window.close(), 1400);
  } catch (error) {
    dom.cleanResult.textContent = `failed: ${error.message || error}`;
  } finally {
    dom.cleanAll.disabled = false;
    dom.cleanExcludingOpenTabs.disabled = false;
  }
}

/** Flip one setting and redraw from what was stored, not from what was asked for. */
async function toggleSetting(button, name, value) {
  button.disabled = true;
  try {
    const settings = await send({ action: 'setSetting', name, value });
    state.settings = settings;
    renderSwitches(settings);
  } catch (error) {
    dom.stateNotice.hidden = false;
    dom.stateNotice.textContent = `Could not change that setting: ${error.message || error}`;
  } finally {
    button.disabled = false;
  }
}

function initActions() {
  dom.toggleAssignment.addEventListener('click', () =>
    toggleSetting(dom.toggleAssignment, 'paused', state.settings.paused !== true),
  );

  dom.toggleCleanup.addEventListener('click', () =>
    toggleSetting(dom.toggleCleanup, 'activeMode', state.settings.activeMode !== true),
  );

  // "All" is the sweep that ignores open-tab protection; the other one keeps it.  The result
  // goes beside the buttons rather than into their labels, which have to stay readable.
  dom.cleanAll.addEventListener('click', () => clean(dom.cleanAll, { ignoreOpenTabs: true }));
  dom.cleanExcludingOpenTabs.addEventListener('click', () =>
    clean(dom.cleanExcludingOpenTabs, { ignoreOpenTabs: false }),
  );

  dom.cleanThisSite.addEventListener('click', async () => {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    dom.cleanThisSite.disabled = true;
    const result = await send({
      action: 'cleanDomain',
      storeId: tab.cookieStoreId,
      domain: state.domain,
    });
    dom.cleanThisSite.textContent = `Removed ${result.removed} cookie${result.removed === 1 ? '' : 's'}`;
    await refresh();
  });

  dom.openSettings.addEventListener('click', async () => {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    // Opening the settings page in the same container keeps it beside the tab it was opened
    // from, which is what Cookie AutoDelete does
    await browser.tabs.create({
      url: browser.runtime.getURL('options/options.html#tabContainers'),
      cookieStoreId: tab?.cookieStoreId,
    });
    window.close();
  });

  for (const select of [dom.patternChoice, dom.containerChoice]) {
    select.addEventListener('change', refreshAddState);
  }

  dom.addRule.addEventListener('click', async () => {
    const pattern = dom.patternChoice.value;
    const container = dom.containerChoice.value;
    dom.addRule.disabled = true;
    try {
      await send({ action: 'addRule', pattern, container });
      await refresh();
      // refresh() has recomputed the controls, so the message goes on afterwards
      dom.assignResult.textContent =
        container === DEFAULT_CONTAINER
          ? `Added ${pattern} to the Default keep-list: its cookies are kept outside every container.`
          : `Added ${pattern} to "${container}".`;
    } catch (error) {
      dom.assignResult.textContent = `Could not add the rule: ${error.message || error}`;
      dom.addRule.disabled = false;
    }
  });
}

/**
 * Offer a reload when, and only when, the tab is sitting in a container the rules no longer
 * send this address to.  Called from every recompute, so adding a rule, removing one, or
 * arriving with rules changed elsewhere all produce the same offer.
 */
function updateReloadOffer() {
  clearReloadOffer();
  if (!state?.domain) return;

  const opensIn = state.assignment?.container;
  if (!tabWouldMoveOnReload({ opensIn, currentContainer: state.currentContainer })) return;
  showReloadOffer(opensIn);
}

/** The tab only moves on its next request, so offer that rather than describing it. */
function showReloadOffer(container) {
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'reload-offer';
  reload.textContent =
    container === DEFAULT_CONTAINER
      ? 'Reload to move it out of this container'
      : `Reload to move it into "${container}"`;
  reload.addEventListener('click', async () => {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab) await browser.tabs.reload(tab.id);
    window.close();
  });

  dom.assignResult.after(reload);
}

/** Drop a reload offer left from an earlier addition, so they cannot stack up. */
function clearReloadOffer() {
  for (const stale of document.querySelectorAll('.reload-offer')) stale.remove();
}

function collectDom() {
  const missing = [];
  for (const id of IDS) {
    const element = document.getElementById(id);
    if (!element) missing.push(id);
    dom[id] = element;
  }
  if (missing.length > 0) throw new Error(`Popup elements not found: ${missing.join(', ')}`);
}

async function init() {
  collectDom();
  dom.version.textContent = browser.runtime.getManifest().version;
  initActions();
  await refresh();
  // Says what the popup is looking at, which is the first thing worth knowing when it does
  // something unexpected
  console.debug('[CCM] popup ready', {
    domain: state.domain,
    container: state.currentContainer,
    opensIn: state.assignment?.container ?? null,
    addable: state.candidates.filter((candidate) => !candidate.configuredIn).length,
    siteRules: state.siteRules.length,
  });
}

init().catch((error) => {
  console.error('[CCM] popup failed to start:', error);
  document.body.prepend(
    Object.assign(document.createElement('div'), {
      className: 'notice notice-error',
      textContent: `The popup failed to start: ${error.message}`,
    }),
  );
});
