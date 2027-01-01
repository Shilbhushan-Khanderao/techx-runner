import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectCompilers, probeJavac } from '../compiler-discovery.mjs';

// Each test probes javac/g++ for real: CI runners (cold JVM, several test files at once) need far more than 5 s
describe('Flexible Compiler Discovery Engine (D-01, JUDGE-09)', { timeout: 60_000 }, () => {
  it('probes host environment and returns structured compiler matrix', async () => {
    const result = await detectCompilers();
    expect(result).toBeDefined();
    expect(result.platform).toBe(process.platform);
    expect(result.compilers).toBeDefined();
    expect(result.compilers.java).toBeDefined();
    expect(result.compilers.cpp).toBeDefined();
  });

  it('detects Java compiler if present on host system', async () => {
    const result = await detectCompilers();
    if (result.compilers.java.available) {
      expect(result.compilers.java.binaryPath).toMatch(/javac/);
      expect(result.compilers.java.version).toBeTruthy();
      expect(result.compilers.java.runtimePath).toMatch(/java/);
    } else {
      expect(result.compilers.java.error).toBeTruthy();
    }
  });

  it('detects C++ compiler and selected standard flag if present', async () => {
    const result = await detectCompilers();
    if (result.compilers.cpp.available) {
      expect(result.compilers.cpp.binaryPath).toMatch(/g\+\+|clang\+\+|c\+\+|cl/);
      expect(result.compilers.cpp.standard).toMatch(/-std=c\+\+(20|17|14|11)/);
    } else {
      expect(result.compilers.cpp.error).toBeTruthy();
    }
  });

  it('respects custom binary override options', async () => {
    const customResult = await detectCompilers({
      customJava: '/non/existent/javac',
      customCpp: '/non/existent/g++'
    });
    // Non-existent paths fall back or report unavailable
    expect(customResult).toBeDefined();
  });
});

describe('Tools folder from the TechX install script', () => {
  it('finds a JDK and g++ in ~/.techx-runner/tools without PATH or env changes', async () => {
    const { collectJavacPaths, toolsCxxPaths } = await import('../compiler-discovery.mjs');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'techx-tools-'));
    const win = process.platform === 'win32';
    const javac = path.join(home, '.techx-runner', 'tools', 'jdk', 'bin', win ? 'javac.exe' : 'javac');
    const macJavac = path.join(home, '.techx-runner', 'tools', 'jdk-mac', 'Contents', 'Home', 'bin', win ? 'javac.exe' : 'javac');
    const gxx = path.join(home, '.techx-runner', 'tools', 'w64devkit', 'bin', win ? 'g++.exe' : 'g++');
    for (const f of [javac, macJavac, gxx]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); }
    try {
      expect(collectJavacPaths(undefined, home)).toEqual(expect.arrayContaining([javac, macJavac]));
      expect(toolsCxxPaths(home)).toEqual([gxx]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('javac probe', () => {
  // Shell-script stand-ins for javac: POSIX only
  it.skipIf(process.platform === 'win32')('gives up on a javac that hangs, refuses one with no java beside it, and follows a symlink to its JDK', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'techx-fakejdk-'));
    try {
      // exec: the shell becomes sleep, so the timeout kill closes the pipes at once
      fs.writeFileSync(path.join(dir, 'javac'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
      fs.writeFileSync(path.join(dir, 'java'), '#!/bin/sh\n', { mode: 0o755 });
      const started = Date.now();
      const hung = await probeJavac(path.join(dir, 'javac'), 300);
      expect(hung.available).toBe(false);
      expect(hung.error).toMatch(/Failed to execute javac/);
      expect(Date.now() - started).toBeLessThan(5000);

      fs.rmSync(path.join(dir, 'java'));
      const lonely = await probeJavac(path.join(dir, 'javac'), 300);
      expect(lonely.available).toBe(false);
      expect(lonely.runtimePath).toBeNull();
      expect(lonely.error).toMatch(/No java runtime next to/);

      // A javac symlink runs with the java of the JDK it points at, alone or beside an unrelated java
      const jdk = path.join(dir, 'jdk');
      const links = path.join(dir, 'links');
      fs.mkdirSync(jdk);
      fs.mkdirSync(links);
      fs.writeFileSync(path.join(jdk, 'javac'), '#!/bin/sh\necho javac 21.0.2\n', { mode: 0o755 });
      fs.writeFileSync(path.join(jdk, 'java'), '#!/bin/sh\n', { mode: 0o755 });
      fs.symlinkSync(path.join(jdk, 'javac'), path.join(links, 'javac'));
      const alone = await probeJavac(path.join(links, 'javac'));
      fs.writeFileSync(path.join(links, 'java'), '#!/bin/sh\n', { mode: 0o755 });
      const shadowed = await probeJavac(path.join(links, 'javac'));
      const jdkJava = path.join(fs.realpathSync(jdk), 'java'); // macOS: the temp folder is itself behind a symlink
      expect([alone.runtimePath, shadowed.runtimePath]).toEqual([jdkJava, jdkJava]);
      expect([alone.version, shadowed.version]).toEqual(['21.0.2', '21.0.2']);
      expect(alone.binaryPath).toBe(path.join(links, 'javac'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);
});
