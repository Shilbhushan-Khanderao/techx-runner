import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const POLICY = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'compiler-support.json'), 'utf8'),
);
export const COMPILER_POLICY = POLICY;
const TIER_RANK = { tested: 2, untested: 1, unsupported: 0 };

/** "1.8.0_292" -> 8, "21.0.2" -> 21, "gcc 13.2.0" -> 13 */
export function majorOf(version) {
  const m = String(version ?? '').match(/(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return m[1] === '1' && m[2] ? Number(m[2]) : Number(m[1]);
}

/**
 * Decides how much to trust a compiler: tested (listed), untested (newer/unlisted but >= min), unsupported.
 * kind: 'java' | 'gcc' | 'clang' | 'appleClang' | 'msvc' | 'unknown'
 */
export function classifyCompiler(kind, major) {
  const rule = kind === 'java' ? POLICY.java : POLICY.cpp[kind];
  if (!rule || (kind !== 'java' && POLICY.cpp.unsupportedFlavors.includes(kind))) {
    return { tier: 'unsupported', warnings: [`${kind} compilers are not supported by TechX.`] };
  }
  if (major == null) {
    return { tier: 'unsupported', warnings: ['Could not read the compiler version.'] };
  }
  if (major < rule.min) {
    return { tier: 'unsupported', warnings: [`${kind} ${major} is older than the supported minimum (${rule.min}).`] };
  }
  if (!rule.tested.includes(major)) {
    return {
      tier: 'untested',
      warnings: [`${kind} ${major} is not in TechX's tested list (${rule.tested.join(', ')}); results may differ from the server.`],
    };
  }
  return { tier: 'tested', warnings: [] };
}

const better = (a, b) =>
  TIER_RANK[a.tier] - TIER_RANK[b.tier] || (a.major ?? 0) - (b.major ?? 0);

/**
 * Searches for an executable in PATH or standard platform directories.
 */
function findExecutable(binaryName) {
  const isWindows = process.platform === 'win32';
  const nameWithExt = isWindows && !binaryName.endsWith('.exe') ? `${binaryName}.exe` : binaryName;
  const pathDirs = (process.env.PATH || '').split(path.delimiter);

  for (const dir of pathDirs) {
    if (!dir) continue;
    const fullPath = path.join(dir, nameWithExt);
    try {
      if (fs.existsSync(fullPath)) {
        const stats = fs.statSync(fullPath);
        if (stats.isFile()) {
          return fullPath;
        }
      }
    } catch {
      // Ignore inaccessible directories
    }
  }

  // Windows fallback searches
  if (isWindows) {
    const commonWinDirs = [
      'C:\\MinGW\\bin',
      'C:\\msys64\\ucrt64\\bin', // the MSYS2 toolchain TechX's install steps use
      'C:\\msys64\\mingw64\\bin',
      'C:\\Program Files\\LLVM\\bin'
    ];
    for (const base of commonWinDirs) {
      const fullPath = path.join(base, nameWithExt);
      if (fs.existsSync(fullPath)) return fullPath;
    }
  }

  return null;
}

/** Where the TechX install script puts a portable JDK and g++; --uninstall deletes it with the rest. */
const toolsDir = (home = os.homedir()) => path.join(home, '.techx-runner', 'tools');

/** g++ from the install script (Windows: w64devkit). Found by folder, not PATH: on Windows the browser starts the runner with its own old environment. */
export function toolsCxxPaths(home) {
  const gxx = path.join(toolsDir(home), 'w64devkit', 'bin', process.platform === 'win32' ? 'g++.exe' : 'g++');
  return fs.existsSync(gxx) ? [gxx] : [];
}

/** Every javac we can find: override, JAVA_HOME, PATH, then all JDKs in standard dirs and the install script's tools folder. */
export function collectJavacPaths(customJava, home) {
  const exe = process.platform === 'win32' ? 'javac.exe' : 'javac';
  const found = new Set();
  const add = (p) => { if (p && fs.existsSync(p)) found.add(p); };

  add(customJava || process.env.TECHX_JAVA);
  if (process.env.JAVA_HOME) add(path.join(process.env.JAVA_HOME, 'bin', exe));
  add(findExecutable('javac'));

  const standardDirs = [
    '/usr/lib/jvm',
    '/opt/homebrew/opt/openjdk',
    '/Library/Java/JavaVirtualMachines',
    'C:\\Program Files\\Java',
    'C:\\Program Files\\Eclipse Adoptium',
    'C:\\Program Files\\Microsoft',
    'C:\\Program Files\\Amazon Corretto',
    'C:\\Program Files (x86)\\Java',
    toolsDir(home),
  ];
  for (const dir of standardDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir)) {
        add(path.join(dir, entry, 'bin', exe));
        add(path.join(dir, entry, 'Contents', 'Home', 'bin', exe)); // macOS .jdk bundles
      }
    } catch {
      // ignore
    }
  }
  return [...found];
}

