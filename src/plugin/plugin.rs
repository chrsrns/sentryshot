// SPDX-License-Identifier: GPL-2.0-or-later

pub mod object_detection;
#[cfg(test)]
mod test;
pub mod types;

use async_trait::async_trait;
use common::{
    ArcAuth, ArcLogger, ArcStorage, DynEnvConfig, DynError, EnvPlugin, Event, LogEntry, LogLevel,
    LogSource,
    monitor::{ArcMonitor, ArcMonitorManager, MonitorConfig, MonitorHooks},
};
use libloading::{Library, Symbol};
use sentryshot_util::Frame;
use serde_json::Value;
use std::{
    collections::HashMap,
    ffi::{CStr, c_char},
    path::{Path, PathBuf},
    process,
    sync::Arc,
};
use thiserror::Error;
use tokio::{self, runtime::Handle};
use tokio_util::{sync::CancellationToken, task::task_tracker::TaskTrackerToken};
use types::{Assets, NewAuthFn, Router, Templates};

pub trait PreLoadPlugin {
    fn add_log_source(&self) -> Option<LogSource> {
        None
    }
    fn set_new_auth(&self) -> Option<NewAuthFn> {
        None
    }
}
#[async_trait]
pub trait Plugin {
    fn edit_templates(&self, _templates: &mut Templates) {}
    fn edit_assets(&self, _assets: &mut Assets) {}

    // Key/value contributions to the templater ui_data bootstrap,
    // collected once at construction. Keys must not shadow templater
    // builtins — a collision is a boot-time fail-closed error naming the
    // plugin and key.
    fn ui_data(&self) -> Vec<(String, serde_json::Value)> {
        Vec::new()
    }
    fn route(&self, router: Router) -> Router {
        router
    }

    // The token will be cancelled when the monitor stops/restarts.
    async fn on_monitor_start(&self, _token: CancellationToken, _monitor: ArcMonitor) {}
    fn on_thumb_save(&self, _config: &MonitorConfig, frame: Frame) -> Frame {
        frame
    }
    async fn on_event(&self, _event: Event, _config: MonitorConfig) {}

    fn migrate_monitor(&self, _config: &mut Value) -> Result<(), DynError> {
        Ok(())
    }
}

pub trait Application {
    fn rt_handle(&self) -> Handle;
    fn token(&self) -> CancellationToken;
    fn auth(&self) -> ArcAuth;
    fn monitor_manager(&self) -> ArcMonitorManager;
    fn storage(&self) -> ArcStorage;
    fn task_token(&self) -> TaskTrackerToken;
    fn logger(&self) -> ArcLogger;
    fn env(&self) -> DynEnvConfig;
}

#[derive(Default)]
pub struct PreLoadedPlugins {
    log_sources: Vec<LogSource>,
    new_auth_fn: Option<NewAuthFn>,
    load_fns: Vec<(String, LoadFn)>,
}

impl PreLoadedPlugins {
    /// Names of successfully pre-loaded plugins — the config `[[plugin]]`
    /// names verbatim, which are the identity used to gate FE sections.
    /// Captured before the manager takes ownership and drops them.
    pub fn plugin_names(&self) -> Vec<String> {
        self.load_fns.iter().map(|(name, _)| name.clone()).collect()
    }
}

type LoadFn = fn(app: &dyn Application) -> Arc<dyn Plugin + Send + Sync>;

#[derive(Debug, Error)]
pub enum PreLoadPluginsError {
    #[error("pre load {0}: {1}")]
    PreLoadPlugin(String, PreLoadPluginError),
}

pub fn pre_load_plugins(
    plugin_dir: &Path,
    plugins: &Option<Vec<EnvPlugin>>,
) -> Result<PreLoadedPlugins, PreLoadPluginsError> {
    use PreLoadPluginsError::*;

    let mut pre_loaded_plugins = PreLoadedPlugins::default();

    let Some(plugins) = plugins else {
        return Ok(pre_loaded_plugins);
    };

    let core_version = get_version2();

    for plugin in plugins {
        if !plugin.enable() {
            continue;
        }
        pre_load_plugin(plugin_dir, &mut pre_loaded_plugins, plugin, &core_version)
            .map_err(|e| PreLoadPlugin(plugin.name().to_owned(), e))?;
    }

    Ok(pre_loaded_plugins)
}

