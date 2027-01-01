#!/usr/bin/env node
// TechX local runner: compiles and runs Java/C++ for the TechX web app, on 127.0.0.1 only.
//
//   techx-runner                  start in this terminal
//   techx-runner --install        start by itself from now on (no terminal needed), current user only
//   techx-runner --uninstall      undo --install
//   techx-runner --idle-exit 15   exit after 15 minutes without requests (used by --install)
//   techx-runner --version
//   techx-runner --help

// Checked before importing anything newer, so an old Node prints a clear message instead of a syntax error
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 18) {
  console.error(`TechX runner needs Node.js 18 or newer; this is ${process.version}. Install the LTS from https://nodejs.org and try again.`);
  process.exit(1);
}

const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const valueOf = (name) => args[args.indexOf(name) + 1];

const USAGE = `Usage:
  techx-runner                  start in this terminal
  techx-runner --install        start by itself from now on (no terminal needed), current user only
  techx-runner --uninstall      undo --install
  techx-runner --idle-exit 15   exit after 15 minutes without requests (used by --install)
  techx-runner --version
  techx-runner --help`;
const KNOWN = ['--install', '--uninstall', '--idle-exit', '--version', '-v', '--help', '-h'];
// Bare words too ("techx-runner help" must not start a server); the value after --idle-exit is fine
const unknown = args.find((a, i) => !KNOWN.includes(a) && args[i - 1] !== '--idle-exit');
if (unknown) {
  console.error(`Unknown option: ${unknown}\n${USAGE}`);
  process.exit(1);
}
if (has('--help') || has('-h')) {
  console.log(USAGE);
  process.exit(0);
}

if (has('--install') || has('--uninstall')) {
  const { install, uninstall } = await import('./install.mjs');
  try {
    console.log(has('--install') ? install() : await uninstall());
    process.exit(0);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

const { startServer, getCompilers, RUNNER_VERSION, DEFAULT_PORT } = await import('./techx-runner.mjs');
if (has('--version') || has('-v')) {
  console.log(RUNNER_VERSION);
  process.exit(0);
}

const port = Number(process.env.PORT) || DEFAULT_PORT;
const idleMinutes = has('--idle-exit') ? Number(valueOf('--idle-exit')) || 15 : 0;
// systemd socket activation passes the already-listening socket as fd 3
const fd = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid ? 3 : undefined;

let server;
try {
  server = await startServer(port, { fd, idleExitMs: idleMinutes * 60_000 });
} catch (err) {
  if (err.code === 'EADDRINUSE') {
    console.log(`Port ${port} is already in use: the TechX runner is probably already running.`);
    process.exit(0);
  }
  throw err;
}
server.on('idle', () => process.exit(0));

console.log(`TechX runner ${RUNNER_VERSION} on http://127.0.0.1:${port}`);
const compilers = await getCompilers();
console.log(`Java: ${compilers.java.available ? `${compilers.java.version} (${compilers.java.binaryPath})` : compilers.java.error}`);
console.log(`C++ : ${compilers.cpp.available ? `${compilers.cpp.id} (${compilers.cpp.binaryPath})` : compilers.cpp.error}`);
if (!idleMinutes) {
  console.log('\nKeep this window open while solving problems, or run `techx-runner --install` once so it starts by itself.');
}