export async function probeJavac(javacPath, timeoutMs = 10000) {
  let real;
  try { real = fs.realpathSync(javacPath); } catch { real = javacPath; }
  // The java of the JDK that a javac symlink points at, else the one beside javacPath (shims).
  // No java from elsewhere: it may be another version than this javac
  const runtimePath = [real, javacPath]
    .map((p) => path.join(path.dirname(p), process.platform === 'win32' ? 'java.exe' : 'java'))
    .find((p) => fs.existsSync(p));
  if (!runtimePath) {
    return { available: false, binaryPath: javacPath, runtimePath: null, version: null, major: null, vendor: null, tier: 'unsupported', warnings: [], id: null, error: `No java runtime next to ${javacPath}. ${POLICY.java.installHint}` };
  }
  try {
    const { stdout, stderr } = await execFileAsync(javacPath, ['-version'], { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true });
    const output = (stdout || stderr || '').trim();
    const match = output.match(/javac\s+([\d._]+)/i);
    const version = match ? match[1] : output.split('\n')[0] || 'detected';
    const major = majorOf(version);
    const { tier, warnings } = classifyCompiler('java', major);
    return {
      available: tier !== 'unsupported',
      binaryPath: javacPath,
      runtimePath,
      version,
      major,
      vendor: /oracle/i.test(output) ? 'Oracle' : /corretto/i.test(output) ? 'Amazon Corretto' : /temurin/i.test(output) ? 'Eclipse Temurin' : 'OpenJDK',
      tier,
      warnings,
      id: `java ${version}`,
      error: tier === 'unsupported' ? `${warnings[0]} ${POLICY.java.installHint}` : null,
    };
  } catch (err) {
    return { available: false, binaryPath: javacPath, runtimePath, version: null, major: null, vendor: null, tier: 'unsupported', warnings: [], id: null, error: `Failed to execute javac: ${err.message}` };
  }
}

/** Uses the override (TECHX_JAVA) if it works, else the best JDK found (tested > untested, newest first). */
async function probeJava(customJava) {
  const override = customJava || process.env.TECHX_JAVA;
  if (override && fs.existsSync(override)) {
    const pinned = await probeJavac(override);
    if (pinned.available) return pinned;
  }
  const probes = await Promise.all(collectJavacPaths(customJava).map((p) => probeJavac(p)));
  if (probes.length === 0) {
    return { available: false, binaryPath: null, runtimePath: null, version: null, major: null, vendor: null, tier: 'unsupported', warnings: [], id: null, error: `Java compiler (javac) not found in PATH or JAVA_HOME. ${POLICY.java.installHint}` };
  }
  return probes.sort((x, y) => better(y, x))[0];
}

/** Reads flavor + version. gcc: -dumpfullversion (reliable on MinGW/distro builds); clang: --version. */
async function probeCppBinary(cppPath) {
  let output = '';
  try {
    const r = await execFileAsync(cppPath, ['--version'], { timeout: 5000 });
    output = `${r.stdout || ''}${r.stderr || ''}`.trim();
  } catch {
    // cl.exe and friends reject --version
    return { binaryPath: cppPath, flavor: 'msvc', version: null, major: null };
  }
  if (/apple clang/i.test(output)) {
    const v = output.match(/clang version\s+([\d.]+)/i)?.[1] ?? null;
    return { binaryPath: cppPath, flavor: 'appleClang', version: v, major: majorOf(v) };
  }
  if (/clang/i.test(output)) {
    const v = output.match(/clang version\s+([\d.]+)/i)?.[1] ?? null;
    return { binaryPath: cppPath, flavor: 'clang', version: v, major: majorOf(v) };
  }
  if (/gcc|g\+\+|free software foundation/i.test(output)) {
    let v = null;
    for (const flag of ['-dumpfullversion', '-dumpversion']) {
      try {
        v = (await execFileAsync(cppPath, [flag], { timeout: 5000 })).stdout.trim() || null;
      } catch {
        v = null;
      }
      if (v) break;
    }
    return { binaryPath: cppPath, flavor: 'gcc', version: v, major: majorOf(v) };
  }
  return { binaryPath: cppPath, flavor: 'unknown', version: output.split('\n')[0] || null, major: null };
}

// Uses the standard library the way student code does. A compiler whose headers/libs are
// missing or mismatched (e.g. clang without a matching libstdc++) fails here and is skipped.
const PROBE_SOURCE = `#include <iostream>
#include <vector>
#include <string>
int main(){ std::vector<std::string> v{"ok"}; std::cout << v[0]; return 0; }
`;

