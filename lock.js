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

// Pure helpers with no GNOME imports, shared by extension.js and prefs.js.

/**
 * Read the top-level inputs of a flake.lock.
 * Inputs that are just "follows" aliases (arrays) are skipped.
 */
export function parseLock(text) {
    const lock = JSON.parse(text);
    const root = lock.nodes?.[lock.root];
    const out = [];
    for (const [name, target] of Object.entries(root?.inputs ?? {})) {
        if (typeof target !== 'string')
            continue;
        const node = lock.nodes?.[target];
        if (!node?.locked)
            continue;
        const l = node.locked;
        const o = node.original ?? {};
        out.push({
            name,
            type: l.type,
            owner: l.owner ?? null,
            repo: l.repo ?? null,
            host: l.host ?? null,
            url: l.url ?? null,
            rev: l.rev ?? null,
            lastModified: l.lastModified ?? null,
            ref: o.ref ?? l.ref ?? null,
            pinned: !!o.rev,
        });
    }
    return out;
}

/** The git URL to ask for the branch head, or null if we can't work one out. */
export function gitUrlFor(input) {
    switch (input.type) {
    case 'github':
        return input.owner && input.repo
            ? `https://${input.host ?? 'github.com'}/${input.owner}/${input.repo}.git` : null;
    case 'gitlab':
        return input.owner && input.repo
            ? `https://${input.host ?? 'gitlab.com'}/${input.owner}/${input.repo}.git` : null;
    case 'sourcehut':
        return input.owner && input.repo
            ? `https://${input.host ?? 'git.sr.ht'}/${input.owner}/${input.repo}` : null;
    case 'git':
        // nix writes these as git+https://… or a plain URL
        return input.url ? input.url.replace(/^git\+/, '') : null;
    default:
        return null;
    }
}

/** Can we compare this input at all? Returns null if yes, else the reason. */
export function uncheckableReason(input) {
    if (input.pinned)
        return 'pinned to a revision';
    if (!input.rev)
        return 'no revision in lock';
    if (!gitUrlFor(input))
        return `not a git input (${input.type ?? 'unknown'})`;
    return null;
}

/** Web link showing what changed, where the host supports one. */
export function compareUrl(input, latest) {
    if (input.type === 'github')
        return `https://${input.host ?? 'github.com'}/${input.owner}/${input.repo}/compare/${input.rev}...${latest}`;
    if (input.type === 'gitlab')
        return `https://${input.host ?? 'gitlab.com'}/${input.owner}/${input.repo}/-/compare/${input.rev}...${latest}`;
    return null;
}

/**
 * Pick the right sha out of `git ls-remote` output.
 * Lines look like: "<sha>\trefs/heads/main"
 */
export function pickRef(output, ref) {
    const lines = (output ?? '').trim().split('\n').filter(Boolean)
        .map(l => l.split(/\s+/));
    if (!lines.length)
        return null;
    const find = name => lines.find(([, n]) => n === name);
    if (!ref)
        return (find('HEAD') ?? lines[0])[0];
    // Prefer a branch, then an annotated tag's target, then a plain tag.
    const hit = find(`refs/heads/${ref}`) ?? find(`refs/tags/${ref}^{}`) ??
        find(`refs/tags/${ref}`) ?? lines[0];
    return hit[0];
}

/** Turn git's stderr into something that fits in a menu row. */
export function gitErrorMessage(stderr, exitCode) {
    const text = (stderr ?? '').trim();
    if (exitCode === 2 || /unable to find remote (?:helper|ref)/i.test(text))
        return 'branch not found';
    // GitHub prompts for credentials for private *and* non-existent repos,
    // so these cannot be told apart from the client side.
    if (/could not read Username|Authentication failed|terminal prompts disabled|Permission denied/i.test(text))
        return 'private or missing repo';
    if (/not found|does not exist|HTTP 404/i.test(text))
        return 'repo not found';
    if (/Could not resolve host|unable to access|Connection (?:timed out|refused)|network/i.test(text))
        return 'network error';
    const first = text.split('\n').find(l => l.trim()) ?? 'git ls-remote failed';
    return first.length > 60 ? `${first.slice(0, 57)}…` : first;
}

export function ageDays(lastModified, nowSeconds) {
    if (!lastModified)
        return null;
    return Math.max(0, Math.floor((nowSeconds - lastModified) / 86400));
}

