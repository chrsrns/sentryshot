### Index

- [Development Environment](#development-environment)
- [Test Stream](#test-stream)
- [Program Map](#program-map)
- [The Plugin System](#the-plugin-system)

<br>

## Development Environment

Use this command to run the full CI suite after setting up your environment

    ./misc/make.sh ci-fix



### Nix shell

Use a [nix shell](https://nix.dev/tutorials/first-steps/ad-hoc-shell-environments) with all the build tools installed. Will use 5GB disk space. [Install Nix](https://nixos.org/download#download-nix)

    ./misc/utils.sh dev-env-nix


### Docker

Enter a nix shell packaged inside a OCI image. This is the same image that the CI pipeline uses.

	./misc/utils.sh dev-env-docker 

### Manual

You can install everything manually instead. Most things don't require a very specific version, but they may not exist in your package manager.

* [rust 1.65+](https://www.rust-lang.org/tools/install)
* [node 18+](https://nodejs.org)
* [libavutil+libavcodec](https://ffmpeg.org)
* [libtensorflowlite_c](https://www.tensorflow.org/lite/guide/build_cmake#build_tensorflow_lite_c_library)
* [libedgetpu](https://github.com/google-coral/libedgetpu)
* [shellcheck](https://www.shellcheck.net)
* pkg-config

<br>

## Test Stream

```
docker run -it --network=host codeberg.org/sentryshot/test-stream:v0.1.0
ffplay -rtsp_transport tcp rtsp://127.0.0.1:8554/1
```

<br>

## Program Map

```
TODO:
```



<br>

## The Plugin System

Each plugin is a `cdylib` shared library. Enabled plugins are loaded at runtime with [libloading](https://github.com/nagisa/rust_libloading), unloading or reloading is not supported.

https://github.com/luojia65/plugin-system-example

### Plugin ABI

The loader looks up plugins by file name in `plugin_dir`: `libsentryshot_<name>.so`, falling back to `lib<name>.so` (the short name is used during development).

Exported symbols:

| symbol | required | signature |
|--------|----------|-----------|
| `version` | yes | `extern "C" fn() -> *const c_char` — must return the core version string exactly or loading fails |
| `load` | yes | `extern "Rust" fn(&dyn Application) -> Arc<dyn Plugin>` — called once at startup |
| `pre_load` | no | `extern "Rust" fn() -> Box<dyn PreLoadPlugin>` — runs before `load` with no `Application` handle; registers the auth constructor (`set_new_auth`, only one auth plugin may be enabled) and extra log sources (`add_log_source`) |

Notes:

- The plugins use `extern "Rust"` trait objects, so there is no stable ABI — a plugin must be compiled with the same Rust toolchain and workspace dependencies as the core binary.
- Shared libraries are deliberately leaked (`Box::leak`) and stay mapped until the process exits.

### Tokio limitations

Tokio stores internal state in a global variable that isn't shared across shared libraries. Calling Tokio functions from a plugin must be done using a injected runtime handle, `self.rt_handle.spawn()` or by adding `let _enter = self.rt_handle.enter()` just before the function.
## Frontend toolchain

Two coexisting stacks during migration:

- **Vanilla** (`web/assets/scripts/`): plain ES modules, jest tests (`npm test`).
- **Svelte lane** (`web/src/`): Svelte 5 + TypeScript strict, built by vite 7
  into `web/assets/dist/` as single-file per-page ES bundles (stable names,
  no hashing — rust-embed embeds them like any other asset).

Commands (node >= 22 required):

```bash
npm run build         # vite build → web/assets/dist/
npm run test-svelte   # vitest
npm run svelte-check  # strict typecheck
```

Settings page is fully migrated: `web/templates/settings.tpl` loads only
`assets/dist/settings.js`. The vanilla `web/assets/scripts/settings.js` is
deleted and the plugin `edit_assets` splice ABI
(`/* SETTINGS_LAST_MONITOR_FIELD */`) is gone — plugins contribute monitor
sections through the typed `registerMonitorSection` API in
`web/src/lib/pluginapi.ts` (in-repo examples: `web/src/plugins/`).
Out-of-tree plugins relying on the splice ABI must port.

Chrome (sidebar/topbar/options menu) is a svelte app mounted on every page
from `assets/dist/chrome.js` — the server templates render only `#content`
and the ui-data bootstrap; the chrome shell adopts the content subtree at
boot. Vanilla pages (live, recordings) register their options-menu items
through the `window.chromeOptions` bridge in
`web/assets/scripts/components/optionsMenu.js`; plugins contribute ui_data
keys through the `Plugin::ui_data` trait method (collisions with templater
builtin keys fail closed at boot).

`make run`/`build`/`ci` run the vite build before cargo automatically and
fail closed if `web/assets/dist/settings.js`, `web/assets/dist/chrome.js`,
or `web/assets/dist/logs.js` is missing afterwards. The
local toolbox flow (`cargo build` bypassing make) does not — run
`npm run build` standalone in that loop. rust-embed embeds assets at
compile time via `include_bytes!` and only dep-tracks files that existed
at the last compile: newly added dist files require touching a rust file
(or `cargo build` after the vite output already exists) to be picked up.
