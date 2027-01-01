// `techx-runner --install`: start the runner on demand for the current user, without admin rights,
// and stop it after 15 idle minutes so it uses no memory while unused.
//   Windows: a techx-runner:// link handler; the web app opens the link when the runner is not running.
//   Linux:   a systemd user socket; systemd starts the runner on the first connection.
//   macOS:   a LaunchAgent that keeps it running from login (Node cannot adopt launchd sockets, so
//            it cannot start on demand; it skips the idle exit instead of staying down).
// Re-run --install after moving Node (nvm, reinstall): the entries store absolute paths.
// The entries point at a copy in ~/.techx-runner, so `npx techx-runner --install` works without a global
// install (which needs root on Linux/macOS system Node) and keeps working after npm cleans its npx cache.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT } from './techx-runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'cli.mjs');
// The entries of package.json `files` that end in .mjs or .json, so a new module listed by name is copied too.
// Any other entry (a folder, a glob like lib/*, a .cjs file) is dropped
const FILES = [
  ...JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8')).files.filter((f) => /\.(mjs|json)$/.test(f)),
  'package.json',
];
const homeDir = () => path.join(os.homedir(), '.techx-runner');
const NODE = process.execPath;
const IDLE_MINUTES = 15;
const WINDOWS_KEY = 'HKCU\\Software\\Classes\\techx-runner';
const LAUNCHD_LABEL = 'in.techx.runner';

const run = (command, args) => execFileSync(command, args, { stdio: 'pipe', windowsHide: true });

/** conhost --headless gives node a hidden console, so no window flashes up. */
export function windowsCommand(node = NODE, cli = CLI) {
  const conhost = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
  return `"${conhost}" --headless "${node}" "${cli}" --idle-exit ${IDLE_MINUTES}`;
}

/** Background services start with a bare PATH, so keep the one javac/g++ were found with. */
export function systemdUnits(node = NODE, cli = CLI, env = process.env) {
  const esc = (s) => String(s).replace(/%/g, '%%');
  return {
    'techx-runner.socket': [
      '[Unit]', 'Description=TechX runner socket', '',
      '[Socket]', `ListenStream=127.0.0.1:${DEFAULT_PORT}`, '',
      '[Install]', 'WantedBy=sockets.target', '',
    ].join('\n'),
    'techx-runner.service': [
      '[Unit]', 'Description=TechX local Java/C++ runner', '',
      '[Service]',
      `ExecStart="${esc(node)}" "${esc(cli)}" --idle-exit ${IDLE_MINUTES}`,
      `Environment="PATH=${esc(env.PATH ?? '')}"`,
      ...(env.JAVA_HOME ? [`Environment="JAVA_HOME=${esc(env.JAVA_HOME)}"`] : []),
      '',
    ].join('\n'),
  };
}

