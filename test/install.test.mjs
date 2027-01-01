import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyToHome, isRunnerHealth } from '../install.mjs';

describe('--install from npx', () => {
  it('copies the runner to a fixed folder that still runs after the npx cache is gone', () => {
    const to = fs.mkdtempSync(path.join(os.tmpdir(), 'techx-home-'));
    try {
      const cli = copyToHome(undefined, to);
      expect(cli).toBe(path.join(to, 'cli.mjs'));
      const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      expect(execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }).trim()).toBe(pkg.version);
      for (const f of pkg.files.filter((f) => /\.(mjs|json)$/.test(f))) expect(fs.existsSync(path.join(to, f))).toBe(true);
      expect(fs.existsSync(path.join(to, 'package.json'))).toBe(true);
      // Running --install again from the copy must not wipe it
      expect(copyToHome(to, to)).toBe(cli);
      expect(fs.statSync(cli).size).toBeGreaterThan(0);
    } finally {
      fs.rmSync(to, { recursive: true, force: true });
    }
  });
});

describe('--uninstall on Windows', () => {
  it('stops only a process whose /health is a TechX runner answer', () => {
    expect(isRunnerHealth({ version: '0.4.0', compilers: {} })).toBe(true);
    expect(isRunnerHealth({ version: '1.2.3' })).toBe(false); // another app on the same PORT
    expect(isRunnerHealth({})).toBe(false);
    expect(isRunnerHealth(null)).toBe(false);
  });
});

describe('CLI options', () => {
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  it('prints usage for --help and refuses unknown options, without starting a server', () => {
    const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--uninstall');
    const bad = spawnSync(process.execPath, [cli, '--bogus'], { encoding: 'utf8', timeout: 10_000 });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('Unknown option: --bogus');
    expect(bad.stderr).toContain('--install');
  });

  it('refuses bare words too, but accepts the value after --idle-exit', () => {
    const word = spawnSync(process.execPath, [cli, 'help'], { encoding: 'utf8', timeout: 10_000 });
    expect(word.status).toBe(1);
    expect(word.stderr).toContain('Unknown option: help');
    const value = spawnSync(process.execPath, [cli, '--idle-exit', '15', '--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(value.status).toBe(0);
  });
});
