// `techx-runner --install`: start the runner on demand for the current user, without admin rights,
// and stop it after 15 idle minutes so it uses no memory while unused.
//   Windows: a techx-runner:// link handler; the web app opens the link when the runner is not running.
//   Linux:   a systemd user socket; systemd starts the runner on the first connection.
//   macOS:   a LaunchAgent that starts it at login (Node cannot adopt launchd sockets); after an
//            idle exit the student runs `techx-runner` again.
// Re-run --install after moving Node (nvm, reinstall): the entries store absolute paths.
// The entries point at a copy in ~/.techx-runner, so `npx techx-runner --install` works without a global
// install (which needs root on Linux/macOS system Node) and keeps working after npm cleans its npx cache.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'cli.mjs');
const FILES = ['cli.mjs', 'install.mjs', 'techx-runner.mjs', 'compiler-discovery.mjs', 'compiler-support.json', 'package.json'];
const homeDir = () => path.join(os.homedir(), '.techx-runner');
const NODE = process.execPath;
const IDLE_MINUTES = 15;
const PORT = 7324;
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
      '[Socket]', `ListenStream=127.0.0.1:${PORT}`, '',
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
    <string>--idle-exit</string>
    <string>${IDLE_MINUTES}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(vars).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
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
      run('reg', ['add', `${WINDOWS_KEY}\\shell\\open\\command`, '/ve', '/d', windowsCommand(), '/f']);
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
      return 'Installed. The runner starts when you log in and stops after 15 idle minutes; run npx techx-runner to start it again.';
    default:
      throw new Error(`--install is not supported on ${process.platform}. Run techx-runner in a terminal instead.`);
  }
}

export function uninstall() {
  const quietly = (fn) => { try { fn(); } catch { /* already gone */ } };
  switch (process.platform) {
    case 'win32':
      quietly(() => run('reg', ['delete', WINDOWS_KEY, '/f']));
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
  quietly(() => fs.rmSync(homeDir(), { recursive: true, force: true }));
  return 'Uninstalled. A runner that is still running stops by itself after 15 idle minutes.';
}
