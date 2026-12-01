/*
 * NixOS Update Checker — a GNOME Shell extension
 *
 * Copyright (C) 2026 Adam Tjörnhammar (@adam-tj)
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation; either version 2 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software
 * Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    parseLock, uncheckableReason, gitUrlFor, compareUrl, pickRef, gitErrorMessage,
    ageDays, formatAgo, splitList, orderInputs, parseClock, withinWindow,
    stableRelease, compareReleases, finalReleases, supportEnds, monthPassed,
} from './lock.js';

const GIT_TIMEOUT_SECONDS = 20;

// The newest built generation: what the next boot will use. `nixos-rebuild
// boot` moves this without touching /run/current-system.
const PENDING_NIXOS_VERSION = '/nix/var/nix/profiles/system/sw/bin/nixos-version';

const NIXPKGS_GIT = 'https://github.com/NixOS/nixpkgs.git';

// New NixOS releases come out twice a year; once a day is plenty.
const RELEASE_LOOKUP_SECONDS = 24 * 60 * 60;

const ICON_NAMES = ['current', 'outdated', 'unknown', 'checking', 'reboot'];

// '#ff5555', '#f55', or the 'rgb(255,85,85)' / 'rgba(...)' form the colour
// picker stores. Nothing else gets near an SVG file.
const SAFE_COLOR = /^(#[0-9a-f]{3,8}|rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+\s*)?\))$/i;

/*
 * Our own notification source, so notifications carry the extension's name
 * and stay in the list under the clock until dismissed. Main.notify() marks
 * them transient, which deletes them as soon as the 4-second banner hides.
 *
 * Kept at module level and deliberately not destroyed in disable(): the shell
 * disables extensions while the screen is locked, and destroying the source
 * then would wipe the notifications exactly while you are away. The shell
 * destroys the source itself once its last notification is dismissed.
 */
let notificationSource = null;

function sendNotification(icon, title, body) {
    if (!notificationSource) {
        notificationSource = new MessageTray.Source({title: 'NixOS Update Checker', icon});
        notificationSource.connect('destroy', () => {
            notificationSource = null;
        });
        Main.messageTray.add(notificationSource);
    }
    const notification = new MessageTray.Notification({
        source: notificationSource,
        title,
        body,
    });
    notificationSource.addNotification(notification);
}

// Run a command and return trimmed stdout.
function run(argv) {
    return new Promise((resolve, reject) => {
        try {
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, out, err] = p.communicate_utf8_finish(res);
                    if (!p.get_successful())
                        reject(new Error(err?.trim() || `${argv[0]} failed`));
                    else
                        resolve((out ?? '').trim());
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

/**
 * Ask a git server for the refs matching `patterns`, without cloning.
 * No GitHub API quota is involved, and it works for any git host.
 */
function gitLsRemote(url, ...patterns) {
    return new Promise((resolve, reject) => {
        let proc;
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            });
            // Never block waiting for credentials on a private repo.
            launcher.setenv('GIT_TERMINAL_PROMPT', '0', true);
            launcher.setenv('GIT_ASKPASS', '', true);
            launcher.setenv('SSH_ASKPASS', '', true);
            launcher.setenv('GCM_INTERACTIVE', 'never', true);
            // `--` stops git treating a URL from flake.lock as an option;
            // without it a crafted `--upload-pack=...` input would be honoured.
            proc = launcher.spawnv(['git', 'ls-remote', '--exit-code', '--', url, ...patterns]);
        } catch (e) {
            reject(new Error('git could not be run'));
            return;
        }

        let timedOut = false;
        const timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, GIT_TIMEOUT_SECONDS, () => {
            timedOut = true;
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });

        proc.communicate_utf8_async(null, null, (p, res) => {
            if (!timedOut)
                GLib.source_remove(timeoutId);
            try {
                const [, out, err] = p.communicate_utf8_finish(res);
                if (timedOut) {
                    reject(new Error('timed out'));
                } else if (!p.get_successful()) {
                    const e = new Error(gitErrorMessage(err, p.get_exit_status()));
                    e.exitCode = p.get_exit_status();   // 2: nothing matched
                    reject(e);
                } else {
                    resolve(out ?? '');
                }
            } catch (e) {
                reject(e);
            }
        });
    });
}

/** "14:32" for today, "26 Oct 20:15" for anything older. */
function formatStamp(unixSeconds) {
    const when = GLib.DateTime.new_from_unix_local(unixSeconds);
    const now = GLib.DateTime.new_now_local();
    const sameDay = when.get_year() === now.get_year() &&
        when.get_day_of_year() === now.get_day_of_year();
    return when.format(sameDay ? '%H:%M' : '%e %b %H:%M').trim();
}

function readLink(path) {
    try {
        return GLib.file_read_link(path);
    } catch (e) {
        return null;
    }
}

/**
 * Compare the booted system with the current one.
 * A plain rebuild is applied live, so only a changed kernel, initrd or module
 * set actually calls for a reboot.
 */
function rebootStatus() {
    const parts = ['kernel', 'initrd', 'kernel-modules'];
    const booted = parts.map(p => readLink(`/run/booted-system/${p}`));
    const current = parts.map(p => readLink(`/run/current-system/${p}`));
    if (booted.includes(null) || current.includes(null))
        return null;   // not a NixOS layout we understand

    return {
        kernelChanged: parts.some((_, i) => booted[i] !== current[i]),
        systemChanged: readLink('/run/booted-system') !== readLink('/run/current-system'),
    };
}

