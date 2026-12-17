## [1.10.1](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.10.0...v1.10.1) (2026-12-17)


### Bug Fixes

* **relay:** fall back when proxy retry budget is exhausted ([b9d5ecd](https://github.com/shukoilab/opencode-free-proxy-router/commit/b9d5ecde43813986883b25b15dc2c2bd4fd6cb8f))

# [1.10.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.9.0...v1.10.0) (2026-12-14)


### Bug Fixes

* **relay:** hunt a single rotating proxy URL before the fallback ([53973cf](https://github.com/shukoilab/opencode-free-proxy-router/commit/53973cfd3224645fec8ac7fb008c9c32c16ae015))


### Features

* **commands:** run the fpr commands inside the plugin, with no model turn ([5ec0b7f](https://github.com/shukoilab/opencode-free-proxy-router/commit/5ec0b7fd6c1a53c0f4976ad3df76ca37b3c55a84))

# [1.9.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.8.0...v1.9.0) (2026-12-13)


### Features

* **proxy:** always-on routing for free models ([9c02c3f](https://github.com/shukoilab/opencode-free-proxy-router/commit/9c02c3fddc9b8583b70dfb8696086e0dfe75be29))

# [1.8.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.7.1...v1.8.0) (2026-12-11)


### Features

* **fallback:** adapt reasoning fields to the selected fallback model ([4b27e08](https://github.com/shukoilab/opencode-free-proxy-router/commit/4b27e08faca3c73e8fc2634a8ff6e520156c6051))

## [1.7.1](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.7.0...v1.7.1) (2026-12-11)


### Bug Fixes

* **lock:** record a 30s fallback cooldown for bare 429s ([7294e4d](https://github.com/shukoilab/opencode-free-proxy-router/commit/7294e4d010243f05209942da35d9200d2ba25bf1))

# [1.7.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.6.2...v1.7.0) (2026-12-11)


### Features

* **commands:** add /fpr-* opencode slash commands ([23a50d9](https://github.com/shukoilab/opencode-free-proxy-router/commit/23a50d939893fbbc325f4bb21388a73edb94c787))

## [1.6.2](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.6.1...v1.6.2) (2026-12-11)


### Bug Fixes

* **lock:** stop a guessed fallback cooldown from blocking Continue ([070b7ae](https://github.com/shukoilab/opencode-free-proxy-router/commit/070b7ae8e83656a43d668c96ff8d6c88bbbaa8f3))

## [1.6.1](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.6.0...v1.6.1) (2026-12-11)


### Bug Fixes

* **relay:** log the selected fallback model ([cb55e34](https://github.com/shukoilab/opencode-free-proxy-router/commit/cb55e3424f350b65086c78831459058756af1da6))

# [1.6.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.5.0...v1.6.0) (2026-12-11)


### Features

* **ranker:** auto-select a fallback model at or above the original rank ([0a14981](https://github.com/shukoilab/opencode-free-proxy-router/commit/0a14981b22b4aa3dca86a441e9a99a4de826306c))

# [1.5.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.4.0...v1.5.0) (2026-12-11)


### Features

* **lock:** persist proxy cursor and fallback cooldown across turns ([1d6a23f](https://github.com/shukoilab/opencode-free-proxy-router/commit/1d6a23f32709a682a11933c133aff6d2ac0e4898))

# [1.4.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.3.0...v1.4.0) (2026-12-11)


### Features

* add proxy-pool hunting and stale free-limit cleanup ([662b33a](https://github.com/shukoilab/opencode-free-proxy-router/commit/662b33af7fed63e0bba320dc5ad9573ac2b32fc1))

# [1.3.0](https://github.com/shukoilab/opencode-free-proxy-router/compare/v1.2.0...v1.3.0) (2026-12-11)


### Features

* **relay:** fall back to a configured provider when the free tier is exhausted ([b3463a3](https://github.com/shukoilab/opencode-free-proxy-router/commit/b3463a3919d3d3b8dd8ab5edab67d465ee113a8b))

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
