# Security policy

techx-runner executes code on the machine it runs on, so security reports are taken seriously.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting:
https://github.com/Shilbhushan-Khanderao/techx-runner/security/advisories/new

Include the version (`techx-runner --version`), your OS, and steps to reproduce. Of particular interest: any way for a web page that is not on the allow-list to reach `/run` or `/judge`, a Host/Origin check bypass, or a way to escape the loopback bind.

You can expect an acknowledgement within a few days. Only the latest published version is supported.

## Scope

The runner is not a sandbox: submitted code runs with the privileges of the user who started the runner. That is by design (the user is running their own code). See the security model in the README.
