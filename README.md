# Pulse Board (Exact 3)

Comparison engineering sprint & incident board built on **`disposabl-exact-3` (Exact 3)** — identical features and UI to [`pulse-board-exact2`](https://github.com/disposabl-dev/pulse-board-exact2), benchmarked across Web, iOS, macOS, Android, Linux, and Ed25519 OTA.

## Run
```sh
cd app
exact check web --strict && exact check ios --strict && exact check macos --strict && exact check android --strict && exact check linux --strict
exact test
exact verify
exact build web --release --profile direct
exact build macos
exact build android --profile app-drop
bun ../scripts/exact3-ota.mjs --app . --target ios-arm64
```

## License
MIT
