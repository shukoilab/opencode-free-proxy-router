# [1.2.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.1.1...v1.2.0) (2026-12-10)


### Features

* **proxy:** expand {timestamp} in httpProxy to a unique per-attempt value ([fb1875c](https://github.com/shukoilab/opencode-free-proxy-router/commit/fb1875cf03963cefe6a825253cc54704ecf834be))

## [1.1.1](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.1.0...v1.1.1) (2026-12-09)


### Bug Fixes

* **retry:** stop re-forcing proxy requests once the limit lock is held ([612fffb](https://github.com/shukoilab/opencode-free-proxy-router/commit/612fffbb44623e47145ea452331cb6140003ae2c))

# [1.1.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.0.0...v1.1.0) (2026-12-08)


### Features

* use proxy only while rate-limited, via a persisted lock ([2041dcb](https://github.com/shukoilab/opencode-free-proxy-router/commit/2041dcb23ff3c15b425c6fa739725f10da18b1fe))

# 1.0.0 (2026-12-08)


### Features

* route *-free models through a rotating HTTP proxy with auto-retry ([5bc3a16](https://github.com/shukoilab/opencode-free-proxy-router/commit/5bc3a16e0c6928cd0b9ca16391ea45d70f245364))
