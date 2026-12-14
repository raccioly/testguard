#!/usr/bin/env python3
"""
TestGuard CLI — Python wrapper.

Runs the Node.js TestGuard CLI so Python-centric teams can `pip install
testguard-cli` and use `testguard` without touching npm directly.
Node.js 20+ is required.

Resolution order:
  1. A locally installed `node_modules/testguard-cli/cli/testguard.mjs`,
     searched upward from the current directory — so a project that pins the
     package runs the PINNED version, offline and reproducibly.
  2. `npx -y testguard-cli@<version>`, where <version> is this wheel's own
     version (read from the installed package metadata). The PyPI and npm
     packages are released together at the same version, so pip pins the CLI
     the same way the GitHub Action and the GitLab template do. It never asks
     npx for `latest`: that would run whatever npm published last, not the
     release that was installed.

Usage:
    pip install testguard-cli
    testguard claims
    testguard probe
"""

import os
import shutil
import subprocess
import sys

NODE_FLOOR = 20
PACKAGE = "testguard-cli"


def find_node():
    """Find a usable Node.js binary (>= NODE_FLOOR)."""
    for cmd in ("node", "node22", "node20"):
        path = shutil.which(cmd)
        if not path:
            continue
        try:
            version = subprocess.check_output(
                [path, "--version"], text=True, stderr=subprocess.DEVNULL
            ).strip()
            if int(version.lstrip("v").split(".")[0]) >= NODE_FLOOR:
                return path
        except (subprocess.CalledProcessError, ValueError):
            continue
    return None


def find_local_cli():
    """Resolve a locally installed CLI entry inside cwd or its git repo root."""
    cwd = os.getcwd()
    candidates = [cwd]
    try:
        root = subprocess.check_output(
            ["git", "rev-parse", "--show-toplevel"],
            cwd=cwd,
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=2,
        ).strip()
        if root and os.path.abspath(root) != os.path.abspath(cwd):
            candidates.append(root)
    except (OSError, subprocess.SubprocessError):
        pass
    for directory in candidates:
        entry = os.path.join(directory, "node_modules", "testguard-cli", "cli", "testguard.mjs")
        if os.path.isfile(entry):
            return entry
    return None


def pinned_package():
    """`testguard-cli@<this wheel's version>`, or None when the metadata is unavailable."""
    try:
        from importlib.metadata import PackageNotFoundError, version
    except ImportError:  # Python < 3.8, below requires-python
        return None
    try:
        return f"{PACKAGE}@{version(PACKAGE)}"
    except PackageNotFoundError:
        return None


def main():
    """Entry point for the `testguard` command."""
    args = sys.argv[1:]
    node = find_node()
    if not node:
        print(
            f"Error: Node.js {NODE_FLOOR}+ is required but not found.\n"
            "Install from https://nodejs.org/ or via nvm: nvm install 22",
            file=sys.stderr,
        )
        sys.exit(2)

    local_cli = find_local_cli()
    npx = shutil.which("npx")
    if local_cli:
        cmd = [node, local_cli] + args
    elif npx:
        package = pinned_package()
        if not package:
            print(
                f"Error: cannot determine the installed {PACKAGE} version, so there is no "
                "release to pin npx to.\n"
                f"Install the wrapper with `pip install {PACKAGE}`, or run "
                f"`npx -y {PACKAGE}@<version>` directly.",
                file=sys.stderr,
            )
            sys.exit(2)
        cmd = [npx, "-y", package] + args
    else:
        print("Error: npx not found. Install Node.js 20+, which includes npm/npx.", file=sys.stderr)
        sys.exit(2)

    try:
        sys.exit(subprocess.run(cmd, check=False).returncode)
    except FileNotFoundError:
        print(f"Error: could not execute: {' '.join(cmd)}", file=sys.stderr)
        sys.exit(2)
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    main()
