/*
 * Container Cookies Manager - container assignment and cookie cleanup for Firefox
 * Copyright (C) 2026 Container Cookies Manager contributors
 *
 * The data-setting auto-save pattern, the element-existence check and the rule tester are
 * ported from FF-Auto-Containers (https://github.com/Shajirr/FF-Auto-Containers), copyright
 * (C) shajirr, licensed under version 3 of the GNU General Public License.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation,
 * version 3.  See LICENSE.
 */

import { compileConfig } from '../shared/config.js';
import { describeRuleTest } from '../shared/describe.js';

/** How long after the last keystroke a list is saved. */
const AUTOSAVE_DELAY_MS = 600;

/**
 * The key the keep-list's box uses.  Container names cannot begin with "#", so it cannot
 * collide with one, and the saving code tells the two apart by it.
 */
const KEEP_LIST_KEY = '#KeepOutsideContainers';

/** Every element the page needs, looked up once so missing markup is caught immediately. */
const IDS = [
  'inertBanner',
  'inertBannerText',
  'permissionBanner',
  'permissionTitle',
  'permissionBody',
  'permissionButton',
  'version',
  'aboutVersion',
  'syncSource',
  'syncUsage',
  'statContainers',
  'statRules',
  'statFirefoxContainers',
  'statKeepList',
  'conflictBanner',
  'containerList',
  'containerPrefsUrl',
  'copyPrefsUrl',
  'ruleTestUrl',
  'ruleTestButton',
  'ruleTestResult',
  'toggleTrackerButton',
  'hopLogModal',
  'hopLogList',
  'copyHopsButton',
  'closeModalButton',
];

const dom = {};

/** The last state fetched from the background page. */
let state = null;

/** Pending autosave timers, by container name. */
const saveTimers = new Map();

/**
 * Containers whose box holds an edit that is not on disk yet - a pending timer or a save in
 * flight.  Their text must survive a re-render, or a storage change arriving mid-edit would
 * throw the edit away.
 */
const dirtyContainers = new Set();

/**
 * Writes this page started and is still waiting on.  Each one comes back as a storage change,
 * and re-rendering in response would replace the box being typed in with whatever the
 * background last returned.  While this is above zero only the derived figures are refreshed.
 */
let selfWrites = 0;

const send = (message) => browser.runtime.sendMessage(message);

const text = (element, value) => {
  element.textContent = value;
};

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function showTab(name) {
  const tabs = document.querySelectorAll('.tab');
  const known = [...tabs].some((tab) => tab.id === name);
  const active = known ? name : 'tabWelcome';

  for (const tab of tabs) tab.hidden = tab.id !== active;
  for (const link of document.querySelectorAll('.menu-link')) {
    if (link.dataset.tab === active) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  }
}

function initRouting() {
  showTab(location.hash.slice(1) || 'tabWelcome');
  window.addEventListener('hashchange', () => showTab(location.hash.slice(1) || 'tabWelcome'));
}

// ---------------------------------------------------------------------------
// Settings: one delegated listener, driven by data-setting
// ---------------------------------------------------------------------------

function applySettingsToForm(settings) {
  if (!settings || typeof settings !== 'object') {
    // Nothing good comes of silently skipping this: the form would keep showing whatever the
    // user just clicked while the stored value says something else
    throw new Error(`Settings were expected, got ${settings === undefined ? 'undefined' : typeof settings}`);
  }

  for (const input of document.querySelectorAll('[data-setting]')) {
    const value = settings[input.dataset.setting];
    if (value === undefined) continue;
    if (input.type === 'checkbox') {
      input.checked = value === true;
    } else {
      input.value = value;
    }
  }
  document.documentElement.style.fontSize = `${settings.sizeSetting}px`;
}

function initSettings() {
  document.addEventListener('change', async (event) => {
    const input = event.target.closest('[data-setting]');
    if (!input) return;

    const name = input.dataset.setting;
    const value = input.type === 'checkbox' ? input.checked : Number.parseInt(input.value, 10);
    if (input.type === 'number' && !Number.isFinite(value)) return;

    selfWrites++;
    try {
      const settings = await send({ action: 'setSetting', name, value });
      // The background clamps numbers, so the field is refreshed from what was stored
      applySettingsToForm(settings);
      state.settings = settings;
    } catch (error) {
      // Put the control back to the stored value rather than leaving it showing a change
      // that did not happen
      console.error('[CCM] could not store the setting:', error);
      applySettingsToForm(state.settings);
    } finally {
      selfWrites--;
    }
  });
}

