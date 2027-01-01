import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { startServer, javaEntryPoint, javacArgs, runTimeLimit, RUNNER_VERSION, judge, getCompilers } from '../techx-runner.mjs';
import { windowsCommand, systemdUnits, launchdPlist, listeningPid } from '../install.mjs';
const DEFAULT_STARTER_CODE = {
  java: `import java.util.*;
import java.io.*;

public class Main {
    public static void main(String[] args) throws Exception {
        Scanner scanner = new Scanner(System.in);
        // Write your code here
    }
}`,
};

const TEST_PORT = 7399;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

// Raw request: fetch manages the Sec-Fetch-* headers itself
const rawRequest = (method, path, port, headers, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
  req.on('error', reject);
  req.end(body);
});
const rawGet = (port, headers) => rawRequest('GET', '/health', port, headers);

describe('Local Student Execution Bridge (D-02, JUDGE-09)', () => {
  let server;

  // CI runners are slow and run many test files at once: compiler discovery can take a while
  beforeAll(async () => {
    server = await startServer(TEST_PORT);
    await fetch(`${BASE_URL}/health`); // warm the compiler cache
  }, 120000);

  afterAll(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('GET /health returns compiler capability matrix', async () => {
    const res = await fetch(`${BASE_URL}/health`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('ok');
    expect(data.compilers).toBeDefined();
    expect(data.compilers.java).toBeDefined();
    expect(data.compilers.cpp).toBeDefined();
  });

  it('POST /run compiles and runs a valid C++ program', async () => {
    const cppCode = `
#include <iostream>
using namespace std;
int main() {
    int a, b;
    if (cin >> a >> b) {
        cout << (a + b) << endl;
    }
    return 0;
}
    `;

    const res = await fetch(`${BASE_URL}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language: 'cpp',
        code: cppCode,
        input: '15 25\n'
      })
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('accepted');
    expect(data.stdout.trim()).toBe('40');
    expect(data.exitCode).toBe(0);
  });

  it('POST /run compiles and runs a valid Java program', async () => {
    const javaCode = `
import java.util.Scanner;
public class Solution {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        if (sc.hasNextInt()) {
            int a = sc.nextInt();
            int b = sc.nextInt();
            System.out.println(a * b);
        }
    }
}
    `;

    const res = await fetch(`${BASE_URL}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language: 'java',
        code: javaCode,
        input: '6 7\n'
      })
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('accepted');
    expect(data.stdout.trim()).toBe('42');
    expect(data.exitCode).toBe(0);
  });

  it('POST /run catches C++ syntax error and returns compilation_error', async () => {
    const badCode = `
#include <iostream>
int main() {
    broken_identifier_without_semicolon
    return 0;
}
    `;

    const res = await fetch(`${BASE_URL}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language: 'cpp',
        code: badCode,
        input: ''
      })
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('compilation_error');
    expect(data.stderr).toContain('error');
    expect(data.exitCode).not.toBe(0);
  });

  it('POST /run detects infinite loop and terminates with time_limit_exceeded', async () => {
    const loopCode = `
#include <iostream>
int main() {
    while (true) {}
    return 0;
}
    `;

    const res = await fetch(`${BASE_URL}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language: 'cpp',
        code: loopCode,
        input: '',
        timeLimitMs: 500 // Fast 500ms timeout for test
      })
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('time_limit_exceeded');
    expect(data.stderr).toContain('Time Limit Exceeded');
  }, 10000);

  it('rejects /run from a foreign web origin before executing anything (drive-by RCE guard)', async () => {
    const res = await fetch(`${BASE_URL}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
      body: JSON.stringify({ language: 'cpp', code: 'int main(){return 0;}' })
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('allows the TechX origin and echoes it (no wildcard)', async () => {
    const res = await fetch(`${BASE_URL}/health`, { headers: { Origin: 'https://shilbhushan-khanderao.github.io' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://shilbhushan-khanderao.github.io');
  });

  it('answers 400 to a request URL it cannot parse, and keeps running', async () => {
    expect(await rawRequest('GET', '//', TEST_PORT, {})).toBe(400);
    expect(await rawGet(TEST_PORT, {})).toBe(200);
  }, 10000);

  it('rejects a spoofed Host header such as localhost.evil.com', async () => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: TEST_PORT, path: '/health', headers: { Host: 'localhost.evil.com' } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); }
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('refuses dev origins by default', async () => {
    const res = await fetch(`${BASE_URL}/health`, { headers: { Origin: 'http://localhost:5173' } });
    expect(res.status).toBe(403);
  });

  it('refuses a cross-site request that carries no Origin (an <img> on another website)', async () => {
    expect(await rawGet(TEST_PORT, { 'Sec-Fetch-Site': 'cross-site' })).toBe(403);
    // The real web app is cross-site too, but it sends its allowed Origin
    expect(await rawGet(TEST_PORT, { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://shilbhushan-khanderao.github.io' })).toBe(200);
    // curl and the verifier send neither header
    expect(await rawGet(TEST_PORT, {})).toBe(200);
    // Every method and route, not only GET /health
    expect(await rawRequest('POST', '/run', TEST_PORT, { 'Sec-Fetch-Site': 'cross-site' }, JSON.stringify({ language: 'cpp', code: 'int main(){return 0;}' }))).toBe(403);
  });

  it('with no Origin, accepts only Sec-Fetch-Site none and same-origin', async () => {
    // A page on another localhost port is same-site with the runner
    expect(await rawGet(TEST_PORT, { 'Sec-Fetch-Site': 'same-site' })).toBe(403);
    expect(await rawGet(TEST_PORT, { 'Sec-Fetch-Site': 'none' })).toBe(200);
    expect(await rawGet(TEST_PORT, { 'Sec-Fetch-Site': 'same-origin' })).toBe(200);
  });

  it('TECHX_ALLOWED_ORIGINS replaces the default list', async () => {
    process.env.TECHX_ALLOWED_ORIGINS = 'http://localhost:5173';
    let dev;
    try {
      dev = await startServer(7393);
    } finally {
      delete process.env.TECHX_ALLOWED_ORIGINS;
    }
    try {
      expect(await rawGet(7393, { Origin: 'http://localhost:5173' })).toBe(200);
      expect(await rawGet(7393, { Origin: 'https://shilbhushan-khanderao.github.io' })).toBe(403);
    } finally {
      await new Promise((resolve) => dev.close(() => resolve()));
    }
  });

  it('POST /run compiles the default Java template (public class Main)', async () => {
    const res = await fetch(`${BASE_URL}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'java', code: DEFAULT_STARTER_CODE.java.replace('// Write your code here', 'System.out.println(scanner.nextInt() + 1);'), input: '41\n' })
    });
    const data = await res.json();
    expect(data.status).toBe('accepted');
    expect(data.stdout.trim()).toBe('42');
  });

  it('POST /judge compiles once and returns one output per input', async () => {
    const res = await fetch(`${BASE_URL}/judge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language: 'java',
        code: 'package com.student;\nimport java.util.*;\nclass Main { public static void main(String[] a) { Scanner s = new Scanner(System.in); System.out.println(s.nextInt() * 2); } }',
        inputs: ['1\n', '2\n', '3\n']
      })
    });
    const data = await res.json();
    expect(data.status).toBe('completed');
    expect(data.outputs.map((o) => o.trim())).toEqual(['2', '4', '6']);
    expect(data.failedIndex).toBeNull();
  });

  it('POST /judge stops at the first runtime error and reports its index', async () => {
    const res = await fetch(`${BASE_URL}/judge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language: 'cpp',
        code: '#include <iostream>\nint main(){ int n; std::cin >> n; if (n == 2) return 3; std::cout << n; }',
        inputs: ['1', '2', '3']
      })
    });
    const data = await res.json();
    expect(data.status).toBe('runtime_error');
    expect(data.failedIndex).toBe(1);
    expect(data.outputs).toHaveLength(2);
  });

  it('POST /judge retries a timed-out test once, so a start-up spike is not a TLE', async () => {
    // Slow only on its first run: leaves a marker file in the run directory, then sleeps past the limit
    const code = '#include <fstream>\n#include <iostream>\nint main(){ if (std::ifstream("ran")) { std::cout << "ok"; return 0; } std::ofstream("ran") << 1; for (volatile long i = 0; ; i++) {} }';
    const res = await fetch(`${BASE_URL}/judge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'cpp', code, inputs: [''], timeLimitMs: 1000 })
    });
    const data = await res.json();
    expect(data.status).toBe('completed');
    expect(data.outputs).toEqual(['ok']);
  }, 30_000);

  it('POST /judge survives a program that ignores a large stdin (EPIPE)', async () => {
    const res = await fetch(`${BASE_URL}/judge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'cpp', code: 'int main(){ return 0; }', inputs: ['x'.repeat(200 * 1024)] })
    });
    expect((await res.json()).status).toBe('completed');
    expect((await fetch(`${BASE_URL}/health`)).status).toBe(200);
  });

  it('POST /judge rejects missing or oversized input lists', async () => {
    for (const inputs of [undefined, [], Array(51).fill(''), [1]]) {
      const res = await fetch(`${BASE_URL}/judge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: 'cpp', code: 'int main(){}', inputs })
      });
      expect(res.status).toBe(400);
    }
  });

  it('GET /health reports the runner version', async () => {
    const data = await (await fetch(`${BASE_URL}/health`)).json();
    expect(data.version).toBe(RUNNER_VERSION);
  });
});

describe('Java entry point and flags', () => {
  it('names the file after the public class and runs the class that has main()', () => {
    expect(javaEntryPoint('public class Main { public static void main(String[] a) {} }')).toEqual({ fileName: 'Main.java', mainClass: 'Main' });
    expect(javaEntryPoint('final public class Solution { static public void main(String... a) {} }')).toEqual({ fileName: 'Solution.java', mainClass: 'Solution' });
    // no public class: helper class first, main in the second one
    expect(javaEntryPoint('class Node { int v; }\nclass Runner { public static void main(String[] a) {} }')).toEqual({ fileName: 'Runner.java', mainClass: 'Runner' });
    // nested classes before main do not steal it
    expect(javaEntryPoint('public class Main { static class Pair { } public static void main(String[] a) {} }').mainClass).toBe('Main');
  });

  it('ignores class names inside comments and strings, and keeps the package', () => {
    const code = '// public class Fake {}\n/* class Other { void main( */\npackage a.b;\npublic class Real { String s = "class Str { void main("; public static void main(String[] x) {} }';
    expect(javaEntryPoint(code)).toEqual({ fileName: 'Real.java', mainClass: 'a.b.Real' });
  });

  it('falls back to Main when nothing is declared', () => {
    expect(javaEntryPoint('')).toEqual({ fileName: 'Main.java', mainClass: 'Main' });
  });

  it('compiles with --release 21 only when the JDK is newer than the verifier', () => {
    expect(javacArgs({ major: 25 }, 'Main.java')).toEqual(expect.arrayContaining(['--release', '21']));
    expect(javacArgs({ major: 21 }, 'Main.java')).not.toContain('--release');
    expect(javacArgs({ major: 17 }, 'Main.java')).not.toContain('--release');
  });

  it('gives Java twice the time limit and clamps it', () => {
    expect(runTimeLimit('cpp', 1000)).toBe(1000);
    expect(runTimeLimit('java', 1000)).toBe(2000);
    expect(runTimeLimit('cpp', undefined)).toBe(2000);
    expect(runTimeLimit('java', 60000)).toBe(20000);
  });
});

describe('On-demand start and idle exit', () => {
  it('emits idle after the idle time with no requests, then can be closed', async () => {
    const server = await startServer(7398, { idleExitMs: 300 });
    const started = Date.now();
    await new Promise((resolve) => server.once('idle', resolve));
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('rejects with EADDRINUSE when a runner already owns the port', async () => {
    const first = await startServer(7397);
    await expect(startServer(7397)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await new Promise((resolve) => first.close(() => resolve()));
  });

  it('builds a Windows link command that survives paths with spaces', () => {
    const command = windowsCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\A B\\cli.mjs');
    expect(command).toMatch(/^"[^"]+conhost\.exe" --headless /);
    expect(command.endsWith(' "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\A B\\cli.mjs" --idle-exit 15')).toBe(true);
  });

  it('builds systemd units that listen on loopback and keep PATH', () => {
    const units = systemdUnits('/usr/bin/node', '/opt/tx/cli.mjs', { PATH: '/usr/bin:/home/a/100%/bin', JAVA_HOME: '/jdk' });
    expect(units['techx-runner.socket']).toContain('ListenStream=127.0.0.1:7324');
    expect(units['techx-runner.service']).toContain('ExecStart="/usr/bin/node" "/opt/tx/cli.mjs" --idle-exit 15');
    expect(units['techx-runner.service']).toContain('Environment="PATH=/usr/bin:/home/a/100%%/bin"');
    expect(units['techx-runner.service']).toContain('Environment="JAVA_HOME=/jdk"');
  });

  it('builds a LaunchAgent plist with escaped values', () => {
    const plist = launchdPlist('/usr/local/bin/node', '/Users/a&b/cli.mjs', { PATH: '/usr/bin' });
    expect(plist).toContain('<string>/Users/a&amp;b/cli.mjs</string>');
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    // Always restart, at most once a minute: the agent comes back by itself after a terminal runner frees the port
    expect(plist).toContain('<key>KeepAlive</key><true/>');
    expect(plist).toContain('<key>ThrottleInterval</key><integer>60</integer>');
    expect(plist).not.toContain('--idle-exit');
    expect(plist).not.toContain('JAVA_HOME');
  });

  it('finds the PID listening on the runner port in Windows netstat output', () => {
    const netstat = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100',
      '  TCP    127.0.0.1:17324        0.0.0.0:0              LISTENING       999',
      '  TCP    127.0.0.1:7324         127.0.0.1:51000        ESTABLISHED     4321',
      '  TCP    127.0.0.1:7324         0.0.0.0:0              LISTENING       4321',
    ].join('\r\n');
    expect(listeningPid(netstat, 7324)).toBe(4321);
    expect(listeningPid(netstat, 8080)).toBeNull();
  });
});

describe('0.3.1 fixes', () => {
  const PORT = 7395;
  const URL_ = `http://127.0.0.1:${PORT}`;
  let server;
  beforeAll(async () => {
    server = await startServer(PORT);
    await fetch(`${URL_}/health`);
  }, 120000);
  afterAll(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const run = (code, input = '') =>
    fetch(`${URL_}/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ language: 'cpp', code, input }) }).then((r) => r.json());
  const euros = '€'.repeat(25000); // 75,000 bytes: spans 64 KB chunk boundaries

  it('keeps multi-byte characters intact in large source code, stdin and output', async () => {
    for (const shift of ['', ' ', '  ']) {
      const src = await run(`${shift}#include <cstdio>\n#include <cstring>\nconst char* s="${euros}";int main(){ printf("%zu", strlen(s)); }\n`);
      expect(src.stdout).toBe('75000');
    }
    const stdin = await run('#include <iostream>\n#include <string>\nint main(){ std::string s,t; while(std::cin>>t) s+=t; std::cout<<s.size(); }\n', euros);
    expect(stdin.stdout).toBe('75000');
    const out = await run('#include <cstdio>\nint main(){ for(int i=0;i<25000;i++) fputs("\\u20ac", stdout); }\n');
    expect(out.stdout).toBe(euros);
  }, 60000);

  it('answers 500 instead of crashing when compiler discovery fails', async () => {
    const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = '/nonexistent-techx-tmp';
    try {
      const res = await fetch(`${URL_}/health?refresh=1`);
      expect(res.status).toBe(500);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    expect((await fetch(`${URL_}/health?refresh=1`)).status).toBe(200);
  }, 60000);

  it('keeps serving requests while compilers are re-probed', async () => {
    let maxStall = 0;
    let last = Date.now();
    const timer = setInterval(() => { const now = Date.now(); maxStall = Math.max(maxStall, now - last); last = now; }, 5);
    await fetch(`${URL_}/health?refresh=1`);
    clearInterval(timer);
    // The old execSync probe froze the event loop for the whole g++ compile (about 600 ms on a fast machine)
    expect(maxStall).toBeLessThan(250);
  }, 60000);
});

describe('0.3.3 fixes', () => {
  it('does not count /health polls as activity, so an open TechX tab cannot keep the runner alive', async () => {
    const server = await startServer(7394, { idleExitMs: 600 });
    const poll = setInterval(() => { fetch('http://127.0.0.1:7394/health').catch(() => {}); }, 100);
    const started = Date.now();
    try {
      await new Promise((resolve) => server.once('idle', resolve));
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      clearInterval(poll);
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }, 120_000);

  it('does not count refused requests as activity', async () => {
    const server = await startServer(7392, { idleExitMs: 600 });
    const knock = setInterval(() => { rawRequest('POST', '/run', 7392, { Origin: 'https://evil.example' }).catch(() => {}); }, 100);
    let giveUp;
    try {
      const idle = new Promise((resolve) => server.once('idle', () => resolve('idle')));
      const late = new Promise((resolve) => { giveUp = setTimeout(() => resolve('still alive'), 5000); });
      expect(await Promise.race([idle, late])).toBe('idle');
    } finally {
      clearTimeout(giveUp);
      clearInterval(knock);
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it('stops a program that eats RAM when the memory guard is on, and leaves the guard off by default', async () => {
    // Random fill: macOS compresses pages of one repeated byte, and those barely lower free RAM
    const code = '#include <cstdlib>\n#include <cstring>\n#include <thread>\nint main(){ for (int i = 0; i < 12; i++) { unsigned* p = (unsigned*)malloc(64 << 20); unsigned x = i + 1; for (int j = 0; j < (16 << 20); j++) p[j] = x = x * 1664525u + 1013904223u; std::this_thread::sleep_for(std::chrono::milliseconds(30)); } return 0; }';
    const compilers = await getCompilers();
    const guarded = await judge({ language: 'cpp', code, inputs: [''], timeLimitMs: 10000, memoryLimitMb: 32, compilers, memoryGuard: true });
    expect(guarded.status).toBe('runtime_error');
    expect(guarded.stderr).toMatch(/memory/i);
    const small = await judge({ language: 'cpp', code: 'int main(){ return 0; }', inputs: [''], memoryLimitMb: 32, compilers, memoryGuard: true });
    expect(small.status).toBe('completed');
  }, 60_000);
});

describe('0.4.0 fixes', () => {
  const PORT = 7393;
  const URL_ = `http://127.0.0.1:${PORT}`;
  let server;
  beforeAll(async () => {
    server = await startServer(PORT);
    await fetch(`${URL_}/health`);
  }, 120000);
  afterAll(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const LOOP = 'int main(){ while (true) {} }';
  const post = (route, body, signal) =>
    fetch(`${URL_}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });

  it('reports output over the limit instead of dropping it silently', async () => {
    const compilers = await getCompilers();
    const print = (n) => `#include <cstdio>\nint main(){ for (int i = 0; i < ${n}; i++) putchar('a'); }`;
    const over = await judge({ language: 'cpp', code: print(65537), inputs: ['', ''], compilers, maxOutputBytes: 65536 });
    expect(over.status).toBe('runtime_error');
    expect(over.outputTruncated).toBe(true);
    expect(over.failedIndex).toBe(0);
    expect(over.stderr).toBe('Output limit exceeded on input 1: the program printed more than 64 KB.');
    expect(over.outputs[0].length).toBe(65536);
    // Exactly at the limit is not over it
    const exact = await judge({ language: 'cpp', code: print(65536), inputs: [''], compilers, maxOutputBytes: 65536 });
    expect(exact.status).toBe('completed');
    expect(exact.outputTruncated).toBe(false);
    expect(exact.outputs[0].length).toBe(65536);
  }, 60_000);

  it('stops an endless printer at the output limit, not at the time limit', async () => {
    const compilers = await getCompilers();
    const r = await judge({ language: 'cpp', code: "#include <cstdio>\nint main(){ for(;;) putchar('a'); }", inputs: [''], timeLimitMs: 5000, compilers, maxOutputBytes: 65536 });
    expect(r.status).toBe('runtime_error');
    expect(r.outputTruncated).toBe(true);
    expect(r.maxDurationMs).toBeLessThan(3000);
  }, 60_000);

  it('judge() does no work when its signal is already aborted', async () => {
    const started = Date.now();
    // No compilers: going past the signal check would give a compilation_error
    const r = await judge({ language: 'cpp', code: LOOP, inputs: [''], compilers: {}, signal: AbortSignal.abort() });
    expect(r.status).toBe('runtime_error');
    expect(r.stderr).toBe('Cancelled');
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('judge() stops when its signal aborts', async () => {
    const compilers = await getCompilers();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1500);
    const started = Date.now();
    const r = await judge({ language: 'cpp', code: LOOP, inputs: ['', ''], timeLimitMs: 10000, compilers, signal: ac.signal });
    expect(r.status).toBe('runtime_error');
    expect(r.stderr).toBe('Cancelled');
    expect(Date.now() - started).toBeLessThan(8000);
  }, 30_000);

  // 50 ms: the client leaves during the compile. 1500 ms: during the run.
  it.each([50, 1500])('frees the queue when the client disconnects after %i ms', async (delay) => {
    const ac = new AbortController();
    const gone = post('/judge', { language: 'cpp', code: LOOP, inputs: ['', '', ''], timeLimitMs: 10000 }, ac.signal).catch(() => {});
    await new Promise((r) => setTimeout(r, delay));
    ac.abort();
    await gone;
    const started = Date.now();
    const next = await (await post('/run', { language: 'cpp', code: 'int main(){ return 0; }', input: '' })).json();
    expect(next.status).toBe('accepted');
    expect(Date.now() - started).toBeLessThan(6000); // without the fix: 20 s (10 s limit, retried once)
  }, 40_000);

  it('re-probes one at a time, after the run in progress, while plain /health stays instant', async () => {
    const sleeper = '#include <thread>\nint main(){ std::this_thread::sleep_for(std::chrono::milliseconds(1500)); }';
    const run = post('/run', { language: 'cpp', code: sleeper, input: '', timeLimitMs: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    const order = [];
    run.then(() => order.push('run'));
    const refreshes = Promise.all([1, 2, 3].map(() => fetch(`${URL_}/health?refresh=1`).then((r) => { order.push('refresh'); return r.status; })));
    const started = Date.now();
    expect((await fetch(`${URL_}/health`)).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(500);
    expect(await refreshes).toEqual([200, 200, 200]);
    expect(order[0]).toBe('run');
    expect((await (await run).json()).status).toBe('accepted');
    expect(getCompilers(true)).toBe(getCompilers(true)); // concurrent refreshes share one probe
    await getCompilers(true);
  }, 60_000);

  // Windows also looks in fixed folders (C:\msys64), so a test cannot hide the compiler there
  it.skipIf(process.platform === 'win32')('a run sent during a re-probe uses the compilers that the re-probe finds', async () => {
    const refresh = () => fetch(`${URL_}/health?refresh=1`).then((r) => r.json());
    const names = ['PATH', 'HOME', 'CXX', 'TECHX_CXX'];
    const saved = names.map((k) => [k, process.env[k]]);
    try {
      process.env.PATH = process.env.HOME = '/nonexistent-techx';
      delete process.env.CXX;
      delete process.env.TECHX_CXX;
      expect((await refresh()).compilers.cpp.available).toBe(false);
    } finally {
      for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    // The student installed a compiler: re-check, then Run before the re-check answers
    let refreshed = false;
    const pending = refresh().then((h) => { refreshed = true; return h; });
    try {
      await new Promise((r) => setTimeout(r, 30));
      expect(refreshed).toBe(false);
      const res = await (await post('/run', { language: 'cpp', code: 'int main(){ return 0; }', input: '' })).json();
      expect(res).toMatchObject({ status: 'accepted', stderr: '' });
    } finally {
      expect((await pending).compilers.cpp.available).toBe(true); // also leaves a good cache
    }
  }, 60_000);
});