/**
 * Highest standard in the policy list that compiles AND runs a real program on this compiler.
 * Async: a cold g++ takes seconds, and the runner must keep answering (and timing student runs) meanwhile.
 */
async function negotiateStandard(cppPath, customFlags) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'techx-probe-'));
  const testFile = path.join(tempDir, 'probe.cpp');
  const outFile = path.join(tempDir, process.platform === 'win32' ? 'probe.exe' : 'probe');
  fs.writeFileSync(testFile, PROBE_SOURCE);
  try {
    for (const std of customFlags ? [customFlags] : POLICY.cpp.standards) {
      try {
        await execFileAsync(cppPath, [...std.split(/\s+/).filter(Boolean), testFile, '-o', outFile], { timeout: 15000, windowsHide: true });
        if ((await execFileAsync(outFile, [], { timeout: 5000, windowsHide: true })).stdout === 'ok') return std;
      } catch {
        // try next standard
      }
    }
    return null;
  } finally {
    fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}

// Within the same tier prefer the platform's native toolchain over a higher version number of
// another family (a newer clang is not "better" than the system g++ on Linux).
const FAMILY_ORDER = process.platform === 'darwin'
  ? ['appleClang', 'clang', 'gcc']
  : ['gcc', 'clang', 'appleClang'];
const familyRank = (flavor) => FAMILY_ORDER.length - Math.max(0, FAMILY_ORDER.indexOf(flavor));
const cppOrder = (a, b) =>
  TIER_RANK[b.tier] - TIER_RANK[a.tier] ||
  familyRank(b.flavor) - familyRank(a.flavor) ||
  (b.major ?? 0) - (a.major ?? 0);

/** Names to search for on PATH: unversioned first, then every tested major, newest first. */
export function cppBinaryNames() {
  const versioned = (name, { tested }) => [...tested].reverse().map((n) => `${name}-${n}`);
  return ['g++', 'clang++', 'c++', ...versioned('g++', POLICY.cpp.gcc), ...versioned('clang++', POLICY.cpp.clang), 'x86_64-w64-mingw32-g++'];
}

/** Probes every C++ compiler found; the best one that really builds and runs a program wins. */
async function probeCpp(customCpp, customFlags) {
  const override = customCpp || process.env.TECHX_CXX || process.env.CXX;
  const seen = new Set();
  const paths = [];
  const add = (p, pinned = false) => {
    let real;
    try { real = fs.realpathSync(p); } catch { real = p; }
    if (seen.has(real)) return;
    seen.add(real);
    paths.push({ p, pinned });
  };
  if (override && fs.existsSync(override)) add(override, true);
  for (const name of cppBinaryNames()) {
    const found = findExecutable(name);
    if (found) add(found);
  }
  for (const p of toolsCxxPaths()) add(p);

  if (paths.length === 0) {
    return { available: false, binaryPath: null, flavor: null, version: null, major: null, standard: null, tier: 'unsupported', warnings: [], id: null, error: `C++ compiler (g++ or clang++) not found in PATH. ${POLICY.cpp.installHint}` };
  }

  const probes = [];
  for (const { p, pinned } of paths) {
    const info = await probeCppBinary(p);
    const { tier, warnings } = classifyCompiler(info.flavor, info.major);
    probes.push({ ...info, tier, warnings, pinned });
  }
  probes.sort((x, y) => Number(y.pinned) - Number(x.pinned) || cppOrder(x, y));

  const usable = probes.filter((c) => c.tier !== 'unsupported');
  if (usable.length === 0) {
    const first = probes[0];
    return { available: false, ...first, standard: null, id: null, error: `${first.warnings[0]} ${POLICY.cpp.installHint}` };
  }
  for (const c of usable) {
    const standard = await negotiateStandard(c.binaryPath, customFlags);
    if (standard) {
      return { available: true, ...c, standard, id: `${c.flavor} ${c.version} ${standard}`, error: null };
    }
  }
  return { available: false, ...usable[0], standard: null, id: null, error: `No installed C++ compiler could build and run a test program with ${POLICY.cpp.standards.join(' / ')}. ${POLICY.cpp.installHint}` };
}

/**
 * Discovers available compilers on the host system.
 */
export async function detectCompilers(options = {}) {
  const [java, cpp] = await Promise.all([
    probeJava(options.customJava),
    probeCpp(options.customCpp, options.customFlags)
  ]);

  return {
    platform: process.platform,
    arch: process.arch,
    compilers: {
      java,
      cpp
    }
  };
}

// Allow direct CLI invocation: node compiler-discovery.mjs
if (process.argv[1] && process.argv[1].endsWith('compiler-discovery.mjs')) {
  detectCompilers().then((res) => {
    console.log(JSON.stringify(res, null, 2));
  });
}