// ---------------------------------------------------------------------------
// Container editor
// ---------------------------------------------------------------------------

function containerCard(name, configured, { existsInFirefox }) {
  // A container Firefox has but the configuration does not mention keeps nothing and opens
  // nothing: the same state as one whose keep-cookies switch is off, so it is shown as one.
  const entry = configured ?? { keepCookies: false, domains: [] };
  const isConfigured = Boolean(configured);

  const card = document.createElement('section');
  card.className = 'container-card';
  card.dataset.container = name;
  if (!existsInFirefox) card.classList.add('is-missing');

  const head = document.createElement('div');
  head.className = 'container-head';

  const title = document.createElement('h3');
  title.className = 'container-name';
  title.textContent = name;

  const count = document.createElement('span');
  count.className = 'container-count';
  count.textContent = `${entry.domains.length} pattern${entry.domains.length === 1 ? '' : 's'}`;
  title.append(' ', count);
  head.append(title);

  const keepLabel = document.createElement('label');
  keepLabel.className = 'row';
  const keep = document.createElement('input');
  keep.type = 'checkbox';
  keep.checked = isConfigured && entry.keepCookies !== false;
  keep.dataset.keepFor = name;
  keepLabel.title =
    'Keeps every cookie in this container, whichever domain set it. Switch it off to have ' +
    'all of them removed once nothing in this container has the site open.';
  keepLabel.append(
    keep,
    Object.assign(document.createElement('span'), { textContent: 'Keep all cookies in this container' }),
  );
  head.append(keepLabel);

  if (isConfigured) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.dataset.removeContainer = name;
    remove.textContent = 'Clear rules';
    remove.title =
      'Removes this container from the configuration, so nothing opens in it and its ' +
      'cookies are cleaned. The container itself stays in Firefox.';
    head.append(remove);
  }

  card.append(head);

  if (!existsInFirefox) {
    const note = document.createElement('p');
    note.className = 'subtle';
    note.textContent =
      'No container in Firefox has this name. It will be created the first time a rule for it ' +
      'matches, but if the name is a leftover, clear its rules instead.';
    card.append(note);
  } else if (!isConfigured) {
    const note = document.createElement('p');
    note.className = 'subtle';
    note.textContent =
      'No rules yet, so nothing opens here and the cookies of anything that does are cleaned. ' +
      'Add patterns below to send sites here.';
    card.append(note);
  }

  card.append(domainsBox(name, entry.domains, `Domains for ${name}, one pattern per line`));
  return card;
}

/** The keep-list outside every container: no container, so no keep-cookies switch. */
function keepListCard(patterns) {
  const card = document.createElement('section');
  card.className = 'container-card';
  card.dataset.container = KEEP_LIST_KEY;

  const head = document.createElement('div');
  head.className = 'container-head';

  const title = document.createElement('h3');
  title.className = 'container-name';
  title.textContent = 'Cookies kept outside every container';
  title.append(
    ' ',
    Object.assign(document.createElement('span'), {
      className: 'container-count',
      textContent: `${patterns.length} pattern${patterns.length === 1 ? '' : 's'}`,
    }),
  );
  head.append(title);
  card.append(head);

  const note = document.createElement('p');
  note.className = 'subtle';
  note.textContent =
    'Sites listed here keep their cookies when they open outside every container; every other ' +
    'site outside a container has its cookies cleaned. This list does not send anything to a ' +
    'container.';
  card.append(note);

  card.append(domainsBox(KEEP_LIST_KEY, patterns, 'Domains kept outside containers, one pattern per line'));
  return card;
}

/** The editable list of patterns, shared by both kinds of card. */
function domainsBox(key, patterns, label) {
  const fragment = document.createDocumentFragment();

  const area = document.createElement('textarea');
  area.value = patterns.join('\n');
  area.spellcheck = false;
  area.dataset.domainsFor = key;
  area.setAttribute('aria-label', label);
  fragment.append(area);

  const status = document.createElement('p');
  status.className = 'save-state';
  status.dataset.statusFor = key;
  fragment.append(status);

  return fragment;
}