function readFile(path) {
    return new Promise((resolve, reject) => {
        Gio.File.new_for_path(path).load_contents_async(null, (f, res) => {
            try {
                const [, bytes] = f.load_contents_finish(res);
                resolve(new TextDecoder().decode(bytes));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function expandPath(p) {
    p = p.trim();
    if (p === '~')
        return GLib.get_home_dir();
    if (p.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), p.slice(2)]);
    return p;
}

function lockPathFor(setting) {
    const p = expandPath(setting);
    return p.endsWith('flake.lock') ? p : GLib.build_filenamev([p, 'flake.lock']);
}

/** Short name for a flake, taken from the folder holding its flake.lock. */
function flakeLabel(lockPath) {
    return GLib.path_get_basename(GLib.path_get_dirname(lockPath)) || 'flake';
}

/** Unique across flakes: two flakes may both have an input called nixpkgs. */
function rowKey(row) {
    return row.source ? `${row.source}/${row.name}` : row.name;
}

/**
 * Accept both the current grouped shape and the flat array written by caches
 * from before second-flake support, so an old cache still renders.
 */
function asGroups(value) {
    if (!Array.isArray(value))
        return value ?? null;
    if (value.length && value[0] && !('rows' in value[0]))
        return [{label: null, path: null, rows: value, error: null}];
    return value;
}

/**
 * Where an input's check failed this time, keep its earlier result, marked
 * stale, as long as the lock still pins the same revision. Without this,
 * going offline would turn every input into an error.
 */
function keepEarlierResults(groups, earlierGroups) {
    if (!groups)
        return groups;
    const earlier = new Map((asGroups(earlierGroups) ?? [])
        .flatMap(g => g.rows ?? [])
        .map(r => [rowKey(r), r]));

    return groups.map(g => ({
        ...g,
        rows: g.rows?.map(r => {
            const prev = earlier.get(rowKey(r));
            if (r.status !== 'error' || !prev || prev.rev !== r.rev ||
                !['current', 'behind'].includes(prev.status))
                return r;
            // Age and the system marker come from this check; the verdict
            // is the earlier one.
            return {...prev, age: r.age, isSystem: r.isSystem, stale: true};
        }) ?? null,
    }));
}

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(ext) {
        // 0.5 centres the menu on the icon, as the shell's own indicators do.
        super._init(0.5, 'NixOS Update Checker');
        this._ext = ext;
        this._settings = ext.getSettings();
        this._session = new Soup.Session({timeout: 20, user_agent: 'gnome-nixos-update-checker'});
        this._shaCache = new Map();   // owner/repo@ref -> {sha, etag}
        this._inflight = new Map();   // in-flight dedupe
        this._rateLimitedUntil = 0;
        this._lastSystemState = null;
        this._lastInputsKey = '';
        this._notified = new Set();   // inputs already announced while behind
        this._held = [];              // notifications waiting for quiet time to end
        this._overall = 'checking';

        this._tinted = new Map();     // cache of coloured icon variants
        this._icons = {};
        for (const n of ICON_NAMES) {
            this._icons[n] = Gio.FileIcon.new(
                Gio.File.new_for_path(`${ext.path}/icons/${n}-symbolic.svg`));
        }
        this._icon = new St.Icon({gicon: this._icons.checking, style_class: 'system-status-icon'});
        this.add_child(this._icon);

        this._status = new PopupMenu.PopupMenuItem('Checking…', {reactive: false});
        this._local = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._remote = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._pending = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._pending.visible = false;
        this._checked = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._reboot = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._reboot.visible = false;
        this._release = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._release.visible = false;
        for (const i of [this._status, this._local, this._remote, this._pending, this._reboot,
            this._release])
            this.menu.addMenuItem(i);

        // Supporting detail, dimmed so the eye lands on the status line.
        // Opacity rather than a colour keeps it right in light and dark themes.
        for (const i of [this._local, this._remote, this._pending])
            i.label.opacity = 150;

        // Footer styling, matching the version line below it.
        this._checked.label.style = 'font-size: 0.8em;';
        this._checked.label.opacity = 150;


        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._inputsSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._inputsSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.menu.addAction('Check now', () => this._checkSafely(true));
        this.menu.addAction('Settings', () => {
            // openPreferences() rejects asynchronously when prefs.js throws;
            // without this the shell logs an unhandled rejection instead.
            try {
                const p = ext.openPreferences();
                if (p?.catch)
                    p.catch(e => console.error(`nixos-update-checker: could not open preferences: ${e}`));
            } catch (e) {
                console.error(`nixos-update-checker: could not open preferences: ${e}`);
            }
        });

        this.menu.addMenuItem(this._checked);
        this._applyFooterVisibility();

        const version = ext.metadata['version-name'] ?? String(ext.metadata.version ?? '');
        if (version) {
            this._versionItem = new PopupMenu.PopupMenuItem(`Version ${version}`, {reactive: false});
            this._versionItem.label.style = 'font-size: 0.8em;';
            this._versionItem.label.opacity = 150;
            this.menu.addMenuItem(this._versionItem);
            this._applyVersionVisibility();
        }

        this._settingsIds = [
            this._settings.connect('changed::interval-minutes', () => this._schedule()),
            this._settings.connect('changed::channel', () => this._checkSoon()),
            this._settings.connect('changed::check-new-release', () => this._checkSoon()),
            this._settings.connect('changed::flake-path', () => this._checkSoon()),
            this._settings.connect('changed::flake-enabled', () => this._checkSoon()),
            this._settings.connect('changed::second-flake-enabled', () => this._checkSoon()),
            this._settings.connect('changed::flake-path-2', () => this._checkSoon()),
            this._settings.connect('changed::ignored-inputs', () => this._checkSoon()),
            this._settings.connect('changed::hide-when-current', () => this._applyVisibility()),
            this._settings.connect('changed::hide-inputs', () => this._rerenderInputs()),
            this._settings.connect('changed::input-order', () => this._rerenderInputs()),
            this._settings.connect('changed::check-reboot', () => {
                this._updateReboot();
                this._rerenderAll();
            }),
            this._settings.connect('changed::color-reboot', () => this._applyStyle()),
            this._settings.connect('changed::hide-system-lines', () => this._rerenderAll()),
            this._settings.connect('changed::show-version', () => this._applyVersionVisibility()),
            this._settings.connect('changed::show-last-checked',
                () => this._applyFooterVisibility()),
            this._settings.connect('changed::cache-results', () => {
                if (!this._settings.get_boolean('cache-results'))
                    this._clearCache();
            }),
            this._settings.connect('changed::only-outdated', () => this._rerenderInputs()),
            this._settings.connect('changed::color-system', () => this._applyStyle()),
            this._settings.connect('changed::color-inputs', () => this._applyStyle()),
            // Developer option. Bypasses quiet hours and the notify switch on
            // purpose; 0 is a reset, not a request.
            this._settings.connect('changed::test-notification', () => {
                if (this._settings.get_uint('test-notification') !== 0) {
                    sendNotification(this._icons.outdated, 'Test notification',
                        'Notifications from NixOS Update Checker are working.');
                }
            }),
            // Same path as a real notice: off with the notify switch, held
            // during quiet hours and delivered by the next check after them.
            this._settings.connect('changed::test-notification-real', () => {
                if (this._settings.get_uint('test-notification-real') !== 0 &&
                    this._settings.get_boolean('notify')) {
                    this._notify('Test notification (as a real notice)',
                        'This test followed quiet hours and the notification switch.');
                }
            }),
        ];

        this._watchNetwork();
        this._watchGenerations();
        this._schedule();

        // Show what we knew last time, so the menu is useful before the first
        // check completes (or if it never does).
        const cached = this._loadCache();
        if (cached?.sys)
            this._renderCached(cached, 'not yet rechecked');

        // Small delay so login isn't slowed down.
        this._startupId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._startupId = 0;
            this._checkSafely();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Re-check when connectivity returns. Waking from suspend looks the same,
     * so this covers that too. The signal is always connected and the setting
     * is read when it fires, so toggling it needs no re-wiring.
     */
    _watchNetwork() {
        this._netMonitor = Gio.NetworkMonitor.get_default();
        this._wasOnline = this._netMonitor.get_network_available();

        this._netId = this._netMonitor.connect('network-changed', (_monitor, available) => {
            const cameBack = available && !this._wasOnline;
            this._wasOnline = available;
            if (!cameBack || !this._settings.get_boolean('recheck-on-network'))
                return;

            // Let the connection settle; this signal often fires several times.
            if (this._netDebounceId)
                GLib.source_remove(this._netDebounceId);
            this._netDebounceId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
                this._netDebounceId = 0;
                this._checkSafely();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _schedule() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        const mins = this._settings.get_uint('interval-minutes');
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, mins * 60, () => {
            this._checkSafely();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // Settings fields write on every keystroke; wait for typing to stop.
    _checkSoon() {
        if (this._debounceId)
            GLib.source_remove(this._debounceId);
        this._debounceId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._debounceId = 0;
            this._checkSafely();
            return GLib.SOURCE_REMOVE;
        });
    }

    _headerInt(msg, name) {
        const v = msg.get_response_headers().get_one(name);
        const n = v ? parseInt(v, 10) : NaN;
        return Number.isFinite(n) ? n : null;
    }

    /**
     * Latest sha of owner/repo@ref, using conditional requests: GitHub does not
     * count 304 replies against the rate limit, so repeat checks are free.
     * Identical requests in one round share a single call.
     */
    _githubSha(owner, repo, ref) {
        const key = `${owner}/${repo}@${ref}`;
        if (this._inflight.has(key))
            return this._inflight.get(key);

        const promise = (async () => {
            const cached = this._shaCache.get(key);
            const now = GLib.get_real_time() / 1e6;
            if (this._rateLimitedUntil > now) {
                if (cached)
                    return {sha: cached.sha, stale: true};
                const e = new Error('rate limit');
                e.resetAt = this._rateLimitedUntil;
                throw e;
            }

            const msg = Soup.Message.new('GET',
                `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURI(ref)}`);
            const h = msg.get_request_headers();
            h.append('Accept', 'application/vnd.github.sha');
            if (cached?.etag)
                h.append('If-None-Match', cached.etag);

            const bytes = await new Promise((resolve, reject) => {
                this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
                    try {
                        resolve(sess.send_and_read_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });

            const status = msg.get_status();
            if (status === Soup.Status.NOT_MODIFIED && cached)
                return {sha: cached.sha, stale: false};

            if (status === 403 || status === 429) {
                const reset = this._headerInt(msg, 'x-ratelimit-reset');
                if (this._headerInt(msg, 'x-ratelimit-remaining') === 0 && reset)
                    this._rateLimitedUntil = reset;
                if (cached)
                    return {sha: cached.sha, stale: true};
                const e = new Error('rate limit');
                e.resetAt = reset;
                throw e;
            }
            if (status !== Soup.Status.OK) {
                const e = new Error(`HTTP ${status}`);
                e.status = status;
                throw e;
            }

            const sha = new TextDecoder().decode(bytes.get_data()).trim();
            if (!/^[0-9a-f]{40}$/.test(sha))
                throw new Error('unexpected response');
            this._shaCache.set(key, {sha, etag: msg.get_response_headers().get_one('etag')});
            this._rateLimitedUntil = 0;
            return {sha, stale: false};
        })();

        this._inflight.set(key, promise);
        promise.catch(() => {}).then(() => this._inflight.delete(key));
        return promise;
    }

    async _fetchText(url, accept = null, withDate = false) {
        const msg = Soup.Message.new('GET', url);
        if (accept)
            msg.get_request_headers().append('Accept', accept);
        const bytes = await new Promise((resolve, reject) => {
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
                try {
                    resolve(s.send_and_read_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
        });
        const status = msg.get_status();
        if (status !== Soup.Status.OK) {
            const err = new Error(`HTTP ${status}`);
            err.status = status;
            throw err;
        }
        const text = new TextDecoder().decode(bytes.get_data()).trim();
        if (!withDate)
            return text;

        // When the file was published. Absent or unparseable means unknown.
        const header = msg.get_response_headers().get_one('last-modified');
        const ms = header ? Date.parse(header) : NaN;
        return {text, modified: Number.isFinite(ms) ? Math.floor(ms / 1000) : null};
    }

    // ---- system check (nixos-version vs channel) -------------------------
    /**
     * Work out which channel the system follows.
     *
     * nixos-version reports the release the system belongs to; on unstable
     * that is the *next* release, which has no channel yet. So: if a channel
     * exists for that release the system is on stable, and if it 404s the
     * release is still unreleased, which means unstable.
     *
     * The answer is remembered per release, so a rebuild that changes the
     * release (an upgrade, a move between stable and unstable, or an
     * unstable system updated after a new release came out) detects again.
     */
    async _detectChannel(version) {
        const fallback = 'nixos-unstable';
        // Both "26.11.20261023.3ec6363 (Zokor)" and a bare "24.11 (Vicuna)".
        const m = version.match(/^(\d+\.\d+)/);
        if (!m)
            return fallback;
        const release = m[1];

        if (this._detected?.release === release)
            return this._detected.channel;

        let channel;
        try {
            await this._fetchText(`https://channels.nixos.org/nixos-${release}/git-revision`);
            channel = `nixos-${release}`;       // released, so this is a stable system
        } catch (e) {
            if (e.status === 404)
                channel = fallback;             // not released yet, so unstable
            else                                // offline: reuse whatever we found last time
                return this._settings.get_string('detected-channel') || fallback;
        }

        this._detected = {release, channel};
        this._settings.set_string('detected-channel', channel);
        return channel;
    }

    async _checkSystem(force = false) {
        const [localHash, version, pendingRaw] = await Promise.all([
            run(['nixos-version', '--hash']),
            run(['nixos-version']),
            // Optional: absent on unusual layouts, in which case we fall back
            // to judging by the running system alone, as before.
            GLib.file_test(PENDING_NIXOS_VERSION, GLib.FileTest.EXISTS)
                ? run([PENDING_NIXOS_VERSION, '--hash']).catch(() => null)
                : Promise.resolve(null),
        ]);
        const pendingHash = /^[0-9a-f]{40}$/.test(pendingRaw ?? '') ? pendingRaw : null;
        if (!/^[0-9a-f]{40}$/.test(localHash))
            throw new Error('nixos-version --hash gave no revision (see README)');

        // From here on the local revisions are known even if the channel
        // can't be reached. They are attached to any error, so the input
        // check can still tell which input built the system.
        try {
            const override = this._settings.get_string('channel').trim();
            const channel = override || await this._detectChannel(version);
            const detected = !override;

            // Runs alongside the channel request below, so it doesn't delay
            // the system result. Never rejects.
            const newRelease = this._newRelease(channel, force);

            let remoteHash, publishedAt;
            try {
                // The channel's Last-Modified header is when this revision became
                // available, which is the age that matters, not the install's.
                ({text: remoteHash, modified: publishedAt} = await this._fetchText(
                    `https://channels.nixos.org/${channel}/git-revision`, null, true));
            } catch (e) {
                throw new Error(e.status === 404 ? `channel "${channel}" not found` : e.message);
            }
            if (!/^[0-9a-f]{40}$/.test(remoteHash))
                throw new Error('Unexpected response from channels.nixos.org');

            // Judge "behind" by the newest *built* generation, so a completed
            // `nixos-rebuild boot` stops asking you to update and asks you to
            // reboot instead.
            const newest = pendingHash ?? localHash;
            return {
                channel, detected, version, localHash, remoteHash, publishedAt, pendingHash,
                pendingDiffers: !!pendingHash && pendingHash !== localHash,
                upToDate: newest === remoteHash,
                newRelease: await newRelease,
            };
        } catch (e) {
            e.localHash = localHash;
            e.pendingHash = pendingHash;
            throw e;
        }
    }

    /**
     * On a stable channel, the newest NixOS release newer than the one
     * installed, as {from: '25.11', to: '26.05', ended, endsLabel}, or null.
     * `ended` says whether the installed release still gets updates.
     *
     * A new release's channel appears weeks early, during its beta, so the
     * channel can't tell; nixpkgs's final release tag ("26.11", not
     * "26.11-beta") can. The lookup runs at most once a day (`force`, from
     * "Check now", skips the wait); in between, the last answer is reused.
     * Never throws: a failed lookup is retried at the next check.
     */
    async _newRelease(channel, force = false) {
        if (!this._settings.get_boolean('check-new-release'))
            return null;
        const from = stableRelease(channel);
        if (!from)
            return null;

        const now = Math.floor(GLib.get_real_time() / 1e6);
        const last = this._settings.get_int64('release-checked-at');
        if (force || now - last >= RELEASE_LOOKUP_SECONDS) {
            try {
                // Every final release seen, newer than `from` or not, so the
                // stored answer stays right if the channel changes before the
                // next lookup.
                const found = await this._lookupFinalReleases(from);
                const known = this._settings.get_strv('final-releases');
                const merged = [...new Set([...known, ...found])].sort(compareReleases);
                this._settings.set_strv('final-releases', merged);
                this._settings.set_int64('release-checked-at', now);
            } catch (e) {
                console.warn(`nixos-update-checker: release lookup failed: ${e.message}`);
            }
        }

        const newer = this._settings.get_strv('final-releases')
            .filter(r => compareReleases(r, from) > 0);
        if (!newer.length)
            return null;

        // Two newer releases: support certainly ended. One: it ends about a
        // month after that release, estimated from the version number; the
        // date only picks the wording, never whether there is a notice.
        const ends = supportEnds(from);
        const today = GLib.DateTime.new_now_local();
        const ended = newer.length >= 2 ||
            monthPassed(ends, {year: today.get_year(), month: today.get_month()});
        return {from, to: newer[newer.length - 1], ended, endsLabel: ends.label};
    }

    /** "which no longer gets updates" or "which gets updates until …", for the notice and the menu. */
    _supportNote(release) {
        return release.ended
            ? `which no longer gets updates`
            : `which gets updates until about the end of ${release.endsLabel}`;
    }

    /**
     * Ask nixpkgs for its release tags from the installed release's year
     * up to next year, and return the final releases among them, oldest
     * first. Throws on failure.
     */
    async _lookupFinalReleases(from) {
        const fromYear = Number(from.split('.')[0]);
        const thisYear = GLib.DateTime.new_now_local().get_year() % 100;
        const years = [];
        for (let y = fromYear; y <= Math.max(fromYear, thisYear) + 1; y++)
            years.push(String(y).padStart(2, '0'));

        let names;
        if (GLib.find_program_in_path('git') !== null) {
            try {
                const out = await gitLsRemote(NIXPKGS_GIT, ...years.map(y => `refs/tags/${y}.*`));
                names = out.split('\n').map(l => l.split('\t')[1]).filter(Boolean);
            } catch (e) {
                if (e.exitCode !== 2)       // 2 means no tags matched: a valid answer
                    throw e;
                names = [];
            }
        } else {
            // Without git: one GitHub API request per year, by tag prefix.
            names = [];
            for (const y of years) {
                const text = await this._fetchText(
                    `https://api.github.com/repos/NixOS/nixpkgs/git/matching-refs/tags/${y}.`,
                    'application/vnd.github+json');
                names.push(...JSON.parse(text).map(r => r.ref));
            }
        }
        return finalReleases(names);
    }

    // ---- flake input check (flake.lock vs GitHub) -------------------------
    /**
     * Check every configured flake. Returns one group per flake, or null when
     * no flake is configured at all. Each group fails independently, so a
     * broken second flake can't hide the first one's results.
     */
    async _checkInputs(systemHashes = []) {
        if (!this._settings.get_boolean('flake-enabled'))
            return null;

        const paths = [this._settings.get_string('flake-path').trim()];
        if (this._settings.get_boolean('second-flake-enabled'))
            paths.push(this._settings.get_string('flake-path-2').trim());

        const configured = paths.filter(Boolean);
        if (!configured.length)
            return null;

        const labelled = configured.length > 1;
        return Promise.all(configured.map(async setting => {
            const path = lockPathFor(setting);
            const label = labelled ? flakeLabel(path) : null;
            try {
                const rows = await this._rowsFor(path, systemHashes);
                rows.forEach(r => {
                    r.source = label;
                });
                return {label, path, rows, error: null};
            } catch (e) {
                return {label, path, rows: null, error: e.message};
            }
        }));
    }

    async _rowsFor(path, systemHashes) {
        let text;
        try {
            text = await readFile(path);
        } catch (e) {
            throw new Error(`cannot read ${path}`);
        }
        let inputs;
        try {
            inputs = parseLock(text);
        } catch (e) {
            throw new Error(`${path} is not a valid flake.lock`);
        }

        const ignored = new Set(splitList(this._settings.get_string('ignored-inputs')));
        const now = GLib.get_real_time() / 1e6;
        const haveGit = GLib.find_program_in_path('git') !== null;

        return Promise.all(inputs.map(async input => {
            const row = {
                name: input.name,
                age: formatAgo(ageDays(input.lastModified, now)),
                lastModified: input.lastModified,
                isSystem: systemHashes.includes(input.rev),
                status: 'current',
                detail: input.ref ?? 'default branch',
                url: null,
                rev: input.rev,
            };
            if (ignored.has(input.name)) {
                row.status = 'ignored';
                return row;
            }
            const why = uncheckableReason(input);
            if (why) {
                row.status = 'unchecked';
                row.detail = why;
                row.pinned = input.pinned;
                return row;
            }
            try {
                const {sha, stale} = haveGit
                    ? {sha: await this._latestViaGit(input), stale: false}
                    : await this._latestViaApi(input);
                if (!/^[0-9a-f]{40}$/.test(sha ?? ''))
                    throw new Error('no revision returned');
                if (sha !== input.rev) {
                    row.status = 'behind';
                    row.url = compareUrl(input, sha);
                }
                row.stale = stale;
            } catch (e) {
                row.status = 'error';
                row.detail = e.resetAt !== undefined
                    ? `GitHub rate limit${e.resetAt ? `, resets ${GLib.DateTime.new_from_unix_local(e.resetAt).format('%H:%M')}` : ''}`
                    : e.status === 404 ? 'branch not found' : e.message;
            }
            return row;
        }));
    }

    // Preferred: no API quota, and works for any git host.
    async _latestViaGit(input) {
        const out = await gitLsRemote(gitUrlFor(input), input.ref ?? 'HEAD');
        return pickRef(out, input.ref);
    }

    // Fallback when git isn't on PATH. GitHub only, with ETag caching.
    _latestViaApi(input) {
        if (input.type !== 'github' || input.host)
            throw new Error('needs git installed');
        return this._githubSha(input.owner, input.repo, input.ref ?? 'HEAD');
    }

    // ---- orchestration ------------------------------------------------
    /** `force` comes from "Check now": it also skips the once-a-day release lookup limit. */
    _checkSafely(force = false) {
        this.check(force).catch(e => console.error(`nixos-update-checker: check failed: ${e}`));
    }

    async check(force = false) {
        if (this._checking || this._destroyed)
            return;
        this._checking = true;

        if (this._rendered) {
            // Something useful is already on screen (a cached or earlier
            // result). Swapping the icon to a spinner and back just makes it
            // flicker, so only note the re-check on the timestamp line.
            this._checked.label.text = 'Checking…';
        } else {
            this._overall = 'checking';
            this._icon.gicon = this._icons.checking;
            this._applyStyle();
            this._status.label.text = 'Checking…';
        }

        let sys = null, sysErr = null, rows = null, rowsErr = null;
        try {
            sys = await this._checkSystem(force);
        } catch (e) {
            sysErr = e;
        }
        // A failed system check still knows the local revisions (see
        // _checkSystem), so the input that built the system is still marked.
        const known = sys ?? sysErr ?? {};
        try {
            rows = await this._checkInputs([known.localHash, known.pendingHash].filter(Boolean));
        } catch (e) {
            rowsErr = e;
        }

        // The indicator can be destroyed while a check is in flight (extension
        // disabled, shell restarted); touching its widgets then throws.
        if (this._destroyed) {
            this._checking = false;
            return;
        }

        try {
            // If the system check failed, a remembered system result beats a
            // blank one; the inputs checked just now are still shown.
            const cached = sysErr ? this._loadCache() : null;
            if (cached?.sys) {
                this._showWithCachedSystem(cached, sysErr, rows, rowsErr);
                return;
            }

            this._lastResult = {sys, sysErr, rows, rowsErr, note: null};
            this._updateReboot(sys);
            this._render(sys, sysErr, rows, rowsErr);
            this._saveCache(sys, rows);
            const now = GLib.DateTime.new_now_local().format('%H:%M');
            this._checked.label.text = `Last checked: ${now}`;
        } finally {
            this._checking = false;
        }
    }

    /**
     * Draw a result. `opts.note` is appended to the status line; `opts.quiet`
     * means the result is not news (restored from cache, or redrawn after a
     * setting changed), so nothing is announced.
     */
    _render(sys, sysErr, groupsIn, rowsErr, opts = {}) {
        if (this._destroyed)
            return;
        const groups = asGroups(groupsIn);
        const allRows = (groups ?? []).flatMap(g => g.rows ?? []);
        const behind = allRows.filter(r => r.status === 'behind' && !r.isSystem);

        // System lines
        if (sys) {
            this._local.label.text = `Installed: ${sys.version}  (${sys.localHash.slice(0, 7)})`;
            this._remote.label.text =
                `Latest ${sys.channel}${sys.detected ? ' (detected)' : ''}: ${sys.remoteHash.slice(0, 7)}`;
        } else {
            this._local.label.text = '';
            this._remote.label.text = '';
        }

        // Overall state: system behind > inputs behind > current > unknown
        let overall, systemText;
        if (sys && !sys.upToDate) {
            overall = 'outdated';
            systemText = `Update available${this._publishedNote(sys)}`;
        } else if (sys) {
            systemText = sys.pendingDiffers
                ? 'Update installed — reboot to apply'
                : `System up to date with ${sys.channel}`;
            overall = 'current';
        } else {
            systemText = `Could not check system: ${sysErr.message}`;
            overall = 'unknown';
        }
        if (overall !== 'outdated' && behind.length > 0) {
            overall = 'inputs';
            systemText += `; ${behind.length} flake input${behind.length === 1 ? '' : 's'} behind`;
        }
        // Lowest priority: only when nothing is behind.
        if (overall === 'current' && this._rebootNeeded) {
            overall = 'reboot';
            if (!sys?.pendingDiffers)       // already said so above
                systemText += '; reboot needed';
        }
        if (opts.note)
            systemText += ` · ${opts.note}`;
        this._status.label.text = systemText;

        // One switch hides the whole system block. The status line survives a
        // failed check, because the error text appears nowhere else.
        const hideLines = this._settings.get_boolean('hide-system-lines');
        this._status.visible = !hideLines || overall === 'unknown';
        this._local.visible = !hideLines && !!sys;
        this._remote.visible = !hideLines && !!sys;
        this._pending.visible = !hideLines && !!sys?.pendingDiffers;
        if (sys?.pendingDiffers)
            this._pending.label.text = `Pending after reboot: ${sys.pendingHash.slice(0, 7)}`;
        // Not one of the system lines that switch hides: it is rare and
        // stays only until you upgrade.
        const release = sys?.newRelease;
        this._release.visible = !!release;
        if (release)
            this._release.label.text = `NixOS ${release.to} is available — you're on ${release.from}, ${this._supportNote(release)}`;
        this._overall = overall;
        this._icon.gicon = this._icons[overall === 'inputs' ? 'outdated' : overall];
        this._applyStyle();

        this._renderInputs(groups, rowsErr, sys);

        // Notifications (only on a change, not at every check). A quiet
        // render is not news: seed the state so a fresh check that confirms
        // it stays quiet too.
        const key = behind.map(rowKey).sort().join(',');
        const behindNames = behind.map(rowKey);

        // An input that is current again may be announced the next time it
        // slips. A failed check is NOT a return to current — treating it as
        // one is what makes a flaky connection re-announce the same input.
        for (const r of allRows) {
            if (r.status === 'current')
                this._notified.delete(rowKey(r));
        }

        if (opts.quiet) {
            // Already announced earlier; don't repeat it.
            behindNames.forEach(n => this._notified.add(n));
        } else if (this._settings.get_boolean('notify')) {
            if (!this._inQuietHours())
                this._flushHeld();

            if (sys && !sys.upToDate && this._lastSystemState !== 'outdated')
                this._notify('NixOS update available', `A newer ${sys.channel} revision is out${this._publishedNote(sys)}.`);

            // Once per release, across sessions.
            const release = sys?.newRelease;
            if (release && this._settings.get_string('announced-release') !== release.to) {
                this._notify(`NixOS ${release.to} is out`,
                    `You're on ${release.from}, ${this._supportNote(release)}.`);
                this._settings.set_string('announced-release', release.to);
            }

            if (this._settings.get_boolean('notify-per-episode')) {
                const fresh = behindNames.filter(n => !this._notified.has(n));
                if (fresh.length)
                    this._notify('Flake inputs behind', fresh.join(', '));
            } else if (key && key !== this._lastInputsKey) {
                this._notify('Flake inputs behind', behindNames.join(', '));
            }
            behindNames.forEach(n => this._notified.add(n));
        }
        this._lastInputsKey = key;
        this._lastSystemState = sys ? (sys.upToDate ? 'current' : 'outdated') : 'unknown';
        this._rendered = true;
        this._applyVisibility();
    }

    /** " — published 2 days ago", or nothing if the date is unknown. */
    _publishedNote(sys) {
        if (!sys?.publishedAt)
            return '';
        const secs = Math.max(0, GLib.get_real_time() / 1e6 - sys.publishedAt);
        const hours = Math.floor(secs / 3600);
        const days = Math.floor(secs / 86400);
        let ago;
        if (hours < 1)
            ago = 'less than an hour ago';
        else if (days < 1)
            ago = `${hours} hour${hours === 1 ? '' : 's'} ago`;
        else
            ago = `${days} day${days === 1 ? '' : 's'} ago`;
        return ` — published ${ago}`;
    }

    // ---- persistent cache of the last result -----------------------------
    _cachePath() {
        return GLib.build_filenamev(
            [GLib.get_user_cache_dir(), 'nixos-update-checker', 'last-result.json']);
    }

    _saveCache(sys, rows) {
        if (!this._settings.get_boolean('cache-results') || (!sys && !rows))
            return;
        try {
            const path = this._cachePath();
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
            const json = JSON.stringify({
                savedAt: Math.floor(GLib.get_real_time() / 1e6),
                sys, rows,
            });
            // Encode explicitly: file_set_contents takes bytes, and passing a
            // plain string is not reliably marshalled.
            GLib.file_set_contents(path, new TextEncoder().encode(json));
        } catch (e) {
            // Best effort, but say so rather than failing silently.
            console.warn(`nixos-update-checker: could not write cache: ${e}`);
        }
    }

    _loadCache() {
        if (!this._settings.get_boolean('cache-results'))
            return null;
        try {
            const [ok, bytes] = GLib.file_get_contents(this._cachePath());
            if (!ok)
                return null;
            const data = JSON.parse(new TextDecoder().decode(bytes));
            return typeof data?.savedAt === 'number' ? data : null;
        } catch (e) {
            // A missing file on first run is normal and not worth reporting.
            if (!(e instanceof GLib.FileError && e.code === GLib.FileError.NOENT))
                console.warn(`nixos-update-checker: could not read cache: ${e}`);
            return null;
        }
    }

    _clearCache() {
        try {
            GLib.unlink(this._cachePath());
        } catch (e) {
            // nothing to clean up
        }
    }

    /** Show the previous result straight away, clearly marked as not rechecked. */
    _renderCached(cached, note) {
        // Ages are relative, so recompute rather than replaying stale strings.
        const now = GLib.get_real_time() / 1e6;
        const groups = asGroups(cached.rows)?.map(g => ({
            ...g,
            rows: g.rows?.map(r => ({
                ...r,
                age: formatAgo(ageDays(r.lastModified, now)),
            })) ?? null,
        })) ?? null;

        this._lastResult = {sys: cached.sys, sysErr: null, rows: groups, rowsErr: null, note};
        this._updateReboot(cached.sys);
        this._render(cached.sys, null, groups, null, {note, quiet: true});
        this._checked.label.text = `Last checked: ${formatStamp(cached.savedAt)}`;
    }

    /**
     * The system check failed but an earlier result exists. Show that system
     * result, marked as not rechecked, with the inputs from this check. This
     * is a real check of the inputs, so newly behind ones are still announced.
     * Nothing is cached: the system part is not new.
     */
    _showWithCachedSystem(cached, sysErr, groups, rowsErr) {
        const note = `not rechecked since ${formatStamp(cached.savedAt)}: ${sysErr.message}`;
        const rows = keepEarlierResults(groups, cached.rows);

        this._lastResult = {sys: cached.sys, sysErr: null, rows, rowsErr, note};
        this._updateReboot(cached.sys);
        this._render(cached.sys, null, rows, rowsErr, {note});
        const now = GLib.DateTime.new_now_local().format('%H:%M');
        this._checked.label.text = `Last checked: ${now}`;
    }

    // Local and instant: no network, no flake.lock.
    _updateReboot(sys = this._lastResult?.sys) {
        if (this._destroyed)
            return;
        if (!this._settings.get_boolean('check-reboot')) {
            this._rebootNeeded = false;
            this._reboot.visible = false;
            return;
        }
        const st = rebootStatus();
        const waiting = !!sys?.pendingDiffers;
        this._rebootNeeded = waiting || !!st?.kernelChanged;
        this._reboot.label.text = waiting
            ? '⚠ Reboot needed — a newer generation is waiting'
            : '⚠ Reboot needed — kernel changed since boot';
        this._reboot.visible = this._rebootNeeded;
    }

    /**
     * React the moment the system changes: `switch` repoints
     * /run/current-system, `boot` repoints /nix/var/nix/profiles/system.
     * Both are replaced rather than edited, so watch the directories and
     * filter by name. Costs nothing between rebuilds.
     */
    _watchGenerations() {
        this._genMonitors = [];
        const watch = (dir, name) => {
            try {
                const monitor = Gio.File.new_for_path(dir)
                    .monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
                monitor.connect('changed', (_m, file, other) => {
                    if (file?.get_basename() === name || other?.get_basename() === name)
                        this._generationChanged();
                });
                this._genMonitors.push(monitor);
            } catch (e) {
                console.warn(`nixos-update-checker: cannot watch ${dir}: ${e}`);
            }
        };
        watch('/run', 'current-system');
        watch('/nix/var/nix/profiles', 'system');
    }

    // A rebuild touches several things at once; wait for it to settle.
    _generationChanged() {
        if (this._genDebounceId)
            GLib.source_remove(this._genDebounceId);
        this._genDebounceId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._genDebounceId = 0;
            this._checkSafely();
            return GLib.SOURCE_REMOVE;
        });
    }

    _inQuietHours() {
        if (!this._settings.get_boolean('quiet-hours'))
            return false;
        const from = parseClock(this._settings.get_string('quiet-from'));
        const to = parseClock(this._settings.get_string('quiet-to'));
        if (from === null || to === null)
            return false;       // unparseable window: never suppress
        const now = GLib.DateTime.new_now_local();
        return withinWindow(now.get_hour() * 60 + now.get_minute(), from, to);
    }

    /** Hold rather than drop: a held notice is delivered once quiet time ends. */
    _notify(title, body) {
        if (!this._inQuietHours()) {
            sendNotification(this._icons.outdated, title, body);
            return;
        }
        const key = `${title}\n${body}`;
        if (!this._held.some(h => h.key === key))
            this._held.push({key, title, body});
    }

    _flushHeld() {
        if (!this._held.length)
            return;
        const held = this._held;
        this._held = [];
        for (const h of held)
            sendNotification(this._icons.outdated, h.title, h.body);
    }

    /** Redraw from the last result, without re-notifying. */
    _rerenderAll() {
        const last = this._lastResult;
        if (last)
            this._render(last.sys, last.sysErr, last.rows, last.rowsErr, {note: last.note, quiet: true});
    }

    _rerenderInputs() {
        const last = this._lastResult;
        if (last)
            this._renderInputs(last.rows, last.rowsErr, last.sys);
    }

    _renderInputs(groups, rowsErr, sys) {
        if (this._destroyed)
            return;
        this._inputsSection.removeAll();
        if (this._settings.get_boolean('hide-inputs'))
            return;

        const add = (text, url = null) => {
            const item = new PopupMenu.PopupMenuItem(text, {reactive: !!url});
            if (url)
                item.connect('activate', () => Gio.AppInfo.launch_default_for_uri(url, null));
            this._inputsSection.addMenuItem(item);
        };
        const heading = text => {
            const item = new PopupMenu.PopupMenuItem(text, {reactive: false});
            item.label.style = 'font-weight: bold;';
            this._inputsSection.addMenuItem(item);
        };

        if (rowsErr) {
            add(`Flake inputs: ${rowsErr.message}`);
            return;
        }
        if (groups === null) {
            add('Flake inputs: set your flake folder in Settings');
            return;
        }

        const onlyOutdated = this._settings.get_boolean('only-outdated');
        const order = this._settings.get_string('input-order');

        // Work out what each flake would show before drawing anything, so a
        // flake with nothing to report can be left out entirely.
        const sections = groups.map(g => {
            if (g.error)
                return {group: g, lines: null, failed: 0, note: g.error};

            const tracked = (g.rows ?? []).filter(r => r.status !== 'ignored' && !r.pinned);
            const failed = tracked.filter(r => r.status === 'error').length;
            if (!g.rows?.length)
                return {group: g, lines: [], failed: 0, note: 'none found in flake.lock'};
            if (!tracked.length)
                return {group: g, lines: [], failed: 0, note: 'all inputs are ignored or pinned'};

            const shown = onlyOutdated ? tracked.filter(r => r.status === 'behind') : tracked;
            return {group: g, lines: orderInputs(shown, order), failed, note: null};
        });

        const worthShowing = s =>
            s.note !== null || s.lines.length > 0 || (onlyOutdated ? s.failed > 0 : true);

        const visible = sections.filter(worthShowing);
        if (!visible.length)
            return;

        const multiple = groups.length > 1;
        for (const section of visible) {
            const {group: g, lines, failed, note} = section;
            heading(multiple ? `Flake inputs — ${g.label}` : 'Flake inputs');

            if (note !== null) {
                add(note);
                continue;
            }
            if (onlyOutdated && lines.length === 0)
                add('No inputs behind');

            for (const r of lines) {
                const tag = r.isSystem ? '  [system]' : '';
                switch (r.status) {
                case 'current':
                    add(`✓ ${r.name}${tag}  (upstream last changed ${r.age})${r.stale ? '  · cached' : ''}`);
                    break;
                case 'behind':
                    add(`⬆ ${r.name}${tag}  behind ${r.detail} — locked ${r.age}${r.url ? ' (open diff)' : ''}${r.stale ? '  · cached' : ''}`, r.url);
                    break;
                case 'error':
                    add(`? ${r.name}${tag}  ${r.detail}`);
                    break;
                default:
                    add(`· ${r.name}${tag}  unchecked (${r.detail})`);
                }
            }

            // Don't let "only outdated" silently swallow failed checks.
            if (onlyOutdated && failed)
                add(`? ${failed} input${failed === 1 ? '' : 's'} could not be checked`);
        }

        // If nothing in any lock matches the running system, the lock has
        // probably moved on without a rebuild. Identify by revision, since the
        // input that builds the system may have any name.
        const allRows = groups.flatMap(g => g.rows ?? []);
        const systemRevs = [sys?.localHash, sys?.pendingHash].filter(Boolean);
        if (sys && allRows.length && !allRows.some(r => systemRevs.includes(r.rev))) {
            add(`⚠ No input matches the running system (${sys.localHash.slice(0, 7)}) — lock updated without a rebuild?`);
        }
    }

    _applyFooterVisibility() {
        this._checked.visible = this._settings.get_boolean('show-last-checked');
    }

    _applyVersionVisibility() {
        if (this._versionItem)
            this._versionItem.visible = this._settings.get_boolean('show-version');
    }

    _applyStyle() {
        let color = null;
        if (this._overall === 'outdated')
            color = this._settings.get_string('color-system');
        else if (this._overall === 'inputs')
            color = this._settings.get_string('color-inputs');
        else if (this._overall === 'reboot')
            color = this._settings.get_string('color-reboot');

        const name = this._overall === 'inputs' ? 'outdated' : this._overall;
        if (this._icons[name])
            this._icon.gicon = this._iconFor(name, color);
    }

    /**
     * The icons are drawn with strokes, and GNOME's symbolic recolouring only
     * replaces fills, so a CSS `color:` never reached them. Instead, write the
     * colour into a copy of the SVG and load that. Copies are named without
     * "-symbolic" so the shell renders them exactly as written.
     */
    _iconFor(name, color) {
        if (!color || !SAFE_COLOR.test(color.trim()))
            return this._icons[name];

        const tag = color.trim().toLowerCase().replace(/[^0-9a-z]/g, '');
        const path = GLib.build_filenamev([GLib.get_user_cache_dir(),
            'nixos-update-checker', 'icons', `${name}-${tag}.svg`]);

        if (!this._tinted.has(path)) {
            try {
                if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
                    const [, bytes] = GLib.file_get_contents(
                        `${this._ext.path}/icons/${name}-symbolic.svg`);
                    const svg = new TextDecoder().decode(bytes)
                        .replaceAll('#bebebe', color.trim());
                    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
                    GLib.file_set_contents(path, new TextEncoder().encode(svg));
                }
                this._tinted.set(path, Gio.FileIcon.new(Gio.File.new_for_path(path)));
            } catch (e) {
                console.warn(`nixos-update-checker: could not colour icon: ${e}`);
                return this._icons[name];
            }
        }
        return this._tinted.get(path);
    }

    _applyVisibility() {
        this.visible = !(this._settings.get_boolean('hide-when-current') && this._overall === 'current');
    }

    destroy() {
        this._destroyed = true;
        if (this._genDebounceId)
            GLib.source_remove(this._genDebounceId);
        this._genMonitors?.forEach(m => m.cancel());
        this._genMonitors = null;
        if (this._timerId)
            GLib.source_remove(this._timerId);
        if (this._startupId)
            GLib.source_remove(this._startupId);
        if (this._debounceId)
            GLib.source_remove(this._debounceId);
        if (this._netDebounceId)
            GLib.source_remove(this._netDebounceId);
        if (this._netId)
            this._netMonitor.disconnect(this._netId);
        this._settingsIds?.forEach(id => this._settings.disconnect(id));
        this._session?.abort();
        this._session = null;
        super.destroy();
    }
});

export default class NixosUpdateChecker extends Extension {
    enable() {
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
