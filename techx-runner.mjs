import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectCompilers, COMPILER_POLICY } from './compiler-discovery.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RUNNER_VERSION = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8')).version;
export const DEFAULT_PORT = 7324;
// Generous: a cold g++ with <bits/stdc++.h> on a slow Windows laptop can take several seconds
const COMPILE_TIMEOUT_MS = 30000;
const DEFAULT_RUN_TIMEOUT_MS = 2000;
const MAX_RUN_TIMEOUT_MS = 10000;
const JAVA_TIME_FACTOR = 2; // JVM startup counts against the limit, as on most judges
const DEFAULT_MEMORY_MB = 256;
const MAX_INPUTS = 50;
const MAX_BODY_BYTES = 512 * 1024; // 512KB cap
const MAX_OUTPUT_BYTES = 1024 * 1024; // 1MB stdout/stderr cap per run (shared across inputs on /judge)
// Memory guard slack on top of the problem's limit: JVM overhead, and other apps' noise in free RAM
const MEMORY_GUARD_SLACK_MB = 256;

// Web origins allowed to talk to the runner. Any other website a student visits is refused,
// otherwise it could run native code on this machine. Production only: a local front end needs
// TECHX_ALLOWED_ORIGINS=a,b (which replaces this list).
const DEFAULT_ALLOWED_ORIGINS = ['https://shilbhushan-khanderao.github.io'];

/** Kills the child and everything it spawned (java/solution.exe included) on every OS. */
export function killProcessTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

/**
 * Spawns a subprocess with timeout, stdin piping, output caps and process-tree kill.
 * env: undefined inherits this process's env (student runner); the verifier passes a stripped env.
 * signal: an optional AbortSignal; abort kills the process tree.
 */
function runProcess({ command, args, cwd, input = '', timeoutMs = DEFAULT_RUN_TIMEOUT_MS, env, maxOutputBytes = MAX_OUTPUT_BYTES, maxMemoryDropBytes = 0, signal }) {
  return new Promise((resolve) => {
    const isWindows = process.platform === 'win32';
    const startTime = Date.now();
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let timedOut = false;
    let memoryExceeded = false;
    let truncated = false;
    let finished = false;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        detached: !isWindows, // Allow killing process group on POSIX
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      return resolve({ exitCode: 1, stdout: '', stderr: `Failed to spawn ${command}: ${err.message}`, durationMs: 0, timedOut: false });
    }

    const timer = setTimeout(() => {
      timedOut = !truncated; // a slow kill must not turn "too much output" into a time-out
      if (!finished) killProcessTree(child);
    }, timeoutMs);

    // Stop a program that eats GBs before the student's laptop starts swapping and freezes.
    // Windows/Linux: Node cannot read a child's memory, so watch the machine's free RAM drop.
    // macOS keeps "free" RAM nearly flat (it evicts cache instead), so read the program's own RSS with ps.
    // ponytail: free-RAM drop counts other apps grabbing RAM at the same moment too; swap to
    // per-process RSS (Job objects / cgroups) if that ever misfires.
    const startFree = os.freemem();
    const tooMuch = (usedBytes) => {
      if (!finished && usedBytes > maxMemoryDropBytes) {
        memoryExceeded = true;
        killProcessTree(child);
      }
    };
    let psBusy = false;
    const guard = maxMemoryDropBytes > 0 && setInterval(() => {
      if (process.platform !== 'darwin') return tooMuch(startFree - os.freemem());
      if (psBusy || !child.pid) return;
      psBusy = true;
      execFile('ps', ['-o', 'rss=', '-p', String(child.pid)], (err, out) => {
        psBusy = false;
        if (!err) tooMuch(Number(out.trim()) * 1024);
      });
    }, 50);
    const onAbort = () => killProcessTree(child);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort);
    const cleanUp = () => {
      clearTimeout(timer);
      if (guard) clearInterval(guard);
      signal?.removeEventListener('abort', onAbort);
    };

    // A program that exits without reading all of stdin makes the write fail with EPIPE.
    // Unhandled, that 'error' event would crash the whole runner.
    child.stdin.on('error', () => {});
    child.stdin.end(input || undefined);
    // Decode as one stream: a multi-byte character split across two 64 KB chunks must not become U+FFFD
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (data) => {
      if (truncated) return;
      stdoutBuffer += data;
      if (stdoutBuffer.length > maxOutputBytes) {
        stdoutBuffer = stdoutBuffer.slice(0, maxOutputBytes);
        truncated = true;
        killProcessTree(child);
      }
    });
    child.stderr.on('data', (data) => {
      if (stderrBuffer.length < maxOutputBytes) stderrBuffer += data;
    });

    child.on('close', (code) => {
      finished = true;
      cleanUp();
      resolve({ exitCode: code ?? (timedOut ? 124 : 1), stdout: stdoutBuffer, stderr: stderrBuffer, durationMs: Date.now() - startTime, timedOut, memoryExceeded, truncated });
    });

    child.on('error', (err) => {
      finished = true;
      cleanUp();
      resolve({ exitCode: 1, stdout: stdoutBuffer, stderr: (stderrBuffer + '\n' + err.message).trim(), durationMs: Date.now() - startTime, timedOut, memoryExceeded, truncated });
    });
  });
}

