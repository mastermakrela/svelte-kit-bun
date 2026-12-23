import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	build_fixture,
	fixture,
	start_app,
	stop_app,
	free_port,
	type SpawnedServer
} from '../helpers/fixture.js';

/**
 * Runtime environment semantics, end to end. The `envPrefix` half runs against a
 * compiled single-file executable — a misconfigured environment must abort a shipped
 * binary, not just `bun entry.js`. The idle-timeout half uses `compile: false` builds:
 * the behaviour lives in `serve.js`, which is identical in both modes, and the specs
 * there each need several differently configured app starts.
 */

/**
 * GET over a brand-new connection. With an idle timeout configured the server closes
 * pooled keep-alive sockets between tests, and `fetch` would reuse one of those and fail
 * with "other side closed" (or reject for the wrong reason). `agent: false` rules that out.
 */
function fresh_get(
	url: string
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
	return new Promise((resolve, reject) => {
		http
			.get(url, { agent: false }, (res) => {
				let body = '';
				res.setEncoding('utf8');
				res.on('data', (chunk) => (body += chunk));
				res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
				res.on('error', reject);
			})
			.on('error', reject);
	});
}

/** Send a request no HTTP client would produce and return the status line of the response. */
function raw_status_line(url: string, request: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const { hostname, port } = new URL(url);
		const socket = connect(Number(port), hostname, () => socket.write(request));
		socket.once('data', (data) => {
			resolve(data.toString().split('\r\n')[0]);
			socket.destroy();
		});
		socket.on('error', reject);
	});
}

/** Run a built app to completion, returning its exit code and stderr. */
function run_until_exit(
	command: string[],
	env: Record<string, string>,
	timeout_ms = 15_000
): Promise<{ code: number | null; stderr: string }> {
	return new Promise((resolve, reject) => {
		const [bin, ...args] = command;
		const child = spawn(bin, args, {
			env: { ...process.env, ...env },
			stdio: ['ignore', 'pipe', 'pipe']
		});

		let stderr = '';
		child.stderr.on('data', (b) => (stderr += b));
		child.stdout.on('data', () => {});

		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			reject(new Error(`app did not exit within ${timeout_ms}ms; stderr:\n${stderr}`));
		}, timeout_ms);

		child.on('exit', (code) => {
			clearTimeout(timer);
			resolve({ code, stderr });
		});
		child.on('error', reject);
	});
}

describe('envPrefix collision detection (compiled executable)', () => {
	let command: string[] = [];

	beforeAll(async () => {
		command = [join(build_fixture({ out: 'build-env-prefix', env_prefix: 'MY_APP_' }), 'app')];
	}, 240_000);

	test('an unknown prefixed variable aborts startup', async () => {
		const { code, stderr } = await run_until_exit(command, {
			MY_APP_PORT: String(await free_port()),
			MY_APP_BOGUS: '1'
		});

		expect(code).not.toBe(0);
		expect(stderr).toMatch(/You should change envPrefix \(MY_APP_\)/);
		expect(stderr).toContain('MY_APP_BOGUS');
	});

	test('an adapter-node-only prefixed variable aborts startup with an explanation', async () => {
		const { code, stderr } = await run_until_exit(command, {
			MY_APP_PORT: String(await free_port()),
			MY_APP_IDLE_TIMEOUT: '5'
		});

		expect(code).not.toBe(0);
		expect(stderr).toContain('MY_APP_IDLE_TIMEOUT is not supported');
		expect(stderr).toContain('CONNECTION_IDLE_TIMEOUT');
	});

	test.each(['MY_APP_KEEP_ALIVE_TIMEOUT=5', 'MY_APP_LISTEN_FDS=1'])(
		'%s aborts startup',
		async (pair) => {
			const [name, value] = pair.split('=');
			const { code, stderr } = await run_until_exit(command, {
				MY_APP_PORT: String(await free_port()),
				[name]: value
			});

			expect(code).not.toBe(0);
			expect(stderr).toContain(`${name} is not supported`);
		}
	);

	test('unprefixed variables are left alone, and supported prefixed ones work', async () => {
		let server: SpawnedServer | null = null;
		try {
			// IDLE_TIMEOUT etc. without the prefix may belong to something else in the
			// environment — with an envPrefix configured they must be ignored entirely
			const started = await start_app(command, {
				env_prefix: 'MY_APP_',
				env: {
					IDLE_TIMEOUT: '1',
					SOCKET_PATH: '/tmp/nope',
					MY_APP_CONNECTION_IDLE_TIMEOUT: '30'
				},
				label: 'prefixed'
			});
			server = started.server;
			const res = await fetch(`${started.base_url}/about`);
			expect(res.status).toBe(200);
			expect(await res.text()).toContain('About (prerendered)');
		} finally {
			await stop_app(server);
		}
	}, 60_000);
});