function renderContainers() {
  const { config, containerNames } = state;
  const configured = new Set(Object.keys(config.containers));

  // Carry over the text and cursor of any box with an unsaved edit, and of the focused one
  const carried = new Map();
  const focused = document.activeElement?.dataset?.domainsFor ?? null;
  for (const area of dom.containerList.querySelectorAll('[data-domains-for]')) {
    const name = area.dataset.domainsFor;
    if (!dirtyContainers.has(name) && name !== focused) continue;
    carried.set(name, { value: area.value, start: area.selectionStart, end: area.selectionEnd });
  }

  dom.containerList.replaceChildren();

  // The keep-list first: it governs ordinary browsing, which is most of it
  dom.containerList.append(keepListCard(config.keepOutsideContainers));

  // Then every container Firefox has, whether or not it has rules yet, since containers are
  // created in Firefox's own settings and this page has nothing to add them with.  Anything
  // configured that Firefox no longer has follows, flagged.
  const orphans = [...configured].filter((name) => !containerNames.includes(name)).sort((a, b) => a.localeCompare(b));
  for (const name of [...[...containerNames].sort((a, b) => a.localeCompare(b)), ...orphans]) {
    dom.containerList.append(
      containerCard(name, config.containers[name], { existsInFirefox: containerNames.includes(name) }),
    );
  }

  for (const [name, saved] of carried) {
    const area = dom.containerList.querySelector(`[data-domains-for="${CSS.escape(name)}"]`);
    if (!area) continue;
    area.value = saved.value;
    if (name === focused) {
      area.focus();
      area.setSelectionRange(saved.start, saved.end);
    }
  }
}

/** Refresh one card's pattern count without rebuilding it. */
function setCount(name, count) {
  const card = dom.containerList.querySelector(`[data-container="${CSS.escape(name)}"]`);
  const label = card?.querySelector('.container-count');
  if (label) label.textContent = `${count} pattern${count === 1 ? '' : 's'}`;
}

function setStatus(name, message, isError = false) {
  const status = dom.containerList.querySelector(`[data-status-for="${CSS.escape(name)}"]`);
  if (!status) return;
  status.textContent = message;
  status.classList.toggle('is-error', isError);
}

/** Persist one list, reporting the outcome next to its box. */
async function saveContainer(name, rawText) {
  const domains = rawText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

  const next = structuredClone(state.config);
  if (name === KEEP_LIST_KEY) {
    next.keepOutsideContainers = domains;
  } else {
    if (!next.containers[name]) {
      // The card showed "cookies are cleaned here" while it had no entry, so creating one must
      // not quietly flip that; the checkbox beside the box turns it on
      next.containers[name] = { keepCookies: false, domains: [] };
    }
    next.containers[name].domains = domains;
  }

  setStatus(name, 'Saving...');
  selfWrites++;
  try {
    await send({ action: 'saveConfig', config: next });
    state.config = next;
    // Only now is the box's content on disk; until this point a re-render had to keep it
    dirtyContainers.delete(name);
    setStatus(name, `Saved, ${domains.length} pattern${domains.length === 1 ? '' : 's'}`);
    setCount(name, domains.length);
    await refreshDerived();
  } catch (error) {
    // A quota failure is the likely cause and the user has to know which edit was refused
    setStatus(name, error.message || String(error), true);
  } finally {
    selfWrites--;
  }
}