// Comments, text blocks, strings and char literals: class names inside them must not count.
const JAVA_NOISE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
const JAVA_TOKENS = /[{}]|((?:\b(?:public|abstract|final|strictfp|static|sealed|non-sealed)\s+)*)\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)|\bvoid\s+main\s*\(/g;

/**
 * javac requires a public top-level class to live in <Name>.java, and `java` must be given the
 * class that declares main(). Students name their class anything (Main, Solution, ...) and IDEs
 * often leave a `package` line, so read both from the source instead of assuming a name.
 */
export function javaEntryPoint(code) {
  const src = String(code).replace(JAVA_NOISE, ' ');
  const pkg = src.match(/^\s*package\s+([\w.]+)\s*;/m)?.[1];
  let depth = 0;
  let top = null;
  let publicTop = null;
  let mainOwner = null;
  for (const m of src.matchAll(JAVA_TOKENS)) {
    if (m[0] === '{') depth++;
    else if (m[0] === '}') depth--;
    else if (m[2] !== undefined) {
      if (depth === 0) {
        top = m[2];
        if (!publicTop && /\bpublic\b/.test(m[1])) publicTop = m[2];
      }
    } else if (top && !mainOwner) mainOwner = top;
  }
  const cls = mainOwner ?? publicTop ?? 'Main';
  return { fileName: `${publicTop ?? cls}.java`, mainClass: pkg ? `${pkg}.${cls}` : cls };
}

/** javac flags. A JDK newer than the verifier's compiles with --release so students see the verifier's errors. */
export function javacArgs(java, fileName) {
  const release = COMPILER_POLICY.java.release;
  return [
    // Small, single-threaded compiler JVM: keeps the student's RAM peak low
    '-J-Xmx256m', '-J-XX:+UseSerialGC', '-J-XX:TieredStopAtLevel=1',
    '-encoding', 'UTF-8',
    ...(java.major > release ? ['--release', String(release)] : []),
    '-d', '.', fileName,
  ];
}

/** Per-input time limit actually enforced: clamped, and doubled for Java. */
export function runTimeLimit(language, timeLimitMs) {
  const base = timeLimitMs > 0 ? Math.min(timeLimitMs, MAX_RUN_TIMEOUT_MS) : DEFAULT_RUN_TIMEOUT_MS;
  return language === 'java' ? base * JAVA_TIME_FACTOR : base;
}

/**
 * Compiles once, then runs the program on each input in order. Stops at the first runtime error
 * or time-out. Never compares outputs: the caller (Supabase, the verifier) owns the expected ones.
 * status: 'completed' | 'compilation_error' | 'runtime_error' | 'time_limit_exceeded'
 * signal: an optional AbortSignal; after abort the result is a runtime_error with stderr 'Cancelled'.
 */
export async function judge({ language, code, inputs, timeLimitMs, memoryLimitMb, compilers, env, maxOutputBytes = MAX_OUTPUT_BYTES, memoryGuard = false, signal }) {
  const result = (status, extra) => ({ status, outputs: [], stderr: '', failedIndex: null, maxDurationMs: 0, exitCode: 0, outputTruncated: false, ...extra });
  const cancelled = () => result('runtime_error', { stderr: 'Cancelled', exitCode: 1 });
  if (signal?.aborted) return cancelled();
  if (language !== 'java' && language !== 'cpp') {
    return result('compilation_error', { stderr: `Unsupported language: ${language}. Must be 'java' or 'cpp'.`, exitCode: 1 });
  }
  const tool = compilers[language];
  if (!tool?.available || !tool.binaryPath) {
    const name = language === 'java' ? 'Java compiler (javac)' : 'C++ compiler (g++ or clang++)';
    return result('compilation_error', { stderr: tool?.error || `${name} not available on this machine.`, exitCode: 1 });
  }

  const memMb = Math.min(Math.max(Number(memoryLimitMb) || DEFAULT_MEMORY_MB, 32), 1024);
  // Student runner only: the verifier has container limits, and other jobs there would move free RAM
  const maxMemoryDropBytes = memoryGuard ? (memMb + MEMORY_GUARD_SLACK_MB) * 1024 * 1024 : 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `techx-exec-${crypto.randomUUID()}`));
  try {
    let compileArgs;
    let run;
    if (language === 'java') {
      const { fileName, mainClass } = javaEntryPoint(code);
      fs.writeFileSync(path.join(dir, fileName), code, 'utf8');
      compileArgs = javacArgs(tool, fileName);
      run = {
        command: tool.runtimePath || 'java',
        // -Xms16m: the default initial heap (1/64 of RAM) commits ~300 MB up front; measured 55 MB with it
        args: ['-Xms16m', `-Xmx${memMb}m`, '-Xss32m', '-XX:+UseSerialGC', '-Dfile.encoding=UTF-8', '-cp', '.', mainClass],
      };
    } else {
      const binName = process.platform === 'win32' ? 'solution.exe' : 'solution';
      fs.writeFileSync(path.join(dir, 'solution.cpp'), code, 'utf8');
      compileArgs = ['-O2', '-Wall', tool.standard || '-std=c++17', 'solution.cpp', '-o', binName];
      // Windows: link statically. Git for Windows ships an older libstdc++-6.dll that is often first on
      // PATH, and an MSYS2-built program that loads it crashes (seen with fstream). No DLLs, no mismatch.
      // ponytail: assumes the toolchain has static libs (MSYS2 does); add a dynamic fallback if one lacks them.
      if (process.platform === 'win32') compileArgs.splice(2, 0, '-static');
      run = { command: path.join(dir, binName), args: [] };
    }

    const compiled = await runProcess({ command: tool.binaryPath, args: compileArgs, cwd: dir, timeoutMs: COMPILE_TIMEOUT_MS, env, signal });
    if (signal?.aborted) return cancelled();
    if (compiled.exitCode !== 0) {
      const stderr = compiled.timedOut
        ? `Compilation timed out after ${COMPILE_TIMEOUT_MS / 1000}s`
        : compiled.stderr || compiled.stdout || 'Compilation failed';
      return result('compilation_error', { stderr, exitCode: compiled.exitCode });
    }

    const limit = runTimeLimit(language, timeLimitMs);
    const outputs = [];
    let maxDurationMs = 0;
    let last = { stderr: '', exitCode: 0 };
    for (let i = 0; i < inputs.length; i++) {
      if (signal?.aborted) return cancelled();
      last = await runProcess({ ...run, cwd: dir, input: inputs[i], timeoutMs: limit, env, maxOutputBytes, maxMemoryDropBytes, signal });
      if (signal?.aborted) return cancelled();
      // One retry absorbs start-up spikes (antivirus scanning a new .exe, a busy laptop or lab box):
      // honest code passes the second time, really slow code times out twice
      if (last.timedOut) last = await runProcess({ ...run, cwd: dir, input: inputs[i], timeoutMs: limit, env, maxOutputBytes, maxMemoryDropBytes, signal });
      if (signal?.aborted) return cancelled();
      maxDurationMs = Math.max(maxDurationMs, last.durationMs);
      outputs.push(last.stdout);
      if (last.memoryExceeded) {
        return result('runtime_error', { outputs, maxDurationMs, failedIndex: i, exitCode: 137, stderr: `Stopped on input ${i + 1}: the program used too much memory (limit ${memMb} MB). Look for a huge array or a container that keeps growing.` });
      }
      if (last.timedOut) {
        return result('time_limit_exceeded', { outputs, maxDurationMs, failedIndex: i, exitCode: 124, stderr: `Time Limit Exceeded on input ${i + 1} (${limit}ms)` });
      }
      if (last.truncated) {
        return result('runtime_error', { outputs, maxDurationMs, failedIndex: i, exitCode: 1, outputTruncated: true, stderr: `Output limit exceeded on input ${i + 1}: the program printed more than ${Math.floor(maxOutputBytes / 1024)} KB.` });
      }
      if (last.exitCode !== 0) {
        return result('runtime_error', { outputs, maxDurationMs, failedIndex: i, exitCode: last.exitCode, stderr: last.stderr || `Program exited with code ${last.exitCode} on input ${i + 1}` });
      }
    }
    return result('completed', { outputs, maxDurationMs, stderr: last.stderr });
  } finally {
    // Windows can hold a just-killed .exe for a moment: retry in the background instead of leaving the folder behind
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}

