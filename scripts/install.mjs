#!/usr/bin/env node
/**
 * Cross-platform build, package, and one-click VS Code installer.
 * Supports macOS, Windows native (PowerShell/CMD), WSL (dual WSL + Windows hosts),
 * and Linux. Installs only into Visual Studio Code.
 *
 * Usage:
 *   npm run deploy            # install deps if needed, compile, package, install to VS Code
 *   node scripts/install.mjs --package   # compile and package VSIX only
 */

import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const VSIX = path.join(ROOT, 'music-player.vsix');
const PACKAGE_ONLY = process.argv.includes('--package');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_WSL = process.platform === 'linux' && os.release().toLowerCase().includes('microsoft');

function step(label) {
	console.log(`\n== ${label}`);
}

function runOrDie(cmd, args, opts = {}) {
	const res = spawnSync(cmd, args, {
		cwd: ROOT,
		stdio: 'inherit',
		shell: IS_WIN && /\.(cmd|bat)$/i.test(cmd),
		...opts,
	});
	if (res.error) {
		throw res.error;
	}
	if (res.status !== 0) {
		process.exit(res.status ?? 1);
	}
}

function npmBin() {
	return IS_WIN ? 'npm.cmd' : 'npm';
}

function localBin(name) {
	return path.join(ROOT, 'node_modules', '.bin', IS_WIN ? `${name}.cmd` : name);
}