export function launchdPlist(node = NODE, cli = CLI, env = process.env) {
  const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const vars = { PATH: env.PATH ?? '', ...(env.JAVA_HOME ? { JAVA_HOME: env.JAVA_HOME } : {}) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(cli)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(vars).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
</dict>
</plist>
`;
}

/** Copies the runner to a fixed folder and returns its cli.mjs; running from that folder already copies nothing. */
export function copyToHome(from = HERE, to = homeDir()) {
  fs.mkdirSync(to, { recursive: true });
  if (path.resolve(from) !== path.resolve(to)) {
    for (const f of FILES) fs.copyFileSync(path.join(from, f), path.join(to, f));
  }
  return path.join(to, 'cli.mjs');
}

const systemdDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
const plistFile = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
const launchdDomain = () => `gui/${process.getuid()}`;

export function install() {
  const cli = copyToHome();
  switch (process.platform) {
    case 'win32':
      run('reg', ['add', WINDOWS_KEY, '/ve', '/d', 'URL:TechX Runner', '/f']);
      run('reg', ['add', WINDOWS_KEY, '/v', 'URL Protocol', '/d', '', '/f']);
      run('reg', ['add', `${WINDOWS_KEY}\\shell\\open\\command`, '/ve', '/d', windowsCommand(NODE, cli), '/f']);
      return 'Installed. TechX now starts the runner when you open a problem. When the browser asks to open "techx-runner", tick "Always allow".';
    case 'linux': {
      fs.mkdirSync(systemdDir(), { recursive: true });
      for (const [name, text] of Object.entries(systemdUnits(NODE, cli))) fs.writeFileSync(path.join(systemdDir(), name), text);
      try {
        run('systemctl', ['--user', 'daemon-reload']);
        run('systemctl', ['--user', 'enable', '--now', 'techx-runner.socket']);
      } catch (err) {
        throw new Error(`systemd user services are not available (${err.message.split('\n')[0]}). Run techx-runner in a terminal instead.`);
      }
      return 'Installed. The runner starts by itself when TechX connects and stops after 15 idle minutes.';
    }
    case 'darwin':
      fs.mkdirSync(path.dirname(plistFile()), { recursive: true });
      fs.writeFileSync(plistFile(), launchdPlist(NODE, cli));
      try { run('launchctl', ['bootout', launchdDomain(), plistFile()]); } catch { /* was not loaded */ }
      run('launchctl', ['bootstrap', launchdDomain(), plistFile()]);
      return 'Installed. The runner starts when you log in and keeps running in the background.';
    default:
      throw new Error(`--install is not supported on ${process.platform}. Run techx-runner in a terminal instead.`);
  }
}

/** PID of the process LISTENING on 127.0.0.1:<port> in `netstat -ano` output, or null. */
export function listeningPid(netstat, port) {
  for (const line of netstat.split(/\r?\n/)) {
    const [proto, local, , state, pid] = line.trim().split(/\s+/);
    if (proto === 'TCP' && local === `127.0.0.1:${port}` && state === 'LISTENING') return Number(pid);
  }
  return null;
}

/** Another app on the same port can have a /health with a version too; only ours also lists compilers. */
export function isRunnerHealth(body) {
  return Boolean(body?.version && body.compilers);
}

/** Windows has no service manager here: stop a running runner by its port, after /health proves it is ours. */
async function stopWindowsRunner() {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
    if (!isRunnerHealth(await health.json())) return;
  } catch {
    return; // nothing running, or not a TechX runner: leave it alone
  }
  const pid = listeningPid(run('netstat', ['-ano', '-p', 'TCP']).toString(), port);
  if (pid) run('taskkill', ['/pid', String(pid), '/T', '/F']);
}

/** `npm install -g techx-runner` puts a second copy on PATH that --install never made; remove it too. */
function removeGlobalInstall() {
  // shell: npm is npm.cmd on Windows; the arguments are fixed strings
  const npm = (args) => execFileSync('npm', args, { stdio: 'pipe', shell: true, windowsHide: true }).toString().trim();
  const root = npm(['root', '-g']);
  if (!fs.existsSync(path.join(root, 'techx-runner'))) return null;
  try {
    npm(['uninstall', '-g', 'techx-runner']);
    return 'Removed the global npm install.';
  } catch {
    return 'A global npm install is still there. Remove it with: npm uninstall -g techx-runner';
  }
}

export async function uninstall() {
  const quietly = (fn) => { try { fn(); } catch { /* already gone */ } };
  const notes = [];
  switch (process.platform) {
    case 'win32':
      quietly(() => run('reg', ['delete', WINDOWS_KEY, '/f']));
      try { await stopWindowsRunner(); } catch (err) { notes.push(`Could not stop the running runner (${err.message.split('\n')[0]}). Restart the computer to stop it.`); }
      break;
    case 'linux':
      quietly(() => run('systemctl', ['--user', 'disable', '--now', 'techx-runner.socket', 'techx-runner.service']));
      for (const name of Object.keys(systemdUnits())) fs.rmSync(path.join(systemdDir(), name), { force: true });
      quietly(() => run('systemctl', ['--user', 'daemon-reload']));
      break;
    case 'darwin':
      quietly(() => run('launchctl', ['bootout', launchdDomain(), plistFile()]));
      fs.rmSync(plistFile(), { force: true });
      break;
    default:
      throw new Error(`--uninstall is not supported on ${process.platform}.`);
  }
  try {
    fs.rmSync(homeDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    notes.push(`Could not delete ${homeDir()} (${err.code || err.message}). Delete that folder by hand.`);
  }
  try {
    const global = removeGlobalInstall();
    if (global) notes.push(global);
  } catch { /* npm not on PATH: npx was not used either, so nothing global to remove */ }
  return ['Uninstalled. The runner is stopped and no longer starts by itself.', ...notes].join('\n');
}