export function formatAgo(days) {
    if (days === null)
        return 'unknown age';
    return days === 0 ? 'today' : `${days}d ago`;
}

/**
 * Order rows by a user-written list of input names.
 *
 * - "system" matches whichever input built the running system, whatever it is
 *   actually called, so the default works on any configuration.
 * - "*" marks where unlisted inputs go; without it they go last.
 * - Matching ignores case and surrounding space; repeats keep the first.
 * - Anything unlisted is sorted alphabetically among its peers.
 */
export function orderInputs(rows, orderString) {
    const seq = [];
    for (const token of splitList(orderString)) {
        const t = token.toLowerCase();
        if (!seq.includes(t))
            seq.push(t);
    }

    const starAt = seq.indexOf('*');
    const unlistedRank = starAt >= 0 ? starAt + 0.5 : seq.length;

    const rankOf = row => {
        const name = row.name.toLowerCase();
        const i = seq.findIndex(t =>
            t === name || (t === 'system' && row.isSystem));
        return i >= 0 ? i : unlistedRank;
    };

    return [...rows].sort((a, b) => {
        const d = rankOf(a) - rankOf(b);
        return d !== 0 ? d : a.name.localeCompare(b.name);
    });
}

/** Names in the order list that match no input (typo detection for prefs). */
export function unknownOrderNames(orderString, rows) {
    const known = new Set(rows.map(r => r.name.toLowerCase()));
    return splitList(orderString).filter(token => {
        const t = token.toLowerCase();
        return t !== 'system' && t !== '*' && !known.has(t);
    });
}

/** "22:00" -> 1320 minutes past midnight. Returns null if unparseable. */
export function parseClock(str) {
    const m = (str ?? '').trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
    if (!m)
        return null;
    const h = +m[1];
    const min = m[2] ? +m[2] : 0;
    if (h > 23 || min > 59)
        return null;
    return h * 60 + min;
}

export function formatClock(minutes) {
    const h = Math.floor(minutes / 60), m = minutes % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Is `nowMinutes` inside the window? Handles windows that wrap midnight. */
export function withinWindow(nowMinutes, from, to) {
    if (from === to)
        return false;
    return from < to
        ? nowMinutes >= from && nowMinutes < to
        : nowMinutes >= from || nowMinutes < to;
}

/**
 * The stable release a channel follows, or null for anything else.
 * "nixos-26.05" and "nixos-26.05-small" -> "26.05"; "nixos-unstable" -> null.
 */
export function stableRelease(channel) {
    const m = (channel ?? '').match(/^nixos-(\d{2}\.\d{2})(?:-small)?$/);
    return m ? m[1] : null;
}

/** Order two "YY.MM" releases: negative, zero or positive, like a sort. */
export function compareReleases(a, b) {
    const [ay, am] = a.split('.').map(Number);
    const [by, bm] = b.split('.').map(Number);
    return ay - by || am - bm;
}

/**
 * The final releases among tag names such as "refs/tags/26.05", oldest
 * first and without repeats. Betas and pre-releases ("26.11-beta",
 * "26.11-pre") and peeled tags ("26.05^{}") are left out.
 *
 * Releases are looked up rather than calculated, so this keeps working if
 * NixOS changes its release months, as it did in 2021 (.03/.09 to .05/.11).
 */
export function finalReleases(tagNames) {
    const found = new Set();
    for (const name of tagNames) {
        const m = name.match(/^(?:refs\/tags\/)?(\d{2}\.\d{2})$/);
        if (m)
            found.add(m[1]);
    }
    return [...found].sort(compareReleases);
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];

/**
 * Estimated last month of updates for a release, as {year, month, label}.
 * A release gets about seven months: until roughly a month after the next
 * one, six months later. "25.11" -> June 2026. Only an estimate: a late
 * release can stretch it, and the policy could change.
 */
export function supportEnds(release) {
    const [yy, mm] = release.split('.').map(Number);
    const total = (2000 + yy) * 12 + (mm - 1) + 7;
    const year = Math.floor(total / 12), month = total % 12 + 1;
    return {year, month, label: `${MONTHS[month - 1]} ${year}`};
}

/** Whether `now` ({year, month}) is past the month `end` ({year, month}). */
export function monthPassed(end, now) {
    return now.year > end.year || (now.year === end.year && now.month > end.month);
}

export function splitList(str) {
    return (str ?? '').split(',').map(s => s.trim()).filter(Boolean);
}
