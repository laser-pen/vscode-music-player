'use strict';

/**
 * Detached cross-platform grace watchdog for the headless browser engine.
 * Spawned with `ELECTRON_RUN_AS_NODE=1` using VS Code's own Electron binary so
 * it works identically on macOS and Windows with zero PowerShell or PATH Node
 * dependencies.
 *
 * Args: <profileDir> <port> <graceSeconds>
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

const profileDir = process.argv[2];
const port = Number(process.argv[3] || 9223);
const graceSeconds = Math.max(0, Number(process.argv[4] || 0));

if (!profileDir || !Number.isFinite(port) || port <= 0) {
	process.exit(0);
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function hasAliveClient() {
	const dir = path.join(profileDir, '.clients');
	try {
		if (!fs.existsSync(dir)) {
			return false;
		}
		for (const name of fs.readdirSync(dir)) {
			const pid = Number(name);
			if (!Number.isInteger(pid) || pid <= 0) {
				continue;
			}
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				// stale pid
			}
		}
	} catch {
		// ignore
	}
	return false;
}

function fetchJson(urlStr, timeoutMs = 2000) {
	return new Promise((resolve, reject) => {
		const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
			let body = '';
			res.on('data', (chunk) => (body += chunk));
			res.on('end', () => {
				try {
					resolve(JSON.parse(body));
				} catch (err) {
					reject(err);
				}
			});
		});
		req.on('timeout', () => {
			req.destroy();
			reject(new Error('timeout'));
		});
		req.on('error', reject);
	});
}

function sendBrowserClose(wsUrl) {
	return new Promise((resolve) => {
		try {
			const url = new URL(wsUrl);
			const host = url.hostname || '127.0.0.1';
			const wsPort = Number(url.port) || port;
			const reqPath = `${url.pathname || '/'}${url.search || ''}`;
			const key = crypto.randomBytes(16).toString('base64');
			const socket = net.createConnection({ host, port: wsPort });
			const timer = setTimeout(() => {
				try {
					socket.destroy();
				} catch {}
				resolve();
			}, 4000);

			let upgraded = false;
			socket.on('connect', () => {
				socket.write(
					[
						`GET ${reqPath} HTTP/1.1`,
						`Host: ${host}:${wsPort}`,
						'Upgrade: websocket',
						'Connection: Upgrade',
						`Sec-WebSocket-Key: ${key}`,
						'Sec-WebSocket-Version: 13',
						'',
						'',
					].join('\r\n'),
				);
			});

			socket.on('data', (chunk) => {
				if (upgraded) {
					return;
				}
				if (chunk.toString('utf8').includes('\r\n\r\n')) {
					upgraded = true;
					const payload = Buffer.from('{"id":1,"method":"Browser.close"}', 'utf8');
					const mask = crypto.randomBytes(4);
					const frame = Buffer.allocUnsafe(2 + 4 + payload.length);
					frame[0] = 0x81;
					frame[1] = 0x80 | payload.length;
					mask.copy(frame, 2);
					for (let i = 0; i < payload.length; i++) {
						frame[6 + i] = payload[i] ^ mask[i & 3];
					}
					socket.write(frame);
					setTimeout(() => {
						clearTimeout(timer);
						try {
							socket.destroy();
						} catch {}
						resolve();
					}, 300);
				}
			});

			socket.on('error', () => {
				clearTimeout(timer);
				resolve();
			});
		} catch {
			resolve();
		}
	});
}

(async () => {
	const deadline = Date.now() + graceSeconds * 1000;
	while (Date.now() < deadline) {
		await sleep(Math.min(4000, Math.max(250, deadline - Date.now())));
		if (hasAliveClient()) {
			process.exit(0);
		}
	}
	if (hasAliveClient()) {
		process.exit(0);
	}
	try {
		const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 2000);
		if (ver && ver.webSocketDebuggerUrl) {
			await sendBrowserClose(ver.webSocketDebuggerUrl);
		}
	} catch {
		// already closed
	}
	process.exit(0);
})();