describe('idle timeout semantics', () => {
	let entry = '';

	beforeAll(() => {
		entry = join(build_fixture({ out: 'build-env', compile: false }), 'entry.js');
	}, 180_000);

	// the accompanying stderr warning is asserted in tests/serve.spec.ts, where the
	// `warn` callback of `validate_env` can be observed directly
	test('adapter-node-only variables are ignored (not repurposed) without a prefix', async () => {
		let server: SpawnedServer | null = null;
		try {
			const started = await start_app(['bun', entry], {
				env: { IDLE_TIMEOUT: '1' },
				label: 'warn'
			});
			server = started.server;

			// a quiet request outlives IDLE_TIMEOUT=1, i.e. the variable really is ignored
			const res = await fetch(`${started.base_url}/slow?delay=3000`);
			expect(res.status).toBe(200);
		} finally {
			await stop_app(server);
		}
	}, 60_000);

	describe('with the default configuration', () => {
		let server: SpawnedServer | null = null;
		let base_url = '';

		beforeAll(async () => {
			({ base_url, server } = await start_app(['bun', entry], {
				label: 'default-idle'
			}));
		}, 60_000);
		afterAll(() => stop_app(server));

		test('a response that stays quiet for longer than Bun’s 10s default is not cut off', async () => {
			const res = await fetch(`${base_url}/slow?delay=12000`);
			expect(res.status).toBe(200);
			expect(await res.text()).toBe('slept 12000ms');
		}, 40_000);

		test('an SSE stream with quiet gaps completes', async () => {
			const res = await fetch(`${base_url}/stream?gap=1500&ticks=2`);
			expect(res.status).toBe(200);
			expect(await res.text()).toContain('data: tick 1');
		}, 30_000);
	});

	describe('with CONNECTION_IDLE_TIMEOUT=2', () => {
		let server: SpawnedServer | null = null;
		let base_url = '';

		beforeAll(async () => {
			({ base_url, server } = await start_app(['bun', entry], {
				env: { CONNECTION_IDLE_TIMEOUT: '2' },
				label: 'idle-2'
			}));
		}, 60_000);
		afterAll(() => stop_app(server));

		test('a fast response is unaffected', async () => {
			const res = await fresh_get(`${base_url}/slow?delay=200`);
			expect(res.status).toBe(200);
		});

		test('a quiet non-streaming request is closed once configured', async () => {
			await expect(fresh_get(`${base_url}/slow?delay=8000`)).rejects.toThrow(/socket hang up/);
		}, 30_000);

		test('an SSE stream is exempted from the configured timeout', async () => {
			const res = await fresh_get(`${base_url}/stream?gap=4000&ticks=2`);
			expect(res.status).toBe(200);
			expect(res.headers['x-accel-buffering']).toBe('no');
			expect(res.body).toContain('data: tick 1');
		}, 30_000);
	});

	test.each([
		['abc', /must be a non-negative integer/],
		['-1', /must be a non-negative integer/],
		['1.5', /must be a non-negative integer/],
		['300', /must be at most 255 seconds/]
	])('CONNECTION_IDLE_TIMEOUT=%s aborts startup', async (value, pattern) => {
		const { code, stderr } = await run_until_exit(['bun', entry], {
			PORT: String(await free_port()),
			CONNECTION_IDLE_TIMEOUT: value
		});

		expect(code).not.toBe(0);
		expect(stderr).toMatch(pattern);
	});

	describe('request edge cases', () => {
		let server: SpawnedServer | null = null;
		let base_url = '';

		beforeAll(async () => {
			({ base_url, server } = await start_app(['bun', entry], {
				env: { BODY_SIZE_LIMIT: '10' },
				label: 'edge-cases'
			}));
		}, 60_000);
		afterAll(() => stop_app(server));

		// Bun < 1.5 applies `Range` to on-disk files itself, so this needs a `compile: false` build
		test('a stale If-Range gets the whole file', async () => {
			const res = await fetch(`${base_url}/hello.txt`, {
				headers: { range: 'bytes=0-3', 'if-range': '"stale"', 'accept-encoding': 'identity' }
			});
			expect(res.status).toBe(200);
			expect(await res.text()).toBe(readFileSync(join(fixture, 'static/hello.txt'), 'utf8'));
		});

		test('HEAD ignores Range', async () => {
			const res = await fetch(`${base_url}/hello.txt`, {
				method: 'HEAD',
				headers: { range: 'bytes=0-3' }
			});
			expect(res.status).toBe(200);
			expect(res.headers.get('content-range')).toBeNull();
		});

		test('BODY_SIZE_LIMIT applies with and without a Content-Length', async () => {
			const post = (body: string, chunked: boolean) =>
				fetch(`${base_url}/echo`, {
					method: 'POST',
					headers: { 'content-type': 'application/octet-stream' },
					body: chunked ? new Blob([body]).stream() : body,
					duplex: 'half'
				} as RequestInit);

			for (const chunked of [false, true]) {
				const ok = await post('small', chunked);
				expect(ok.status, `chunked: ${chunked}`).toBe(200);
				expect(await ok.text()).toBe('small');
				expect((await post('more than ten', chunked)).status, `chunked: ${chunked}`).toBe(413);
			}
		});

		test('a request without a Host is a 400', async () => {
			expect(await raw_status_line(base_url, 'GET / HTTP/1.0\r\n\r\n')).toMatch(/ 400 /);
		});
	});

	test('PORT=0 logs the port the OS actually assigned', async () => {
		const child = spawn('bun', [entry], {
			env: { ...process.env, HOST: '127.0.0.1', PORT: '0' },
			stdio: ['ignore', 'pipe', 'pipe']
		});

		try {
			const listening = await new Promise<string>((resolve, reject) => {
				let stderr = '';
				const timer = setTimeout(() => reject(new Error(`no listening line:\n${stderr}`)), 15_000);
				child.stderr.on('data', (b) => {
					stderr += b;
					const match = /Listening on (\S+)/.exec(stderr);
					if (match) {
						clearTimeout(timer);
						resolve(match[1]);
					}
				});
				child.on('error', reject);
			});

			expect(listening).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			expect(listening).not.toMatch(/:0$/);
			// the logged address is the one actually serving
			expect((await fresh_get(`${listening}/about`)).status).toBe(200);
		} finally {
			child.kill('SIGKILL');
		}
	});

	describe('SOCKET_PATH', () => {
		/** GET over a unix socket — `fetch`'s `unix` option is Bun-only, unavailable under vitest's Node worker. */
		function socket_get(
			socket_path: string,
			path: string
		): Promise<{ status: number; body: string }> {
			return new Promise((resolve, reject) => {
				const req = http.request({ socketPath: socket_path, path, method: 'GET' }, (res) => {
					let body = '';
					res.setEncoding('utf8');
					res.on('data', (chunk) => (body += chunk));
					res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
				});
				req.on('error', reject);
				req.end();
			});
		}

		/**
		 * No TCP endpoint to poll here, so retry a real request until the socket
		 * answers. A stale (empty, non-socket) file may already sit at the path
		 * before the app starts — `existsSync` alone can't tell that apart from a
		 * live socket, so this retries the connection itself instead.
		 */
		async function wait_for_socket(socket_path: string, path: string, timeout_ms: number) {
			const deadline = Date.now() + timeout_ms;
			for (;;) {
				try {
					return await socket_get(socket_path, path);
				} catch (err) {
					if (Date.now() >= deadline) {
						throw new Error(
							`socket at ${socket_path} did not answer within ${timeout_ms}ms: ${err}`
						);
					}
					await new Promise((r) => setTimeout(r, 100));
				}
			}
		}

		let dir = '';

		beforeAll(() => {
			dir = mkdtempSync(join(tmpdir(), 'svelte-kit-bun-socket-'));
		});

		afterAll(() => {
			rmSync(dir, { recursive: true, force: true });
		});

		test('serves requests over a unix socket instead of HOST/PORT', async () => {
			const socket_path = join(dir, 'app.sock');
			const server = spawn('bun', [entry], {
				env: { ...process.env, SOCKET_PATH: socket_path },
				stdio: ['ignore', 'pipe', 'pipe']
			}) as SpawnedServer;

			try {
				const res = await wait_for_socket(socket_path, '/about', 15_000);
				expect(res.status).toBe(200);
				expect(res.body).toContain('About (prerendered)');
			} finally {
				await stop_app(server);
			}
		}, 30_000);

		test('an empty stale socket file at the path does not prevent startup', async () => {
			const socket_path = join(dir, 'stale.sock');
			writeFileSync(socket_path, '');

			const server = spawn('bun', [entry], {
				env: { ...process.env, SOCKET_PATH: socket_path },
				stdio: ['ignore', 'pipe', 'pipe']
			}) as SpawnedServer;

			try {
				const res = await wait_for_socket(socket_path, '/about', 15_000);
				expect(res.status).toBe(200);
			} finally {
				await stop_app(server);
			}
		}, 30_000);
	});
});