function whichBinary(name) {
	const finder = IS_WIN ? 'where' : 'which';
	const res = spawnSync(finder, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
	if (res.status !== 0 || !res.stdout) {
		return undefined;
	}
	const first = res.stdout
		.split(/\r?\n/)
		.map((s) => s.trim())
		.find(Boolean);
	return first || undefined;
}

function formatBytes(bytes) {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function uniqueExistingFiles(candidates) {
	const out = [];
	const seen = new Set();
	for (const p of candidates) {
		if (!p || !fs.existsSync(p)) {
			continue;
		}
		let key = p;
		try {
			key = fs.realpathSync(p);
		} catch {
			// keep original path
		}
		if (!seen.has(key)) {
			seen.add(key);
			out.push(p);
		}
	}
	return out;
}

function installVsixWithCli(cliPath, label) {
	console.log(`installing via ${label}: ${cliPath}`);
	const res = spawnSync(cliPath, ['--install-extension', VSIX, '--force'], {
		cwd: ROOT,
		encoding: 'utf8',
		shell: IS_WIN && /\.(cmd|bat)$/i.test(cliPath),
	});
	const output = `${res.stdout || ''}${res.stderr || ''}`;
	for (const line of output.split(/\r?\n/)) {
		if (!line.trim()) {
			continue;
		}
		if (line.includes('DeprecationWarning') || line.includes('trace-deprecation')) {
			continue;
		}
		console.log(line);
	}
	if (res.error) {
		console.error(`failed (${label}): ${res.error.message}`);
		return false;
	}
	return res.status === 0;
}

function findMacVsCodeClis() {
	const home = os.homedir();
	const candidates = [
		whichBinary('code'),
		'/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
		path.join(home, 'Applications', 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code'),
		'/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code',
		path.join(home, 'Applications', 'Visual Studio Code - Insiders.app', 'Contents', 'Resources', 'app', 'bin', 'code'),
	];
	return uniqueExistingFiles(candidates);
}

function findWindowsVsCodeClis() {
	const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
	const candidates = [
		whichBinary('code.cmd') || whichBinary('code'),
		path.join(local, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
		'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
		'C:\\Program Files (x86)\\Microsoft VS Code\\bin\\code.cmd',
	];
	return uniqueExistingFiles(candidates);
}

function findWslCodeServer() {
	const direct = whichBinary('code');
	if (direct) {
		return direct;
	}
	const home = os.homedir();
	const patterns = [
		path.join(home, '.vscode-server', 'bin'),
		path.join(home, '.vscode-server', 'cli', 'servers'),
	];
	const hits = [];
	for (const base of patterns) {
		if (!fs.existsSync(base)) {
			continue;
		}
		for (const entry of fs.readdirSync(base)) {
			const c1 = path.join(base, entry, 'bin', 'code-server');
			const c2 = path.join(base, entry, 'server', 'bin', 'code-server');
			for (const c of [c1, c2]) {
				if (fs.existsSync(c)) {
					hits.push({ path: c, mtime: fs.statSync(c).mtimeMs });
				}
			}
		}
	}
	hits.sort((a, b) => b.mtime - a.mtime);
	return hits[0]?.path;
}

function installWslWindowsHost() {
	const psBin =
		whichBinary('powershell.exe') ||
		(fs.existsSync('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')
			? '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
			: undefined);
	if (!psBin || !whichBinary('wslpath')) {
		console.log('skipped: Windows PowerShell / wslpath not reachable');
		return { installed: 0, failed: 0 };
	}
	const winUser = execFileSync(psBin, ['-NoProfile', '-NonInteractive', '-Command', '$env:USERNAME'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore'],
	}).trim();
	const winCodeWsl = `/mnt/c/Users/${winUser}/AppData/Local/Programs/Microsoft VS Code/bin/code.cmd`;
	if (!fs.existsSync(winCodeWsl)) {
		console.log(`skipped: ${winCodeWsl} not found`);
		return { installed: 0, failed: 0 };
	}
	// Stage a local copy in Windows Temp to avoid ERR_UNC_HOST_NOT_ALLOWED over \\wsl.localhost.
	const winTmpWsl = `/mnt/c/Users/${winUser}/AppData/Local/Temp/music-player.vsix`;
	fs.copyFileSync(VSIX, winTmpWsl);
	try {
		const winCodeNative = execFileSync('wslpath', ['-w', winCodeWsl], { encoding: 'utf8' }).trim();
		const winVsixNative = execFileSync('wslpath', ['-w', winTmpWsl], { encoding: 'utf8' }).trim();
		const res = spawnSync(
			psBin,
			[
				'-NoProfile',
				'-NonInteractive',
				'-Command',
				`Set-Location $env:USERPROFILE; & '${winCodeNative}' --install-extension '${winVsixNative}' --force`,
			],
			{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
		);
		for (const line of `${res.stdout || ''}${res.stderr || ''}`.split(/\r?\n/)) {
			if (!line.trim() || line.includes('DeprecationWarning') || line.includes('trace-deprecation')) {
				continue;
			}
			console.log(line);
		}
		return res.status === 0 ? { installed: 1, failed: 0 } : { installed: 0, failed: 1 };
	} finally {
		fs.rmSync(winTmpWsl, { force: true });
	}
}

function reportRuntimeBackends() {
	step('environment check');
	if (IS_MAC) {
		const hasMusicApp =
			fs.existsSync('/System/Applications/Music.app') || fs.existsSync('/Applications/Music.app');
		console.log(
			`  ${hasMusicApp ? '[OK]' : '[--]'} macos-app (default on macOS): ${hasMusicApp ? 'Music.app detected' : 'Music.app not found'}`,
		);
		const homeApps = path.join(os.homedir(), 'Applications');
		const browsers = [
			['Google Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
			['Google Chrome', path.join(homeApps, 'Google Chrome.app/Contents/MacOS/Google Chrome')],
			['Microsoft Edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
			['Brave Browser', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
		].filter(([, p]) => fs.existsSync(p));
		const names = [...new Set(browsers.map(([n]) => n))];
		console.log(
			`  ${names.length ? '[OK]' : '[--]'} browser (CDP): ${names.length ? names.join(', ') : 'no Chrome/Edge/Brave found'}`,
		);
	} else if (IS_WIN) {
		const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
		const browsers = [
			['Microsoft Edge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
			['Microsoft Edge', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
			['Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
			['Google Chrome', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
			['Google Chrome', path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')],
			['Brave Browser', 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'],
		].filter(([, p]) => fs.existsSync(p));
		const names = [...new Set(browsers.map(([n]) => n))];
		console.log(
			`  ${names.length ? '[OK]' : '[--]'} browser (CDP): ${names.length ? names.join(', ') : 'no Edge/Chrome/Brave found'}`,
		);
	} else if (IS_WSL) {
		console.log('  [OK] WSL mode: uses Windows Edge via bridge/cdp-bridge.ps1');
	}
}

function main() {
	const envLabel = IS_MAC ? 'macOS' : IS_WIN ? 'Windows' : IS_WSL ? 'WSL' : process.platform;
	console.log(`Music Player installer (${envLabel}, Node ${process.version})`);

	const tscBin = localBin('tsc');
	const vsceBin = localBin('vsce');
	if (!fs.existsSync(tscBin) || !fs.existsSync(vsceBin)) {
		step('install dependencies');
		runOrDie(npmBin(), ['install']);
	}

	step('clean');
	fs.rmSync(path.join(ROOT, 'out'), { recursive: true, force: true });

	step('compile');
	runOrDie(npmBin(), ['run', 'compile']);

	if (IS_MAC && whichBinary('swiftc')) {
		const swiftSrc = path.join(ROOT, 'bridge', 'macos-music-helper.swift');
		const swiftOutDir = path.join(ROOT, 'bridge', 'bin');
		const swiftOut = path.join(swiftOutDir, 'macos-music-helper');
		const needsBuild =
			fs.existsSync(swiftSrc) &&
			(!fs.existsSync(swiftOut) || fs.statSync(swiftSrc).mtimeMs > fs.statSync(swiftOut).mtimeMs);
		if (needsBuild) {
			step('compile native macOS helper (Swift)');
			fs.mkdirSync(swiftOutDir, { recursive: true });
			runOrDie('swiftc', [
				'-O',
				swiftSrc,
				'-o',
				swiftOut,
				'-framework',
				'Foundation',
				'-framework',
				'CoreAudio',
				'-lsqlite3',
			]);
			console.log(`built ${path.relative(ROOT, swiftOut)} (${formatBytes(fs.statSync(swiftOut).size)})`);
		}
	}

	step('package');
	runOrDie(localBin('vsce'), ['package', '--out', VSIX, '--allow-missing-repository'], {
		stdio: ['ignore', 'ignore', 'inherit'],
	});
	const stat = fs.statSync(VSIX);
	console.log(`built ${path.basename(VSIX)} (${formatBytes(stat.size)})`);

	if (PACKAGE_ONLY) {
		reportRuntimeBackends();
		return;
	}

	let installed = 0;
	let failed = 0;

	if (IS_MAC) {
		step('install: VS Code (macOS)');
		const clis = findMacVsCodeClis();
		if (!clis.length) {
			console.error(
				'VS Code CLI not found. Install Visual Studio Code in /Applications or add `code` to PATH.',
			);
			failed += 1;
		} else {
			for (const cli of clis) {
				if (installVsixWithCli(cli, 'VS Code')) {
					installed += 1;
				} else {
					failed += 1;
				}
			}
		}
	} else if (IS_WIN) {
		step('install: VS Code (Windows)');
		const clis = findWindowsVsCodeClis();
		if (!clis.length) {
			console.error('VS Code CLI (`code.cmd`) not found. Install Visual Studio Code or add it to PATH.');
			failed += 1;
		} else {
			for (const cli of clis) {
				if (installVsixWithCli(cli, 'VS Code')) {
					installed += 1;
				} else {
					failed += 1;
				}
			}
		}
	} else if (IS_WSL) {
		step('install: VS Code (WSL)');
		const wslCli = findWslCodeServer();
		if (wslCli) {
			if (installVsixWithCli(wslCli, 'WSL')) {
				installed += 1;
			} else {
				failed += 1;
			}
		} else {
			console.log('skipped: no `code` or `code-server` found in WSL');
		}
		step('install: VS Code (Windows host)');
		const winRes = installWslWindowsHost();
		installed += winRes.installed;
		failed += winRes.failed;
	} else {
		step('install: VS Code (Linux)');
		const cli = whichBinary('code');
		if (!cli) {
			console.error('`code` CLI not found in PATH.');
			failed += 1;
		} else if (installVsixWithCli(cli, 'VS Code')) {
			installed += 1;
		} else {
			failed += 1;
		}
	}

	reportRuntimeBackends();

	step('done');
	console.log(`installed on ${installed} VS Code host(s), ${failed} failure(s)`);
	console.log('run "Developer: Reload Window" in VS Code to activate the new build');
	if (failed > 0 || installed === 0) {
		process.exit(1);
	}
}

main();
