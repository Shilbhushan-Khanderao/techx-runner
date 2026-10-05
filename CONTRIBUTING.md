# Contributing

Issues and pull requests are welcome.

- Node 18+; the package has zero runtime dependencies and should stay that way. Memory use matters: weigh RAM before adding anything to the server path.
- Windows is the primary platform (paths with spaces, `taskkill /T`, CRLF output). Please keep it working.
- `npm install && npm test` must pass. Tests that need a compiler need a JDK and g++/clang++ on PATH.
- Supported compiler versions live in `compiler-support.json`; see the README for how to extend them.
- Report security issues privately, see SECURITY.md.
