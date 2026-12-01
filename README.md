# NixOS Update Checker

A GNOME Shell extension that shows, from the top panel, whether your NixOS
system is behind its channel, whether the inputs in your `flake.lock` have
moved on upstream, and whether you need to reboot.

It only reads: it never runs `nix`, never changes your configuration and never
touches your `flake.lock`.

## Features

- **System update check.** Compares `nixos-version --hash` with the latest
  revision of your channel on channels.nixos.org. When you're behind, it shows
  how long ago the newer revision was published.
- **Automatic channel detection.** Works out whether you're on stable or
  unstable. You can override it in Settings for channels such as
  `nixos-unstable-small`.
- **New release notice.** On a stable channel, tells you once a newer NixOS
  release is out, and whether yours still gets updates. It goes by the final
  release tags in nixpkgs, so a release still in beta doesn't count.
- **Flake input check** (optional). Compares each top-level input in up to two
  `flake.lock` files with its upstream branch using `git ls-remote`, which
  works for any git host and uses no API quota. Without `git`, GitHub inputs
  are checked through the GitHub API instead. Inputs that are behind link to
  the diff on GitHub or GitLab.
- **Reboot warning.** Shown when the kernel, initrd or kernel modules have
  changed since boot, or when a generation built from a newer nixpkgs revision
  is waiting to boot, for example after `nixos-rebuild boot`.
- **Colour-coded panel icon.** ✓ up to date, red ⬆ system behind, amber ⬆
  only flake inputs behind, purple ⏻ reboot needed, ? check failed. The
  colours are configurable, and the icon can hide while everything is up to
  date.
- **Notifications.** Sent when the system or an input falls behind, once per
  change rather than at every check. They stay in the notification list until
  you dismiss them. Optional quiet hours hold them until the first check after
  the window ends.
- **Automatic checks.** Ten seconds after login, every 120 minutes by default,
  when the network comes back or you wake from suspend, and a few seconds after
  a `nixos-rebuild switch` or `boot`. "Check now" in the menu runs one any time.
- **Remembers the last result**, so the menu is useful straight away at login
  and still shows the last known state when a check fails.
- **Flexible input list.** Ignore inputs, set their order, show only those that
  are behind, or hide the list. In the order, `system` stands for whichever
  input built your system and `*` for every input you haven't listed.

## Requirements

- NixOS
- GNOME Shell 50 or 51
- `git`, for checking flake inputs (optional; GitHub inputs work without it)

## Install

From the release zip:

```sh
mkdir -p ~/.local/share/gnome-shell/extensions
unzip nixos-update-checker@adam-tj.github.com.zip \
  -d ~/.local/share/gnome-shell/extensions/nixos-update-checker@adam-tj.github.com
```

Or from a clone of this repository:

```sh
nix-shell -p glib --run 'make install'
```

Or, on NixOS, with your system flake. Add the extension as an input:

```nix
nixos-update-checker = {
  url = "github:adam-tj/nixos-update-checker/latest";
  inputs.nixpkgs.follows = "nixpkgs";
};
```

`latest` always points at the newest release, and `nix flake update
nixos-update-checker` moves you to it. To stay on one version, use its tag
instead, such as `github:adam-tj/nixos-update-checker/v0.2.0`. Set
`follows` to the nixpkgs input your system is built from.

Then add the package in a NixOS module that has your flake's `inputs`
(passed in through `specialArgs`, for example), and rebuild:

```nix
environment.systemPackages = [
  inputs.nixos-update-checker.packages.${pkgs.stdenv.hostPlatform.system}.default
];
```

Then log out and back in, since on Wayland the shell can't be reloaded
without ending the session, and enable it:

```sh
gnome-extensions enable nixos-update-checker@adam-tj.github.com
```

## Built with AI

This project is developed with the help of AI. Anthropic's Claude, used
through Claude Code, helps write, review and debug the code and documentation.

## Licence

Copyright © 2026 Adam Tjörnhammar ([@adam-tj](https://github.com/adam-tj))

Released under the GNU General Public License, version 2 or later
(`GPL-2.0-or-later`). The full text is in [LICENSE.md](LICENSE.md).