#[derive(Debug, Error)]
pub enum PreLoadPluginError {
    #[error(transparent)]
    FindPluginPath(#[from] FindPluginPathError),

    #[error("load library: {0}")]
    LoadLibrary(libloading::Error),

    #[error("check plugin version: {0}")]
    CheckPluginVersion(#[from] CheckPluginVersionError),

    #[error("load symbol: {0}")]
    LoadSymbol(libloading::Error),
}

pub fn pre_load_plugin(
    plugin_dir: &Path,
    pre_loaded_plugins: &mut PreLoadedPlugins,
    plugin: &EnvPlugin,
    core_version: &str,
) -> Result<(), PreLoadPluginError> {
    use PreLoadPluginError::*;
    let plugin_path = find_plugin_path(plugin_dir, plugin.name())?;
    let dylib = unsafe { Library::new(plugin_path).map_err(LoadLibrary)? };
    check_plugin_version(&dylib, core_version).map_err(CheckPluginVersion)?;

    // If pre_load is defined.
    let pre_load = unsafe { dylib.get::<Symbol<fn() -> Box<dyn PreLoadPlugin>>>(b"pre_load") };
    if let Ok(pre_load) = pre_load {
        let plugin = pre_load();

        if let Some(new_auth_fn) = plugin.set_new_auth() {
            if pre_loaded_plugins.new_auth_fn.is_some() {
                eprint!("\n\nERROR: Only a single autentication plugin is allowed.\n\n");
                process::exit(1);
            }
            pre_loaded_plugins.new_auth_fn = Some(new_auth_fn);
        }

        if let Some(source) = plugin.add_log_source() {
            pre_loaded_plugins.log_sources.push(source);
        }
    }

    let load_fn: Symbol<LoadFn> = unsafe { dylib.get(b"load").map_err(LoadSymbol)? };
    pre_loaded_plugins
        .load_fns
        .push((plugin.name().to_owned(), *load_fn));

    // Keep the shared library loaded until the program exits.
    Box::leak(Box::new(dylib));
    Ok(())
}

#[derive(Debug, Error)]
pub enum FindPluginPathError {
    #[error("invalid plugin name: '{0}'")]
    InvalidName(String),

    #[cfg(debug_assertions)]
    #[error(
        "plugin not found: {0} \n\npoint plugin_dir in sentryshot.yaml to generated ./plugin_dir symlink"
    )]
    NotFound(PathBuf),

    #[cfg(not(debug_assertions))]
    #[error("plugin not found: {0}")]
    NotFound(PathBuf),
}

pub fn find_plugin_path(
    plugin_dir: &Path,
    plugin_name: &str,
) -> Result<PathBuf, FindPluginPathError> {
    // The name is interpolated into the .so filename — restrict the
    // charset so it can never escape plugin_dir. The error echoes the
    // name sanitized so control chars can't corrupt the log sink.
    fn is_allowed(c: char) -> bool {
        c.is_ascii_alphanumeric() || c == '_' || c == '-'
    }
    if plugin_name.is_empty() || !plugin_name.chars().all(is_allowed) {
        let sanitized: String = plugin_name
            .chars()
            .map(|c| if is_allowed(c) { c } else { '?' })
            .collect();
        return Err(FindPluginPathError::InvalidName(sanitized));
    }

    // The short name is used during development.
    let long = plugin_dir.join(format!("libsentryshot_{plugin_name}.so"));
    let short = plugin_dir.join(format!("lib{plugin_name}.so"));
    if long.exists() {
        Ok(long)
    } else if short.exists() {
        Ok(short)
    } else {
        Err(FindPluginPathError::NotFound(long))
    }
}

#[derive(Debug, Error)]
pub enum CheckPluginVersionError {
    #[error("load 'version' symbol: {0}")]
    LoadVersionSymbol(libloading::Error),

    #[error("version missmatch expected='{0}' got='{1}'")]
    VersionMismatch(String, String),
}

