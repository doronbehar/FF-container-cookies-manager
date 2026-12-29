# Container Cookies Manager

[![Get the add-on](assets/banner.svg)](https://addons.mozilla.org/en-US/firefox/addon/container-cookies-manager/)

A Firefox extension that does two jobs from one configuration: it opens each domain in the container you assign it to, and it removes the cookies no container is set to keep.

It replaces [FF-Auto-Containers][ffac] and [Cookie AutoDelete][cad] working side by side, which means maintaining two overlapping domain lists.
Here there is one list per container, and all of it lives in `storage.sync`, so a second machine picks it up (in [contrast to Cookie AutoDelete](https://github.com/Cookie-AutoDelete/Cookie-AutoDelete/issues/30)).

[ffac]: https://github.com/Shajirr/FF-Auto-Containers
[cad]: https://github.com/Cookie-AutoDelete/Cookie-AutoDelete

## The model

| Container | Keeps cookies | Domains |
| --- | --- | --- |
| Gmail | yes | `mail.google.com`, `docs.google.com` |
| Google | yes | `*.google.com`, `*.youtube.com` |
| Throwaway | no | `*.tracker.test` |

Alongside it sits one more list, of the domains that keep their cookies while open outside every container: `*.archlinux.org`, `news.ycombinator.com`.

**Assignment.** A domain on a container's list opens in that container.
A domain on no list opens outside every container — following a link out of a container leaves that container behind.
The most specific pattern wins, so `docs.google.com` can go to Gmail while `*.google.com` goes to Google.

**Cookies.** A named container is all or nothing.
Keeping cookies keeps *every* cookie in that container, whichever domain set it, so a service spread over many domains keeps all of its cookies with no need to list them.
Not keeping the cookies in the container removes every cookie in it.

Nothing is ever removed while a tab in that same container still has the site open.

### Pattern syntax

The add-on describes it itself, under *Pattern syntax* in the Containers tab of the settings page, so there is one description to keep correct.
`*.example.com` covers `example.com` and every subdomain of it, which is the one worth knowing before reading any list.

## Features

- **Container assignment** before the request is sent, so no `Set-Cookie` ever lands in the container a tab is about to leave.
  The tab is replaced, keeping its position, window, focus, pinned state, opener and muted state.
- **Cookie cleanup** driven by tab events: a tab closing or changing domain schedules a sweep after a configurable delay.
  On by default.
  There is no periodic timer.
- **Two switches in the popup**, so neither needs the settings page: container assignment and cookie cleanup can be stopped and resumed independently.
  Manual cleaning keeps working with both off.
- **Partition-aware.** Firefox has partitioned third-party cookies by default since 141, and `cookies.getAll` hides them unless `partitionKey` is passed.
  Both upstreams predate this and miss most third-party cookies; this one does not.
- **Rule Tester** — check any address against the rules and see where it opens and whether its cookies survive.
- **Domain Hop Tracker** — record the domains a login or payment flow passes through, then add the intermediaries to the container that needs them with one click.
- **Everything in `storage.sync`**, split across items to fit Firefox's 8 KB-per-item limit.

### Containers themselves

Containers belong to Firefox, which syncs their names, colours and icons already, so this add-on neither creates nor styles them: make one in `about:preferences#containers` and it appears in the Containers tab ready for rules.
A container with no rules opens nothing and keeps nothing, which is the same state as one whose keep-cookies switch is off.

### Duplicate container names

Firefox lets two containers share a name, and the configuration names containers, so a shared name makes a rule unresolvable.
The extension then **stands down completely**: no tabs are moved, no cookies cleaned, the toolbar badge turns red, and the settings page says which name is duplicated.
Rename or remove the duplicate to resume.[^ffac-duplicates]

## Development

There is no build step and no bundler: the extension is plain ES modules, loaded by Firefox as they are.
Hence, normal `web-ext` commands such as `lint`, `build` and `run` work without further setup.

### Tests

Run:

```bash
node --test 'tests/*.test.js'  # unit tests, no dependencies
```

> [!NOTE]
> `node --test tests/` does **not** work on Node 24 — pass the glob.

## Licence

GPL-3.0-only.
The container assignment, pattern syntax, rule tester and domain hop tracker are derived from [FF-Auto-Containers][ffac] (GPL-3.0, © shajirr); the cookie cleanup engine, its settings and the popup layout from [Cookie AutoDelete][cad] (MIT, © 2017-2022 Kenny Do and CAD Team), whose notice is kept in `LICENSE.Cookie-AutoDelete` and in the headers of the files derived from it.
MIT code can be combined into a GPL-3.0 work, so the combination is GPL-3.0.
The bundled Public Suffix List is published under the [MPL 2.0](https://mozilla.org/MPL/2.0/).

The icon is ["Gift present cookie bow" by Iconixar](https://icon-icons.com/icon/gift-present-cookie-bow/112625), from [Icon-Icons.com](https://icon-icons.com/authors/664-iconixar), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
It is unchanged but for a `width` and `height` on the root element.

The *Get the Add-on* badge at the top of this file is Mozilla's, taken from [iconlogovector.com](https://iconlogovector.com/logo/firefox-browser-add-ons) and cut down to the dark badge alone; Firefox and the Firefox logo are trademarks of the Mozilla Foundation.

Thanks to both projects, and to Iconixar for the icon.

[^ffac-duplicates]: FF-Auto-Containers silently picks the first match instead; this is deliberately stricter.
