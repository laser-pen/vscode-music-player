#!/usr/bin/env bash
# Build the extension and install it into every VS Code host this session can
# reach. Both hosts matter here: the extension host runs on the Windows side
# when the folder is opened normally, and in WSL under Remote-WSL.
#
#   ./scripts/install.sh            compile, package, install to all hosts
#   ./scripts/install.sh --package  compile and package only
#
# A reload of the VS Code window is still required after installing; extension
# code is not hot-swapped.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$PWD"
VSIX="$ROOT/music-player.vsix"
PACKAGE_ONLY=0
[ "${1:-}" = "--package" ] && PACKAGE_ONLY=1

step() { printf '\n== %s\n' "$1"; }

step 'clean'
rm -rf out

step 'compile'
npm run compile

step 'package'
node_modules/.bin/vsce package --out "$VSIX" >/dev/null
printf 'built %s (%s)\n' "$(basename "$VSIX")" "$(du -h "$VSIX" | cut -f1)"

if [ "$PACKAGE_ONLY" = 1 ]; then
	exit 0
fi

installed=0
failed=0

step 'install: WSL'
WSL_CODE=$(command -v code 2>/dev/null || ls -1t "$HOME"/.vscode-server/bin/*/bin/code-server "$HOME"/.vscode-server/cli/servers/*/server/bin/code-server 2>/dev/null | head -n 1 || true)
if [ -n "$WSL_CODE" ]; then
	if "$WSL_CODE" --install-extension "$VSIX" --force; then
		installed=$((installed + 1))
	else
		failed=$((failed + 1))
	fi
else
	printf 'skipped: no `code` or `code-server` found in WSL\n'
fi

step 'install: Windows'
# Only reachable from WSL; `powershell.exe` is the bridge to the Windows CLI.
PS_BIN=$(command -v powershell.exe 2>/dev/null || ([ -x /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe ] && echo /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe) || true)
if [ -n "$PS_BIN" ] && command -v wslpath >/dev/null 2>&1; then
	# cmd.exe refuses UNC working directories, so the user name comes from
	# PowerShell instead of %USERNAME%.
	win_user=$("$PS_BIN" -NoProfile -NonInteractive -Command '$env:USERNAME' < /dev/null 2>/dev/null | tr -d '\r')
	win_code="/mnt/c/Users/$win_user/AppData/Local/Programs/Microsoft VS Code/bin/code.cmd"
	if [ -f "$win_code" ]; then
		# Newer VS Code blocks reading VSIX files directly over \\wsl.localhost UNC
		# paths (ERR_UNC_HOST_NOT_ALLOWED), so stage a local copy in Windows Temp.
		win_tmp_wsl="/mnt/c/Users/$win_user/AppData/Local/Temp/music-player.vsix"
		cp "$VSIX" "$win_tmp_wsl"
		win_code_native=$(wslpath -w "$win_code")
		win_vsix=$(wslpath -w "$win_tmp_wsl")
		# Set-Location keeps cmd.exe from warning about a UNC working directory.
		# The exit code is taken from PowerShell, not from the filter: grepping the
		# output would report a failure whenever it printed only warnings.
		win_log=$(mktemp)
		if "$PS_BIN" -NoProfile -NonInteractive -Command \
			"Set-Location \$env:USERPROFILE; & '$win_code_native' --install-extension '$win_vsix' --force" \
			< /dev/null > "$win_log" 2>&1; then
			installed=$((installed + 1))
		else
			failed=$((failed + 1))
		fi
		rm -f "$win_tmp_wsl"
		# The CLI prints a Node deprecation warning; it is noise, not a result.
		grep -av -e DeprecationWarning -e 'trace-deprecation' "$win_log" || true
		rm -f "$win_log"
	else
		printf 'skipped: %s not found\n' "$win_code"
	fi
else
	printf 'skipped: not running under WSL\n'
fi

step 'done'
printf 'installed on %d host(s), %d failure(s)\n' "$installed" "$failed"
printf 'run "Developer: Reload Window" in VS Code to activate the new build\n'
[ "$failed" -eq 0 ]