pub fn check_plugin_version(
    dylib: &Library,
    expected_version: &str,
) -> Result<(), CheckPluginVersionError> {
    use CheckPluginVersionError::*;
    unsafe {
        let version_fn: Symbol<fn() -> *const c_char> =
            dylib.get(b"version").map_err(LoadVersionSymbol)?;
        let version = CStr::from_ptr(version_fn()).to_string_lossy().to_string();
        if version != expected_version {
            return Err(VersionMismatch(expected_version.to_owned(), version));
        }
    }
    Ok(())
}

impl PreLoadedPlugins {
    #[must_use]
    pub fn log_sources(&self) -> &[LogSource] {
        &self.log_sources
    }

    #[cfg(test)]
    fn load_fns_count(&self) -> usize {
        self.load_fns.len()
    }

    #[must_use]
    pub fn new_auth_fn(&self) -> NewAuthFn {
        let Some(new_auth_fn) = self.new_auth_fn else {
            eprint!(
                "\n\nPlease enable one of the authentication plugins in the generated sentryshot.toml file. See docs for more info\n\n"
            );
            process::exit(1);
        };
        new_auth_fn
    }
}

// Templater ui_data builtin keys — plugin contributions must never shadow
// these; the set is authoritative and extended only with the templater.
pub const UI_DATA_BUILTIN_KEYS: &[&str] = &[
    "csrfToken",
    "isAdmin",
    "monitors",
    "plugins",
    "monitorsInfo",
    "monitorGroups",
    "logSources",
    "tz",
    "flags",
    "currentPage",
    "timeOfOldestRecording",
];

#[derive(Debug, Error)]
pub enum PluginUiDataError {
    #[error("plugin '{plugin}' ui_data key '{key}' shadows a templater builtin key")]
    ShadowsBuiltin { plugin: String, key: String },
}

// Fold one plugin's contributions into the collection. Plugin→builtin
// shadowing fails closed naming both; plugin↔plugin duplicates resolve
// deterministically registration-order last-wins.
fn collect_ui_data(
    into: &mut HashMap<String, serde_json::Value>,
    plugin: &str,
    contributions: Vec<(String, serde_json::Value)>,
) -> Result<(), PluginUiDataError> {
    for (key, value) in contributions {
        if UI_DATA_BUILTIN_KEYS.contains(&key.as_str()) {
            return Err(PluginUiDataError::ShadowsBuiltin {
                plugin: plugin.to_owned(),
                key,
            });
        }
        into.insert(key, value);
    }
    Ok(())
}

#[derive(Default)]
pub struct PluginManager {
    plugins: Vec<(String, Arc<dyn Plugin + Send + Sync>)>,
    ui_data_contributions: HashMap<String, serde_json::Value>,
}

impl PluginManager {
    pub fn new(
        prepared_plugins: PreLoadedPlugins,
        app: &dyn Application,
    ) -> Result<Self, PluginUiDataError> {
        let logger = app.logger();
        let log = |msg: &str| {
            logger.log(LogEntry::new2(LogLevel::Info, "app", msg));
        };
        let mut plugins = Vec::new();
        let mut ui_data_contributions = HashMap::new();
        for (name, load_fn) in prepared_plugins.load_fns {
            log(&format!("loading plugin {name}"));
            let plugin = load_fn(app);
            collect_ui_data(&mut ui_data_contributions, &name, plugin.ui_data())?;
            plugins.push((name, plugin));
        }
        Ok(PluginManager {
            plugins,
            ui_data_contributions,
        })
    }

    #[must_use]
    pub fn ui_data_contributions(&self) -> &HashMap<String, serde_json::Value> {
        &self.ui_data_contributions
    }

    pub fn edit_templates_hooks(&self, templates: &mut Templates) {
        for (_, plugin) in &self.plugins {
            plugin.edit_templates(templates);
        }
    }

    pub fn edit_assets_hooks(&self, assets: &mut Assets) {
        for (_, plugin) in &self.plugins {
            plugin.edit_assets(assets);
        }
    }

    #[must_use]
    pub fn router_hooks(&self, router: Router) -> Router {
        let mut router = router;
        for (_, plugin) in &self.plugins {
            router = plugin.route(router);
        }
        router
    }
}

