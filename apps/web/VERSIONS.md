# Tool versions

~~~text
$ node --version
v26.14.0
$ pnpm --version
11.10.0
$ pnpm exec next --version
Next.js v16.5.0
$ pnpm exec tsc --version
Version 7.0.2
$ pnpm exec playwright --version
Version 1.65.2
$ forge --version
forge Version: 1.7.1
Commit SHA: 4072e48705af9d93e3c0f6e29e93b5e9a40caed8
Build Timestamp: 2026-05-08T07:54:31.470926000Z (1778226871)
Build Profile: dist
$ anvil --version
anvil Version: 1.7.1
Commit SHA: 4072e48705af9d93e3c0f6e29e93b5e9a40caed8
Build Timestamp: 2026-05-08T07:54:31.470926000Z (1778226871)
Build Profile: dist
~~~

~~~text
$ node -p 'require("axe-core").version'
4.14.1
~~~

~~~text
$ node node_modules/@playwright/test/cli.js --version
Version 1.65.2
~~~

~~~text
$ firefox --version
Mozilla Firefox 159.0
$ xvfb-run -a /ms-playwright/webkit-2388/pw_run.sh --version
WebKitGTK 2.55.0 (unknown)
~~~

Gitleaks 8.30.1 (`gitleaks version`).

~~~text
$ pnpm exec vitest --version
vitest/5.1.2 darwin-arm64 node-v26.14.0
$ pnpm exec stryker --version
10.1.1
$ node -p "require('./node_modules/@stryker-mutator/vitest-runner/package.json').version"
10.1.1
~~~

macOS arm64. The WebKit launcher stayed open for 10 seconds with empty stdout and stderr when run with `--version`.

~~~text
$ pnpm exec playwright install --dry-run webkit | sed -n '1p'
WebKit 27.2 (playwright webkit v2388)
$ node --input-type=module -e 'import { webkit } from "playwright"; const browser = await webkit.launch(); console.log("Runtime version:", browser.version()); await browser.close()'
Runtime version: 27.2
~~~

```text
$ ruby --version
ruby 2.6.10p210 (2022-04-12 revision 67958) [universal.arm64e-darwin25]
```