function initContainerEditor() {
  dom.containerList.addEventListener('input', (event) => {
    const area = event.target.closest('[data-domains-for]');
    if (!area) return;
    const name = area.dataset.domainsFor;

    dirtyContainers.add(name);
    clearTimeout(saveTimers.get(name));
    setStatus(name, 'Editing...');
    saveTimers.set(
      name,
      setTimeout(() => {
        saveTimers.delete(name);
        saveContainer(name, area.value);
      }, AUTOSAVE_DELAY_MS),
    );
  });

  // Save immediately when a box loses focus, so a click away never loses an edit
  dom.containerList.addEventListener(
    'blur',
    (event) => {
      const area = event.target.closest?.('[data-domains-for]');
      if (!area) return;
      const name = area.dataset.domainsFor;
      if (!saveTimers.has(name)) return;
      clearTimeout(saveTimers.get(name));
      saveTimers.delete(name);
      saveContainer(name, area.value);
    },
    true,
  );

  dom.containerList.addEventListener('change', async (event) => {
    const keep = event.target.closest('[data-keep-for]');
    if (!keep) return;
    const name = keep.dataset.keepFor;
    const next = structuredClone(state.config);
    next.containers[name] ||= { keepCookies: false, domains: [] };
    next.containers[name].keepCookies = keep.checked;
    selfWrites++;
    try {
      await send({ action: 'saveConfig', config: next });
      state.config = next;
    } finally {
      selfWrites--;
    }
    setStatus(
      name,
      keep.checked
        ? 'Every cookie in this container is kept'
        : 'Every cookie in this container is cleaned',
    );
  });

  dom.containerList.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-remove-container]');
    if (!button) return;
    const name = button.dataset.removeContainer;
    const count = state.config.containers[name]?.domains.length ?? 0;
    const confirmed = window.confirm(
      `Clear "${name}" and its ${count} pattern${count === 1 ? '' : 's'} from the configuration?\n\n` +
        'The container itself stays in Firefox, but nothing will open in it and its cookies ' +
        'will be cleaned.',
    );
    if (!confirmed) return;

    const next = structuredClone(state.config);
    delete next.containers[name];
    await send({ action: 'saveConfig', config: next });
    await refresh();
  });

  dom.copyPrefsUrl.addEventListener('click', async () => {
    await navigator.clipboard.writeText(dom.containerPrefsUrl.textContent);
    dom.copyPrefsUrl.textContent = 'Copied';
    setTimeout(() => {
      dom.copyPrefsUrl.textContent = 'Copy address';
    }, 2000);
  });
}

// ---------------------------------------------------------------------------
// Rule tester
// ---------------------------------------------------------------------------

function initRuleTester() {
  const run = () => {
    dom.ruleTestResult.textContent = describeRuleTest(dom.ruleTestUrl.value, state.config);
  };
  dom.ruleTestButton.addEventListener('click', run);
  dom.ruleTestUrl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') run();
  });
}

// ---------------------------------------------------------------------------
// Domain hop tracker
// ---------------------------------------------------------------------------

let trackerRunning = false;

function hopToText(hop) {
  if (typeof hop === 'string') return hop; // tolerate anything older
  const time = new Date(hop.time).toLocaleTimeString([], { hour12: false });
  const where = hop.container ? ` (in ${hop.container})` : '';
  return `[${time}] ${hop.from} -> ${hop.to}${where}`;
}

function renderHops(hops) {
  dom.hopLogList.replaceChildren();

  if (hops.length === 0) {
    const empty = document.createElement('li');
    empty.textContent = 'No domain hops were recorded during this session.';
    dom.hopLogList.append(empty);
    return;
  }

  for (const hop of hops) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.className = 'hop-text';
    label.textContent = hopToText(hop);
    item.append(label);

    if (hop.container && hop.to) {
      const add = document.createElement('button');
      add.type = 'button';
      add.textContent = `Add ${hop.to} to ${hop.container}`;
      add.title = `Adds "${hop.to}" to the domain list of "${hop.container}"`;
      add.addEventListener('click', async () => {
        add.disabled = true;
        await send({ action: 'addRule', pattern: hop.to, container: hop.container });
        add.textContent = 'Added';
        await refresh();
      });
      item.append(add);
    }
    dom.hopLogList.append(item);
  }
}

function setTrackerButton(running) {
  trackerRunning = running;
  dom.toggleTrackerButton.textContent = running ? 'Stop Tracker' : 'Start Tracker';
}

function initHopTracker() {
  dom.toggleTrackerButton.addEventListener('click', async () => {
    if (trackerRunning) {
      const hops = await send({ action: 'stopHops' });
      setTrackerButton(false);
      renderHops(hops);
      dom.hopLogModal.showModal();
    } else {
      await send({ action: 'startHops' });
      setTrackerButton(true);
    }
  });

  dom.closeModalButton.addEventListener('click', () => dom.hopLogModal.close());

  dom.copyHopsButton.addEventListener('click', async () => {
    const hops = await send({ action: 'getHops' });
    await navigator.clipboard.writeText(hops.map(hopToText).join('\n'));
    dom.copyHopsButton.textContent = 'Copied';
    setTimeout(() => {
      dom.copyHopsButton.textContent = 'Copy as text';
    }, 2000);
  });
}

// ---------------------------------------------------------------------------
// Host permissions
// ---------------------------------------------------------------------------

const ALL_URLS = { origins: ['<all_urls>'] };