#[async_trait]
impl MonitorHooks for PluginManager {
    async fn on_monitor_start(&self, token: CancellationToken, monitor: ArcMonitor) {
        let plugins = self.plugins.clone();
        for (_, plugin) in plugins {
            // Execute every call in a co-routine to avoid blocking.
            let token = token.clone();
            let monitor = monitor.clone();
            tokio::spawn(async move {
                plugin.on_monitor_start(token, monitor).await;
            });
        }
    }
    fn on_thumb_save(&self, config: &MonitorConfig, mut frame: Frame) -> Frame {
        let plugins = self.plugins.clone();
        for (_, plugin) in plugins {
            frame = plugin.on_thumb_save(config, frame);
        }
        frame
    }
    async fn on_event(&self, event: Event, config: MonitorConfig) {
        let plugins = self.plugins.clone();
        for (_, plugin) in plugins {
            // Execute every call in a co-routine to avoid blocking.
            let event = event.clone();
            let config = config.clone();
            tokio::spawn(async move {
                plugin.on_event(event, config).await;
            });
        }
    }
    fn migrate_monitor(&self, config: &mut Value) -> Result<(), DynError> {
        for (_, plugin) in &self.plugins {
            plugin.migrate_monitor(config)?;
        }
        Ok(())
    }
}

#[inline]
#[must_use]
pub fn get_version() -> *const c_char {
    #[cfg(not(debug_assertions))]
    static VERSION: &str = concat![
        "v",
        env!("CARGO_PKG_VERSION"),
        "_r",
        env!("CARGO_PKG_RUST_VERSION"),
        "\0"
    ];
    #[cfg(debug_assertions)]
    static VERSION: &str = concat![
        "v",
        env!("CARGO_PKG_VERSION"),
        "_r",
        env!("CARGO_PKG_RUST_VERSION"),
        "_debug\0"
    ];

    VERSION.as_ptr().cast::<c_char>()
}

#[must_use]
pub fn get_version2() -> String {
    unsafe { CStr::from_ptr(get_version()) }
        .to_string_lossy()
        .to_string()
}

#[cfg(test)]
mod plugin_names_tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn dummy_load(_app: &dyn Application) -> Arc<dyn Plugin + Send + Sync> {
        unimplemented!()
    }

    #[test]
    fn plugin_names_returns_load_fn_keys_in_order() {
        let mut pre = PreLoadedPlugins::default();
        pre.load_fns.push(("motion".to_owned(), dummy_load));
        pre.load_fns.push(("thumb_scale".to_owned(), dummy_load));
        assert_eq!(
            vec!["motion".to_owned(), "thumb_scale".to_owned()],
            pre.plugin_names()
        );
    }

    #[test]
    fn plugin_names_empty_when_nothing_loaded() {
        assert!(PreLoadedPlugins::default().plugin_names().is_empty());
    }

    #[test]
    fn ui_data_collision_with_builtin_fails_naming_plugin_and_key() {
        let mut into = HashMap::new();
        let err = collect_ui_data(
            &mut into,
            "evil_plugin",
            vec![("csrfToken".to_owned(), serde_json::Value::Null)],
        )
        .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("evil_plugin"), "names plugin: {msg}");
        assert!(msg.contains("csrfToken"), "names key: {msg}");
    }

    #[test]
    fn ui_data_every_builtin_key_rejected() {
        for builtin in UI_DATA_BUILTIN_KEYS {
            let mut into = HashMap::new();
            assert!(
                collect_ui_data(&mut into, "p", vec![((*builtin).to_owned(), serde_json::Value::Null)]).is_err(),
                "builtin {builtin} must be rejected"
            );
        }
    }

    #[test]
    fn ui_data_plugin_duplicate_last_wins() {
        let mut into = HashMap::new();
        collect_ui_data(&mut into, "a", vec![("k".to_owned(), serde_json::json!(1))]).unwrap();
        collect_ui_data(&mut into, "b", vec![("k".to_owned(), serde_json::json!(2))]).unwrap();
        assert_eq!(into["k"], serde_json::json!(2));
    }

    #[test]
    fn ui_data_custom_keys_accepted() {
        let mut into = HashMap::new();
        collect_ui_data(&mut into, "auth_basic", vec![("logout".to_owned(), serde_json::json!(true))]).unwrap();
        assert_eq!(into["logout"], serde_json::json!(true));
    }
}