// One compile/run at a time: a double-click must not start two JVMs side by side on the student's laptop.
let busy = Promise.resolve();
const exclusive = (fn) => (busy = busy.then(fn, fn));

let compilersPromise = null;
let refreshPromise = null;
const probe = () => detectCompilers().then((r) => r.compilers);

/** Probes compilers once and shares the result. refresh: a new probe, after the run in progress; concurrent refreshes share it. */
export function getCompilers(refresh = false) {
  if (refresh) {
    refreshPromise ??= exclusive(probe)
      .then((c) => { compilersPromise = Promise.resolve(c); return c; })
      .finally(() => { refreshPromise = null; });
    return refreshPromise;
  }
  if (!compilersPromise) {
    const first = probe();
    compilersPromise = first;
    first.catch(() => { if (compilersPromise === first) compilersPromise = null; });
  }
  return compilersPromise;
}

/**
 * Creates and starts the local HTTP runner server.
 * idleExitMs > 0: emits 'idle' after that long without requests and with no run in progress,
 * so an on-demand runner gives its memory back (the CLI exits on it).
 */
export function startServer(port = DEFAULT_PORT, { fd, idleExitMs = 0 } = {}) {
  const allowedOrigins = (process.env.TECHX_ALLOWED_ORIGINS
    ? process.env.TECHX_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS);
  const allowedHosts = [`localhost:${port}`, `127.0.0.1:${port}`];

  let lastActivity = Date.now();
  let running = 0;

  const server = http.createServer(async (req, res) => {
    const deny = (message) => {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: message }));
    };

    // Exact Host match prevents DNS rebinding (T-6-01)
    if (!allowedHosts.includes((req.headers.host || '').toLowerCase())) {
      return deny('Access denied: local loopback only');
    }

    // No-CORS requests (an <img> on another website) carry no Origin, but browsers mark them cross-site,
    // or same-site for a page on another localhost port. curl and the verifier send no Sec-Fetch-Site.
    if (req.headers.origin === undefined && !['none', 'same-origin'].includes(req.headers['sec-fetch-site'] ?? 'none')) {
      return deny('Access denied: cross-site request');
    }

    // Browsers send Origin on every cross-site POST and CORS request. Refuse before doing any work, so a
    // "simple" cross-site POST cannot execute code even though CORS would hide the response.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!allowedOrigins.includes(origin)) {
        return deny('Access denied: origin not allowed');
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }

    // Refused requests do not keep an on-demand runner alive. Nor does /health: an open TechX tab
    // polls it every few seconds, and only real work counts as activity
    if (!req.url.startsWith('/health')) lastActivity = Date.now();

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const sendJson = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    };
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      // "GET //" and similar: unhandled, this throw would end the whole runner process
      return sendJson(400, { error: 'Bad request URL' });
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/health') {
      // ?refresh=1 re-probes, so a JDK installed after the runner started is picked up
      try {
        const compilers = await getCompilers(parsedUrl.searchParams.get('refresh') === '1');
        return sendJson(200, { status: 'ok', version: RUNNER_VERSION, platform: process.platform, arch: process.arch, compilers });
      } catch (err) {
        // Unhandled, this rejection would end the whole runner process
        return sendJson(500, { error: `Compiler discovery failed: ${err.message}` });
      }
    }

    const route = req.method === 'POST' && (parsedUrl.pathname === '/run' || parsedUrl.pathname === '/judge') ? parsedUrl.pathname : null;
    if (route) {
      // A client that leaves (closed tab, aborted fetch) cancels its run, queued or started
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      let body = '';
      req.setEncoding('utf8'); // see runProcess: decode across chunk boundaries
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) {
          sendJson(413, { error: 'Payload too large' });
          req.destroy();
        }
      });

      req.on('end', async () => {
        try {
          const payload = JSON.parse(body);
          if (!payload.language || !payload.code) {
            return sendJson(400, { error: 'Missing language or code in payload' });
          }
          const inputs = route === '/run' ? [String(payload.input ?? '')] : payload.inputs;
          if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > MAX_INPUTS || !inputs.every((i) => typeof i === 'string')) {
            return sendJson(400, { error: `inputs must be 1 to ${MAX_INPUTS} strings` });
          }

          running++;
          const result = await exclusive(async () => judge({
            language: payload.language,
            code: payload.code,
            inputs,
            timeLimitMs: payload.timeLimitMs,
            memoryLimitMb: payload.memoryLimitMb,
            compilers: await getCompilers(), // read when the job starts: a re-probe queued before it has finished
            memoryGuard: true,
            signal: ac.signal,
            // One response holds every output: share the cap so a chatty program cannot balloon RAM
            maxOutputBytes: Math.max(64 * 1024, Math.floor(MAX_OUTPUT_BYTES / inputs.length)),
          })).finally(() => {
            running--;
            lastActivity = Date.now();
          });

          if (route === '/judge') return sendJson(200, result);
          // /run keeps its original single-input shape for the sample-run UI
          return sendJson(200, {
            status: result.status === 'completed' ? 'accepted' : result.status,
            stdout: result.outputs[0] ?? '',
            stderr: result.stderr,
            durationMs: result.maxDurationMs,
            exitCode: result.exitCode,
          });
        } catch (err) {
          return sendJson(500, { error: err.message });
        }
      });
      return;
    }

    sendJson(404, { error: 'Not Found' });
  });

  if (idleExitMs > 0) {
    const timer = setInterval(() => {
      if (running === 0 && Date.now() - lastActivity >= idleExitMs) {
        clearInterval(timer);
        server.emit('idle');
      }
    }, Math.min(30000, idleExitMs));
    timer.unref();
    server.on('close', () => clearInterval(timer));
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject); // EADDRINUSE: another runner already owns the port
    const onListening = () => {
      server.off('error', reject);
      resolve(server);
    };
    // fd: a socket handed over by systemd socket activation (Linux on-demand start)
    if (fd !== undefined) server.listen({ fd }, onListening);
    else server.listen(port, '127.0.0.1', onListening);
  });
}