async function refreshPermissionBanner() {
  const granted = await browser.permissions.contains(ALL_URLS);
  dom.permissionBanner.hidden = granted;
  if (granted) return;

  text(dom.permissionTitle, 'Access to websites is needed');
  text(
    dom.permissionBody,
    'Firefox asks for site access separately under Manifest V3. Until it is granted, tabs ' +
      'cannot be moved into containers and cookies cannot be cleaned.',
  );
  text(dom.permissionButton, 'Grant access to all sites');
}

function initPermissions() {
  dom.permissionButton.addEventListener('click', async () => {
    // permissions.request has to be called from a user gesture
    const granted = await browser.permissions.request(ALL_URLS);
    if (granted) {
      dom.permissionBanner.hidden = true;
    } else {
      text(dom.permissionBody, 'Access was not granted, so nothing is being applied yet.');
    }
  });
}

// ---------------------------------------------------------------------------
// Loading and refreshing
// ---------------------------------------------------------------------------

/** Update everything derived from the configuration, without rebuilding the editor. */
async function refreshDerived() {
  const compiled = compileConfig(state.config);
  text(dom.statContainers, String(Object.keys(state.config.containers).length));
  text(dom.statRules, String(compiled.rules.length));
  text(dom.statFirefoxContainers, String(state.containerNames.length));
  text(dom.statKeepList, String(state.config.keepOutsideContainers.length));

  if (compiled.conflicts.length > 0) {
    dom.conflictBanner.hidden = false;
    dom.conflictBanner.textContent =
      'These patterns are claimed by more than one container, and the first one wins: ' +
      compiled.conflicts
        .map((conflict) => `${conflict.pattern} (${conflict.containers.join(' and ')})`)
        .join('; ');
  } else {
    dom.conflictBanner.hidden = true;
  }

  const usage = await send({ action: 'getSyncUsage' });
  text(
    dom.syncUsage,
    `${usage.bytes.toLocaleString()} of ${usage.limits.BYTES.toLocaleString()} bytes used, ` +
      `across ${usage.items} of ${usage.limits.ITEMS} sync items.`,
  );
}

async function refresh() {
  state = await send({ action: 'getState' });

  const duplicates = state.duplicateNames ?? [];
  dom.inertBanner.hidden = duplicates.length === 0;
  if (duplicates.length > 0) {
    text(
      dom.inertBannerText,
      `More than one container is named ${duplicates.map((entry) => `"${entry.name}"`).join(', ')}. ` +
        'A rule naming it cannot be resolved to one cookie jar, so no tabs are being moved ' +
        'and no cookies cleaned. Rename or remove the duplicate to resume.',
    );
  }

  text(
    dom.syncSource,
    {
      sync: 'Settings are stored in your Firefox Account sync storage.',
      mirror: 'Settings were loaded from the local copy; sync storage is empty.',
      empty: 'Nothing is stored yet. Add a container below to begin.',
    }[state.source] ?? '',
  );

  applySettingsToForm(state.settings);
  renderContainers();
  await refreshDerived();
}

function collectDom() {
  const missing = [];
  for (const id of IDS) {
    const element = document.getElementById(id);
    if (!element) missing.push(id);
    dom[id] = element;
  }
  if (missing.length > 0) {
    // Catches markup and script drifting apart at once, rather than one null at a time
    throw new Error(`Options page elements not found: ${missing.join(', ')}`);
  }
}

async function init() {
  collectDom();

  const version = browser.runtime.getManifest().version;
  text(dom.version, version);
  text(dom.aboutVersion, version);

  initRouting();
  initSettings();
  initContainerEditor();
  initRuleTester();
  initHopTracker();
  initPermissions();

  await refreshPermissionBanner();
  await refresh();

  const hops = await send({ action: 'getHops' });
  const recording = (await browser.storage.local.get('isRecordingHops')).isRecordingHops === true;
  setTrackerButton(recording);
  if (hops.length > 0) renderHops(hops);

  // Another device, the popup or the hop tracker can all change the configuration.  A change
  // this page caused is skipped: refreshing on it would rebuild the box being typed in, and
  // saveContainer has already updated the card.
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (selfWrites > 0) {
      refreshDerived();
      return;
    }
    refresh();
  });

  console.debug('[CCM] options page ready');
}

init().catch((error) => {
  console.error('[CCM] options page failed to start:', error);
  document.body.prepend(
    Object.assign(document.createElement('div'), {
      className: 'banner banner-error',
      textContent: `The settings page failed to start: ${error.message}`,
    }),
  );
});
