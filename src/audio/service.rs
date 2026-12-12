//! Per-monitor audio-session registry: single-flight open
//! orchestration, consumer interest tracking, the exclusive talk
//! lock, session-vs-persisted capability marks, and the single-use
//! WS token store. Transport-agnostic — the WS consumer loop lives
//! in `src/handler`.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::MonitorId;
use tokio::sync::{Mutex, RwLock, broadcast, watch};

use crate::{ArcAudioClient, ArcAudioSession, AudioCaps, Direction, Error, PcmChunk, TalkClaim};

/// Attached consumers per monitor — excess attach is refused.
pub const MAX_CONSUMERS: usize = 8;
/// Single-use WS token TTL.
pub const TOKEN_TTL: Duration = Duration::from_secs(30);
/// A WS without any direction ctrl beyond this is closed.
pub const DIRECTIONLESS_TIMEOUT: Duration = Duration::from_secs(10);
/// Server→client WS ping cadence for idle proxies.
pub const WS_PING_CADENCE: Duration = Duration::from_secs(25);

/// Opaque consumer handle — one per upgraded WS connection.
pub type ConsumerId = u64;

/// Interest a consumer holds in the session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Interest {
    pub listen: bool,
    pub talk: bool,
}

impl Interest {
    fn empty(self) -> bool {
        !self.listen && !self.talk
    }
}

/// Consumer registration inside an entry: the interest set plus the
/// channel back to the owning WS task for `error`+close directives.
struct Consumer {
    interest: Interest,
    drop_tx: tokio::sync::mpsc::UnboundedSender<ConsumerDrop>,
}

/// Why a consumer's WS is being terminated server-side. Codes:
/// `1008` policy (excess attach, directionless); `1000` operational
/// (fault, monitor gone/disable, key change, shutdown).
#[derive(Clone, Debug)]
pub enum ConsumerDrop {
    /// `error` ctrl + close with the given WS code.
    Error(String, u16),
    /// Silent close with the given WS code.
    Close(u16),
}

/// Open outcome shared by joiners that attached mid-open.
#[derive(Clone)]
struct OpenOutcome(Result<Arc<OpenSession>, OpenError>);

#[derive(Clone, Debug)]
struct OpenError {
    message: String,
}

enum SessionSlot {
    Closed,
    /// A `watch` carrying the outcome once open resolves — joiners
    /// clone the receiver and await; the opener sends exactly once.
    Opening(watch::Sender<Option<OpenOutcome>>),
    Open(Arc<OpenSession>),
}

/// A live camera session plus its PCM broadcast plumbing.
pub struct OpenSession {
    session: ArcAudioSession,
    caps: AudioCaps,
    pcm_tx: broadcast::Sender<PcmChunk>,
    _pump: tokio::task::JoinHandle<()>,
    _death_watch: tokio::task::JoinHandle<()>,
}

/// Per-monitor registry entry — rebuilt when the endpoint+creds key
/// changes; dropped on monitor delete or `audio.enable` false.
pub struct AudioEntry {
    /// Owning monitor — the persist sink needs it for `monitor_set`.
    monitor: MonitorId,
    /// Endpoint+creds identity — `mainStream` URL incl. userinfo.
    key: String,
    client: ArcAudioClient,
    slot: RwLock<SessionSlot>,
    /// Serializes session opens/close transitions in request-arrival
    /// order. Distinct from `talk_owner`, which is a held token.
    op_lock: Mutex<()>,
    /// Held while a consumer owns talk; distinct lifetime from
    /// `op_lock` — a press never serializes behind session ops.
    talk_owner: Mutex<Option<ConsumerId>>,
    /// Direction names faulted while the current session lives —
    /// cleared on session close, never persisted.
    session_marks: Mutex<HashSet<String>>,
    /// Last-seen persisted mark set — merged into `caps` broadcasts
    /// (the live source of truth stays monitor config).
    persisted: Mutex<HashSet<String>>,
    /// Server→consumer ctrl broadcast (`caps` on lock release /
    /// mark change / session death).
    ctrl_tx: broadcast::Sender<String>,
    /// Installed-claim generation owned by `talk_owner` — scopes
    /// claim-death releases (V275).
    claim_gen: Mutex<Option<u64>>,
    /// Death observed after install but before attach registration —
    /// replayed only if the completed claim generation matches.
    pending_talk_death: Mutex<Option<u64>>,
    consumers: Mutex<HashMap<ConsumerId, Consumer>>,
}

impl AudioEntry {
    fn new(monitor: MonitorId, key: String, client: ArcAudioClient) -> Self {
        Self {
            monitor,
            key,
            client,
            slot: RwLock::new(SessionSlot::Closed),
            op_lock: Mutex::new(()),
            talk_owner: Mutex::new(None),
            session_marks: Mutex::new(HashSet::new()),
            persisted: Mutex::new(HashSet::new()),
            ctrl_tx: broadcast::channel(16).0,
            claim_gen: Mutex::new(None),
            pending_talk_death: Mutex::new(None),
            consumers: Mutex::new(HashMap::new()),
        }
    }

    /// Number of attached (non-empty interest) consumers.
    pub async fn consumer_count(&self) -> usize {
        self.consumers.lock().await.len()
    }

    /// Union of marks gating this entry's directions: session marks
    /// (transport/session faults since open) only — the caller merges
    /// persisted marks from monitor config.
    pub async fn session_marks(&self) -> Vec<String> {
        self.session_marks.lock().await.iter().cloned().collect()
    }

    /// Last-seen persisted mark mirror — oracle healing purges this
    /// before attach composes the direct grant caps.
    pub async fn persisted_marks(&self) -> Vec<String> {
        self.persisted.lock().await.iter().cloned().collect()
    }

    /// `talk` interest granted to this consumer iff the lock is free
    /// — ownership is recorded before the session op so concurrent
    /// presses resolve first-come.
    async fn try_take_talk(&self, consumer: ConsumerId) -> bool {
        let mut owner = self.talk_owner.lock().await;
        if owner.is_some() {
            return false;
        }
        *owner = Some(consumer);
        true
    }

    async fn release_talk(&self, consumer: ConsumerId) {
        let mut owner = self.talk_owner.lock().await;
        if *owner == Some(consumer) {
            *owner = None;
            *self.claim_gen.lock().await = None;
            *self.pending_talk_death.lock().await = None;
            drop(owner);
            // V275 — active `:8800` release + queue flush ∀ paths.
            if let SessionSlot::Open(open) = &*self.slot.read().await {
                open.session.release_talk().await;
            }
        }
    }

    /// Whether this consumer still holds any direction interest.
    pub async fn has_interest(&self, consumer: ConsumerId) -> bool {
        self.consumers.lock().await.contains_key(&consumer)
    }

    /// Whether this consumer holds the talk lock.
    async fn owns_talk(&self, consumer: ConsumerId) -> bool {
        *self.talk_owner.lock().await == Some(consumer)
    }

    /// Whether this consumer holds listen interest (V283 —
    /// a re-attach ⊥ double-counts the claim's install gate).
    pub async fn owns_listen(&self, consumer: ConsumerId) -> bool {
        self.consumers
            .lock()
            .await
            .get(&consumer)
            .is_some_and(|c| c.interest.listen)
    }

    /// Talk lock currently held — drives the `talkFree` caps field.
    pub async fn talk_owned(&self) -> bool {
        self.talk_owner.lock().await.is_some()
    }

    /// Register/refresh a consumer's interest. `false` when the
    /// consumer bound is reached.
    async fn register(
        &self,
        id: ConsumerId,
        interest: Interest,
        drop_tx: &tokio::sync::mpsc::UnboundedSender<ConsumerDrop>,
    ) -> bool {
        let mut consumers = self.consumers.lock().await;
        if !consumers.contains_key(&id) && consumers.len() >= MAX_CONSUMERS {
            return false;
        }
        match consumers.entry(id) {
            std::collections::hash_map::Entry::Occupied(mut existing) => {
                let c = existing.get_mut();
                c.interest.listen |= interest.listen;
                c.interest.talk |= interest.talk;
                c.drop_tx = drop_tx.clone();
            }
            std::collections::hash_map::Entry::Vacant(vacant) => {
                vacant.insert(Consumer {
                    interest,
                    drop_tx: drop_tx.clone(),
                });
            }
        }
        true
    }

    /// Merge `interest` into the consumer's set.
    async fn add_interest(&self, id: ConsumerId, direction: Direction) {
        let mut consumers = self.consumers.lock().await;
        if let Some(c) = consumers.get_mut(&id) {
            match direction {
                Direction::Listen => c.interest.listen = true,
                Direction::Talk => c.interest.talk = true,
            }
        }
    }

    /// Remove one direction's interest; drops the consumer when the
    /// set empties. Returns the consumer's remaining-interest state.
    async fn remove_interest(&self, id: ConsumerId, direction: Direction) -> bool {
        let mut consumers = self.consumers.lock().await;
        let Some(c) = consumers.get_mut(&id) else {
            return false;
        };
        match direction {
            Direction::Listen => c.interest.listen = false,
            Direction::Talk => c.interest.talk = false,
        }
        if c.interest.empty() {
            consumers.remove(&id);
            return false;
        }
        true
    }

    /// Mirror a listen-interest drop to the session (V283) —
    /// the last release closes the claimed stream conn.
    async fn release_listen(&self, consumer: ConsumerId) {
        let held = self
            .consumers
            .lock()
            .await
            .get(&consumer)
            .is_some_and(|c| c.interest.listen);
        if !held {
            return;
        }
        if let SessionSlot::Open(open) = &*self.slot.read().await {
            open.session.note_listen(-1).await;
        }
    }

    /// Detach a consumer entirely (WS close path).
    async fn detach(&self, id: ConsumerId) {
        self.release_talk(id).await;
        self.release_listen(id).await;
        self.consumers.lock().await.remove(&id);
        self.close_if_idle().await;
    }

    /// Mid-session transport fault — `error` ctrl + close(1000) to
    /// every consumer + session teardown.
    async fn session_died(&self) {
        self.close_session().await;
        let consumers: Vec<Consumer> = self
            .consumers
            .lock()
            .await
            .drain()
            .map(|(_, c)| c)
            .collect();
        for c in consumers {
            _ = c
                .drop_tx
                .send(ConsumerDrop::Error("session lost".to_owned(), 1000));
        }
    }

    /// `TEARDOWN` + close every consumer WS — entry rebuild, monitor
    /// gone, or shutdown.
    async fn drop_all(&self) {
        self.close_session().await;
        let consumers: Vec<Consumer> = self
            .consumers
            .lock()
            .await
            .drain()
            .map(|(_, c)| c)
            .collect();
        for c in consumers {
            _ = c.drop_tx.send(ConsumerDrop::Close(1000));
        }
    }

    /// Last detach tears the session down; marks clear with it.
    async fn close_if_idle(&self) {
        if !self.consumers.lock().await.is_empty() {
            return;
        }
        self.close_session().await;
    }

    async fn close_session(&self) {
        let slot = {
            let mut slot = self.slot.write().await;
            std::mem::replace(&mut *slot, SessionSlot::Closed)
        };
        if let SessionSlot::Open(open) = slot {
            open.session.close().await;
        }
        self.session_marks.lock().await.clear();
    }

    /// Send client→camera PCM iff this consumer holds the talk lock.
    pub async fn talk(&self, consumer: ConsumerId, pcm: &[i16]) -> Result<(), Error> {
        if !self.owns_talk(consumer).await {
            // Non-owner binary frames drop silently.
            return Ok(());
        }
        let slot = self.slot.read().await;
        let SessionSlot::Open(open) = &*slot else {
            return Ok(());
        };
        open.session.talk(pcm).await
    }

    /// Subscribe to decoded camera→client PCM. `None` when no open
    /// session delivers listen.
    pub async fn subscribe_pcm(&self) -> Option<broadcast::Receiver<PcmChunk>> {
        match &*self.slot.read().await {
            SessionSlot::Open(open) => Some(open.pcm_tx.subscribe()),
            _ => None,
        }
    }
    /// Record the generation for a completed claim install. A death
    /// already observed for that generation is replayed; a stale
    /// pre-registration death remains inert because generation mismatch
    /// means its claim was superseded.
    async fn record_claim_gen(&self, claim_gen: u64) {
        *self.claim_gen.lock().await = Some(claim_gen);
        let replay = {
            let mut pending = self.pending_talk_death.lock().await;
            pending.take() == Some(claim_gen)
        };
        if replay {
            self.talker_died(claim_gen).await;
        }
    }

    /// Claim-scoped talker death (V275) — drop the dead claim's
    /// lock + interest (⊥ mark, ⊥ session-fatal); the RTSP session
    /// survives for listen. Generation-scoped: a superseded claim's
    /// late fault ⊥ revokes a new owner.
    async fn talker_died(&self, claim_gen: u64) {
        let registered = *self.claim_gen.lock().await;
        if registered != Some(claim_gen) {
            if registered.is_none() {
                *self.pending_talk_death.lock().await = Some(claim_gen);
            }
            return;
        }
        let Some(owner) = *self.talk_owner.lock().await else {
            return;
        };
        self.release_talk(owner).await;
        // Truthful free state must reach busy subscribers before a
        // sole owner's interest removal can close the session and
        // collapse caps to all-false.
        self.broadcast_caps().await;
        if self.has_interest(owner).await && !self.remove_interest(owner, Direction::Talk).await {
            self.detach(owner).await;
        }
        _ = self.ctrl_tx.send(
            serde_json::json!({
                "type": "error",
                "direction": "talk",
                "message": "talk claim lost",
            })
            .to_string(),
        );
        self.broadcast_caps().await;
    }

    /// V283 — a non-`22` audio-typed frame marks `listen`
    /// session-classed + errors the ctrl (⊥ session death,
    /// ⊥ silent drop).
    async fn listen_bad_media(&self) {
        self.session_marks.lock().await.insert("listen".to_owned());
        _ = self.ctrl_tx.send(
            serde_json::json!({
                "type": "error",
                "direction": "listen",
                "message": "unsupported camera audio codec",
            })
            .to_string(),
        );
        self.broadcast_caps().await;
    }

    /// `caps` broadcast to every attached consumer — current session
    /// caps + persisted ∪ session marks + live lock state (V258).
    async fn broadcast_caps(&self) {
        let caps = match &*self.slot.read().await {
            SessionSlot::Open(open) => open.caps,
            _ => AudioCaps {
                listen: false,
                talk: false,
            },
        };
        let mut marks: Vec<String> = self.persisted.lock().await.iter().cloned().collect();
        marks.extend(self.session_marks.lock().await.iter().cloned());
        marks.sort();
        marks.dedup();
        _ = self.ctrl_tx.send(
            serde_json::json!({
                "type": "caps",
                "listen": caps.listen,
                "talk": caps.talk,
                "talkFree": caps.talk && !self.talk_owned().await,
                "unsupported": marks,
            })
            .to_string(),
        );
    }
}

/// Open decisions a consumer attach can produce.
#[derive(Debug)]
pub enum Attach {
    /// Session usable — caps, optional PCM receiver for listen, and
    /// the entry's server→consumer ctrl broadcast (`caps`/`error`).
    Open(
        AudioCaps,
        Option<broadcast::Receiver<PcmChunk>>,
        broadcast::Receiver<String>,
    ),
    /// `busy` — talk lock held by another consumer. Carries the
    /// entry ctrl broadcast so the denied consumer still sees the
    /// release `caps` without being registered as an attached consumer.
    Busy(broadcast::Receiver<String>),
    /// `error` — a claim-time fault (V275): transient, retryable —
    /// ⊥ mark (⊥ `Unsupported`), ⊥ WS close (⊥ `Fault`).
    Retryable(String),
    /// `error` — direction marked unsupported (persisted ∪ session).
    Unsupported,
    /// `error` — the live session never negotiated this direction.
    /// Direction-scoped and non-fatal: a close would kill the
    /// consumer's valid hold on the other direction.
    Unserved(String),
    /// `error` — open fault; joiners share the same message.
    Fault(String),
    /// `error` + close — consumer bound exceeded.
    Full,
}

/// Persisted-mark sink — supplied by the route layer, unions names
/// into `audio.unsupported` via `monitor_set`.
pub type PersistFn =
    Arc<dyn Fn(MonitorId, Vec<String>) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Persisted-mark removal sink (V281) — `monitor_unmark_audio`
/// raw-patch op; a `monitor_set` RMW would resurrect via the union.
pub type UnmarkFn =
    Arc<dyn Fn(MonitorId, Vec<String>) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// V380 probe inputs resolved live from monitor `Config` inside
/// `open` (⊥ construction-captured — an entry reuse must see the
/// latest saved values).
#[derive(Clone, Debug, Default)]
pub struct V380Cfg {
    /// `audio.v380DeviceId` — configured override wins over the
    /// ONVIF-serial derivation.
    pub device_id: Option<u32>,
    /// `audio.v380User` — wins the username candidate order.
    pub user: Option<String>,
    /// `ptz.onvifAddr` — derivation endpoint when valid.
    pub onvif_addr: String,
}

/// Live-config channel for the V380 probe (V278) — invoked at
/// open time, not at client construction.
pub type CfgAccessor = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = V380Cfg> + Send>> + Send + Sync>;

/// Session factory — `RtspAudioClient` in production, a mock in tests.
pub type ClientFactory =
    Arc<dyn Fn(url::Url, Option<url::Url>, CfgAccessor) -> ArcAudioClient + Send + Sync>;

/// Per-monitor session registry + WS token store. Lives in route
/// state; built once at startup.
pub struct AudioService {
    entries: Mutex<HashMap<MonitorId, Arc<AudioEntry>>>,
    /// `token → (monitor, minted)` — single-use, ≤`TOKEN_TTL`.
    tokens: Mutex<HashMap<String, (MonitorId, Instant)>>,
    factory: ClientFactory,
    persist: PersistFn,
    unmark: UnmarkFn,
    next_consumer: std::sync::atomic::AtomicU64,
}

impl AudioService {
    pub fn new(factory: ClientFactory, persist: PersistFn, unmark: UnmarkFn) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            tokens: Mutex::new(HashMap::new()),
            factory,
            persist,
            unmark,
            next_consumer: std::sync::atomic::AtomicU64::new(1),
        }
    }

    /// Mint a single-use ≤30 s WS token bound to `monitor`. No camera
    /// contact — opens are lazy on first direction ctrl.
    pub async fn mint_token(&self, monitor: MonitorId) -> String {
        let mut bytes = [0_u8; 16];
        rand::fill(&mut bytes);
        let token = bytes.iter().fold(String::with_capacity(32), |mut acc, b| {
            _ = write!(acc, "{b:02x}");
            acc
        });
        let mut tokens = self.tokens.lock().await;
        // Sweep expired while here — bounded map hygiene.
        tokens.retain(|_, (_, minted)| minted.elapsed() <= TOKEN_TTL);
        tokens.insert(token.clone(), (monitor, Instant::now()));
        token
    }

    /// Consume a token — returns its monitor iff known and unexpired.
    /// Callers check `Origin` BEFORE consuming so a bad-Origin probe
    /// never burns the token.
    pub async fn consume_token(&self, token: &str) -> Option<MonitorId> {
        let mut tokens = self.tokens.lock().await;
        match tokens.get(token) {
            Some((_, minted)) if minted.elapsed() <= TOKEN_TTL => {
                tokens.remove(token).map(|(id, _)| id)
            }
            _ => None,
        }
    }

    /// Allocate a consumer id for an upgraded WS.
    pub fn consumer_id(&self) -> ConsumerId {
        self.next_consumer
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    }

    /// Entry for `monitor`, rebuilt when `key` differs — the prior
    /// session is torn down and its consumers dropped.
    pub async fn entry(
        &self,
        monitor: &MonitorId,
        key: String,
        client: ArcAudioClient,
    ) -> Arc<AudioEntry> {
        let mut entries = self.entries.lock().await;
        match entries.get(monitor) {
            Some(entry) if entry.key == key => entry.clone(),
            _ => {
                if let Some(old) = entries.remove(monitor) {
                    let old = old.clone();
                    tokio::spawn(async move { old.drop_all().await });
                }
                let entry = Arc::new(AudioEntry::new(monitor.clone(), key, client));
                entries.insert(monitor.clone(), entry.clone());
                entry
            }
        }
    }

    /// Build a client via the injected factory — route layer extracts
    /// endpoint+creds from monitor config. `alt` = the `subStream`
    /// URL the session retries on a `429`; `cfg` resolves V380
    /// probe inputs live at open (V278).
    pub fn make_client(
        &self,
        url: url::Url,
        alt: Option<url::Url>,
        cfg: CfgAccessor,
    ) -> ArcAudioClient {
        (self.factory)(url, alt, cfg)
    }

    /// Drop the entry — TEARDOWN + consumer closes. Called when the
    /// monitor disappears or `audio.enable` flips false.
    pub async fn drop_entry(&self, monitor: &MonitorId) {
        let entry = self.entries.lock().await.remove(monitor);
        if let Some(entry) = entry {
            entry.drop_all().await;
        }
    }

    /// `TEARDOWN` every entry — app shutdown path.
    pub async fn shutdown(&self) {
        let entries: Vec<Arc<AudioEntry>> =
            self.entries.lock().await.drain().map(|(_, e)| e).collect();
        for entry in entries {
            entry.drop_all().await;
        }
    }

    /// Attach `consumer`'s direction interest and ensure the session
    /// can serve it. Serialized through `op_lock` for opens; joiners
    /// during an in-flight open share the outcome.
    pub async fn attach(
        &self,
        entry: &Arc<AudioEntry>,
        _monitor: &MonitorId,
        consumer: ConsumerId,
        direction: Direction,
        persisted_marks: &[String],
        drop_tx: &tokio::sync::mpsc::UnboundedSender<ConsumerDrop>,
    ) -> Attach {
        let name = direction.name();

        // Persisted ∪ session marks gate before any camera contact.
        if persisted_marks.iter().any(|m| m == name)
            || entry.session_marks.lock().await.contains(name)
        {
            return Attach::Unsupported;
        }
        *entry.persisted.lock().await = persisted_marks.iter().cloned().collect();

        // Subscribe BEFORE the lock attempt — a release broadcast
        // landing between a failed take and a later subscribe would
        // be missed, leaving the denied control busy-marked forever.
        let busy_rx = (direction == Direction::Talk).then(|| entry.ctrl_tx.subscribe());
        if direction == Direction::Talk && !entry.try_take_talk(consumer).await {
            return Attach::Busy(busy_rx.expect("subscribed above"));
        }

        // Ensure a session exists. `want_talk` = talk unmarked —
        // derived from the persisted set, ⊥ the attaching direction
        // (sendonly ⊥ addable mid-session).
        let want_talk = !persisted_marks.iter().any(|m| m == "talk");
        let outcome = self.ensure_open(entry, consumer, want_talk).await;
        match outcome {
            Ok(open) => {
                // A joined/returned open is grantable only while it is
                // still the live slot session. Teardown/key replacement
                // invalidates the outcome before caps or interest install.
                let current = {
                    let slot = entry.slot.read().await;
                    matches!(&*slot, SessionSlot::Open(o) if Arc::ptr_eq(o, &open))
                        && !open.session.dead()
                };
                if !current {
                    if direction == Direction::Talk {
                        self.release_talk_broadcast(entry, consumer).await;
                    }
                    return Attach::Retryable(format!("{name} unavailable in session"));
                }
                // Session usable for the direction? A listen-only open
                // can't serve talk (sendonly ⊥ addable mid-session).
                let serves = match direction {
                    Direction::Listen => open.caps.listen,
                    Direction::Talk => open.caps.talk,
                };
                if !serves {
                    if direction == Direction::Talk {
                        self.release_talk_broadcast(entry, consumer).await;
                    }
                    // Direction faulted during open — prefer the exact
                    // open advisory over the generic unavailable string;
                    // caps ctrl reports the merged set.
                    return Attach::Unserved(
                        open.session
                            .open_advisory()
                            .unwrap_or_else(|| format!("{name} unavailable in session")),
                    );
                }
                // V275 — lazily-claimed talker: the exclusive lock
                // is held; run the `:8800` handshake pre-register.
                if direction == Direction::Talk && open.session.claims_lazily() {
                    if let Err(attach) = self.claim_for(entry, consumer, &open).await {
                        return attach;
                    }
                }
                if !entry.register(consumer, Interest::default(), drop_tx).await {
                    if direction == Direction::Talk {
                        self.release_talk_broadcast(entry, consumer).await;
                    }
                    return Attach::Full;
                }
                // V283 — the stream-conn claim fires on first
                // listen attach: interest mirrors BEFORE the claim
                // so its install gate sees it; a claim fault is
                // non-fatal (`error` ctrl to the listener, ⊥ mark)
                // and the consumer attaches to the parked broadcast.
                let new_listen = direction == Direction::Listen
                    && open.session.claims_listen_lazily()
                    && !entry.owns_listen(consumer).await;
                entry.add_interest(consumer, direction).await;
                let ctrl_rx = entry.ctrl_tx.subscribe();
                // V280 — non-fatal open verdict rides each attach
                // (the `do_open` broadcast precedes this
                // consumer's subscribe).
                if let Some(msg) = open.session.open_advisory() {
                    _ = entry.ctrl_tx.send(
                        serde_json::json!({
                            "type": "error",
                            "message": msg,
                        })
                        .to_string(),
                    );
                }
                if new_listen {
                    open.session.note_listen(1).await;
                    // Claim installation is asynchronous: a wedged V380
                    // handshake must not hold the websocket attach hostage.
                    // The consumer is already subscribed, so a later fault
                    // still reaches its ctrl stream.
                    let session = open.session.clone();
                    let ctrl_tx = entry.ctrl_tx.clone();
                    tokio::spawn(async move {
                        if session.claim_listen().await.is_err() {
                            _ = ctrl_tx.send(
                                serde_json::json!({
                                    "type": "error",
                                    "direction": "listen",
                                    "message": "listen unavailable",
                                })
                                .to_string(),
                            );
                        }
                    });
                }
                let pcm = if direction == Direction::Listen {
                    entry.subscribe_pcm().await
                } else {
                    None
                };
                Attach::Open(open.caps, pcm, ctrl_rx)
            }
            Err(e) => {
                if direction == Direction::Talk {
                    self.release_talk_broadcast(entry, consumer).await;
                }
                Attach::Fault(e.message)
            }
        }
    }

    /// Remove one direction interest; detach on empty. A talk
    /// release broadcasts `caps` so `busy`-marked consumers unmark.
    pub async fn remove_direction(
        &self,
        entry: &Arc<AudioEntry>,
        consumer: ConsumerId,
        direction: Direction,
    ) {
        if direction == Direction::Talk {
            let was_owner = entry.owns_talk(consumer).await;
            entry.release_talk(consumer).await;
            if was_owner {
                self.broadcast_caps(entry).await;
            }
        }
        if direction == Direction::Listen {
            entry.release_listen(consumer).await;
        }
        if !entry.remove_interest(consumer, direction).await {
            entry.detach(consumer).await;
        }
    }

    /// WS-close path — release talk, remove consumer, close-if-idle.
    pub async fn detach(&self, entry: &Arc<AudioEntry>, consumer: ConsumerId) {
        let was_owner = entry.owns_talk(consumer).await;
        if was_owner {
            // Release + broadcast while the live session is still
            // installed; entry.detach may be the final interest drop
            // and close it, which would otherwise report talkFree:false.
            entry.release_talk(consumer).await;
            entry.broadcast_caps().await;
        }
        entry.detach(consumer).await;
    }

    /// Revoke a held talk lock + the owner's talk interest —
    /// implied `talk-end` on a mid-session talk mark.
    async fn revoke_talk(entry: &Arc<AudioEntry>) {
        let owner = entry.talk_owner.lock().await.take();
        *entry.claim_gen.lock().await = None;
        if owner.is_some() {
            if let SessionSlot::Open(open) = &*entry.slot.read().await {
                open.session.release_talk().await;
            }
        }
        if let Some(owner) = owner {
            // A tentative owner (attach still pre-register) has no
            // interest to strip — detaching it would close the
            // freshly opened session via `close_if_idle`.
            if entry.has_interest(owner).await
                && !entry.remove_interest(owner, Direction::Talk).await
            {
                entry.detach(owner).await;
            }
        }
    }

    /// Release a consumer's tentative/held talk lock on an attach
    /// fault + truthfully broadcast the resulting free state.
    async fn release_talk_broadcast(&self, entry: &Arc<AudioEntry>, consumer: ConsumerId) {
        entry.release_talk(consumer).await;
        self.broadcast_caps(entry).await;
    }

    /// `caps` broadcast to every attached consumer — current session
    /// caps + persisted ∪ session marks + live lock state.
    async fn broadcast_caps(&self, entry: &Arc<AudioEntry>) {
        entry.broadcast_caps().await;
    }

    /// Lazy `:8800` claim under the held talk lock (V275) — runs
    /// the private-protocol handshake pre-register. A claim
    /// resolving against a closed/replaced session drops its
    /// talker (⊥ installs); every failure path releases the lock.
    async fn claim_for(
        &self,
        entry: &Arc<AudioEntry>,
        consumer: ConsumerId,
        open: &Arc<OpenSession>,
    ) -> Result<(), Attach> {
        let outcome = open.session.claim_talk().await;
        let valid = {
            let slot = entry.slot.read().await;
            entry.owns_talk(consumer).await
                && matches!(&*slot, SessionSlot::Open(o) if Arc::ptr_eq(o, open))
                && !open.session.dead()
        };
        if !valid {
            open.session.release_talk().await;
            self.release_talk_broadcast(entry, consumer).await;
            return Err(Attach::Retryable("talk unavailable in session".to_owned()));
        }
        match outcome {
            TalkClaim::Ready => {
                entry.record_claim_gen(open.session.talk_gen()).await;
                if entry.owns_talk(consumer).await {
                    Ok(())
                } else {
                    Err(Attach::Retryable("talk unavailable in session".to_owned()))
                }
            }
            TalkClaim::Busy => {
                self.release_talk_broadcast(entry, consumer).await;
                Err(Attach::Retryable(
                    "talk busy — another talker active".to_owned(),
                ))
            }
            TalkClaim::Unreachable => {
                self.release_talk_broadcast(entry, consumer).await;
                Err(Attach::Retryable("talk unavailable in session".to_owned()))
            }
            TalkClaim::Refused => {
                // Claim-time refusal is session-scoped (V275) —
                // capability was already proven at open.
                entry.session_marks.lock().await.insert("talk".to_owned());
                entry.release_talk(consumer).await;
                self.broadcast_caps(entry).await;
                Err(Attach::Retryable("talk unavailable in session".to_owned()))
            }
        }
    }

    /// Open or join the session for `direction`. Joiners during an
    /// in-flight open share the outcome — the opener broadcasts via
    /// the `watch` in `SessionSlot::Opening`.
    async fn ensure_open(
        &self,
        entry: &Arc<AudioEntry>,
        _consumer: ConsumerId,
        want_talk: bool,
    ) -> Result<Arc<OpenSession>, OpenError> {
        // Pre-lock read — joiners subscribe to the in-flight open
        // without queueing behind `op_lock`.
        let join_rx = {
            let slot = entry.slot.read().await;
            match &*slot {
                SessionSlot::Open(open) => return Ok(open.clone()),
                SessionSlot::Opening(tx) => Some(tx.subscribe()),
                SessionSlot::Closed => None,
            }
        };
        if let Some(mut rx) = join_rx {
            _ = rx.wait_for(Option::is_some).await.map_err(|_| OpenError {
                message: "open aborted".to_owned(),
            })?;
            let outcome = rx.borrow().clone().expect("outcome published");
            return match outcome.0 {
                Ok(open) => Ok(open),
                Err(e) => Err(e),
            };
        }

        // Slot was Closed — serialize through `op_lock` and re-check:
        // an open may have started or finished while we queued.
        let op = entry.op_lock.lock().await;
        let join_rx = {
            let slot = entry.slot.read().await;
            match &*slot {
                SessionSlot::Open(open) => return Ok(open.clone()),
                SessionSlot::Opening(tx) => Some(tx.subscribe()),
                SessionSlot::Closed => None,
            }
        };
        if let Some(mut rx) = join_rx {
            drop(op);
            _ = rx.wait_for(Option::is_some).await.map_err(|_| OpenError {
                message: "open aborted".to_owned(),
            })?;
            let outcome = rx.borrow().clone().expect("outcome published");
            return match outcome.0 {
                Ok(open) => Ok(open),
                Err(e) => Err(e),
            };
        }

        // We open — publish the watch before starting so joiners can
        // subscribe immediately.
        let (tx, _rx) = watch::channel(None);
        *entry.slot.write().await = SessionSlot::Opening(tx.clone());

        let outcome = match self.do_open(entry, want_talk).await {
            Ok(open) => OpenOutcome(Ok(open)),
            Err(e) => OpenOutcome(Err(e)),
        };

        // Publish, then settle — joiners may be waiting on the watch.
        _ = tx.send(Some(outcome.clone()));
        *entry.slot.write().await = match &outcome.0 {
            Ok(open) => SessionSlot::Open(open.clone()),
            Err(_) => SessionSlot::Closed,
        };
        if matches!(&outcome.0, Ok(_)) {
            // The do_open-time broadcast necessarily predates slot
            // install; repeat it now so existing subscribers receive
            // truthful served caps and healed mark state.
            entry.broadcast_caps().await;
        }
        match outcome.0 {
            Ok(open) => Ok(open),
            Err(e) => Err(e),
        }
    }

    /// V281 — directions the composed session serves heal stale
    /// persisted marks: removal is awaited BEFORE any new-mark
    /// persist so the persist RMW's read→set window sees the
    /// unmarked state (⊥ a spawn — interleaving resurrects the name
    /// via the union). Scoped to caps-served directions; purges
    /// only the removed names from the entry mirror.
    async fn unmark_served(&self, entry: &Arc<AudioEntry>, caps: &AudioCaps) {
        let served: Vec<String> = [
            (Direction::Listen, caps.listen),
            (Direction::Talk, caps.talk),
        ]
        .into_iter()
        .filter(|&(_d, yes)| yes)
        .map(|(d, _yes)| d.name().to_owned())
        .collect();
        let stale: Vec<String> = {
            let p = entry.persisted.lock().await;
            served.iter().filter(|n| p.contains(*n)).cloned().collect()
        };
        if !stale.is_empty() {
            (self.unmark)(entry.monitor.clone(), stale.clone()).await;
            entry.persisted.lock().await.retain(|n| !stale.contains(n));
        }
    }

    /// Session-death + claim-death + bad-media watcher — receiver
    /// clones hold ⊥ the session Arc (B122): sender drop ends the
    /// wait on close.
    fn spawn_dead_watch(
        entry: &Arc<AudioEntry>,
        session: &ArcAudioSession,
    ) -> tokio::task::JoinHandle<()> {
        let weak = Arc::downgrade(entry);
        let mut dead_rx = session.dead_rx();
        let mut talk_dead_rx = session.talk_dead_rx();
        let mut bad_listen_rx = session.bad_listen_rx();
        let mut last_talk_death: Option<u64> = None;
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    r = async {
                        dead_rx.wait_for(|d| *d).await.map(|_| ())
                    } => {
                        if r.is_ok() {
                            if let Some(e) = weak.upgrade() {
                                e.session_died().await;
                            }
                        }
                        return;
                    }
                    r = async {
                        match &mut talk_dead_rx {
                            // Wait for a generation CHANGE — a nonzero
                            // stale value satisfies `!= 0` forever and
                            // would hot-spin the watcher after the
                            // first death.
                            Some(rx) => rx
                                .wait_for(|g| *g != 0 && Some(*g) != last_talk_death)
                                .await
                                .map(|g| *g),
                            None => std::future::pending().await,
                        }
                    } => {
                        match r {
                            Ok(claim_gen) => {
                                last_talk_death = Some(claim_gen);
                                if let Some(e) = weak.upgrade() {
                                    e.talker_died(claim_gen).await;
                                }
                            }
                            Err(_) => talk_dead_rx = None,
                        }
                    }
                    r = async {
                        match &mut bad_listen_rx {
                            Some(rx) => rx.wait_for(|b| *b).await.map(|_| ()),
                            None => std::future::pending().await,
                        }
                    } => {
                        // One-shot (V283) — the mark is
                        // session-sticky; a repeat signal adds
                        // nothing.
                        bad_listen_rx = None;
                        if r.is_ok() {
                            if let Some(e) = weak.upgrade() {
                                e.listen_bad_media().await;
                            }
                        }
                    }
                }
            }
        })
    }

    /// `client.open` + mark bookkeeping — capability marks persist
    /// via the sink, the rest land session-only.
    async fn do_open(
        &self,
        entry: &Arc<AudioEntry>,
        want_talk: bool,
    ) -> Result<Arc<OpenSession>, OpenError> {
        match entry.client.open(want_talk).await {
            Ok(session) => {
                let caps = session.caps();
                self.unmark_served(entry, &caps).await;
                let mut persisted = Vec::new();
                for (dir, class) in session.marks() {
                    let name = dir.name().to_owned();
                    match class {
                        crate::FaultClass::Capability => persisted.push(name),
                        _ => {
                            entry.session_marks.lock().await.insert(name);
                        }
                    }
                }
                if !persisted.is_empty() {
                    entry
                        .persisted
                        .lock()
                        .await
                        .extend(persisted.iter().cloned());
                    (self.persist)(entry.monitor.clone(), persisted).await;
                }
                // Mid-session talk mark ⇒ revoke the owner (implied
                // `talk-end`) + `caps` broadcast.
                if session.marks().iter().any(|(d, _)| *d == Direction::Talk) {
                    Self::revoke_talk(entry).await;
                }
                self.broadcast_caps(entry).await;
                // V280 — a non-fatal open verdict (V380 creds/
                // result fault composing alongside negotiated
                // directions) errors the ctrl once.
                if let Some(msg) = session.open_advisory() {
                    _ = entry.ctrl_tx.send(
                        serde_json::json!({
                            "type": "error",
                            "message": msg,
                        })
                        .to_string(),
                    );
                }
                let dead_watch = Self::spawn_dead_watch(entry, &session);
                let (pcm_tx, _) = broadcast::channel(64);
                let pump = if caps.listen {
                    let (tx, session) = (pcm_tx.clone(), session.clone());
                    tokio::spawn(async move {
                        while let Some(chunk) = session.recv().await {
                            _ = tx.send(chunk);
                        }
                    })
                } else {
                    tokio::spawn(async {})
                };
                let open = Arc::new(OpenSession {
                    session,
                    caps,
                    pcm_tx,
                    _pump: pump,
                    _death_watch: dead_watch,
                });
                // V275 — a talk owner surviving a session replace
                // re-claims on the fresh session (defensive; live
                // drains clear the lock first).
                if open.session.claims_lazily() {
                    let owner = *entry.talk_owner.lock().await;
                    if let Some(owner) = owner {
                        if entry.has_interest(owner).await && open.session.talk_gen() == 0 {
                            _ = self.claim_for(entry, owner, &open).await;
                        }
                    }
                }
                Ok(open)
            }
            Err(e) => Err(OpenError {
                message: e.to_string(),
            }),
        }
    }
}

#[cfg(test)]
#[allow(
    clippy::as_conversions,
    clippy::needless_pass_by_value,
    clippy::type_complexity,
    clippy::unseparated_literal_suffix,
    clippy::unwrap_used
)]
mod tests {
    use super::*;
    use crate::{AudioSession, FaultClass};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Lazy-claim control surface for `StubSession` (V275 tests).
    struct StubLazy {
        outcome: Mutex<TalkClaim>,
        claims: AtomicUsize,
        releases: AtomicUsize,
        dead_tx: watch::Sender<u64>,
        gate: Mutex<Option<Arc<tokio::sync::Notify>>>,
    }

    /// Lazy-listen stub (V283) — counts claims + the interest
    /// mirror, scripted claim outcome, bad-media signal channel.
    struct StubLazyListen {
        claims: AtomicUsize,
        interest: std::sync::atomic::AtomicI64,
        fault: bool,
        bad_tx: watch::Sender<bool>,
        gate: Mutex<Option<Arc<tokio::sync::Notify>>>,
    }

    struct StubSession {
        caps: AudioCaps,
        marks: Vec<(Direction, FaultClass)>,
        talked: Mutex<Vec<i16>>,
        closed: AtomicUsize,
        dead: std::sync::Mutex<Option<watch::Receiver<bool>>>,
        /// Sender kept alive so the default `dead_rx` never closes —
        /// mimics a living session (a dropped sender ends the watch).
        dead_keep: watch::Sender<bool>,
        lazy: Option<StubLazy>,
        lazy_listen: Option<StubLazyListen>,
        advisory: Option<String>,
    }

    #[async_trait::async_trait]
    impl AudioSession for StubSession {
        fn caps(&self) -> AudioCaps {
            self.caps
        }
        fn marks(&self) -> Vec<(Direction, FaultClass)> {
            self.marks.clone()
        }
        async fn recv(&self) -> Option<PcmChunk> {
            std::future::pending().await
        }
        async fn talk(&self, pcm: &[i16]) -> Result<(), Error> {
            self.talked.lock().await.extend_from_slice(pcm);
            Ok(())
        }
        async fn close(&self) {
            self.closed.fetch_add(1, Ordering::SeqCst);
        }
        async fn wait_dead(&self) {
            let mut rx = self.dead.lock().unwrap().clone();
            match rx.as_mut() {
                Some(rx) => {
                    _ = rx.wait_for(|d| *d).await;
                }
                None => std::future::pending::<()>().await,
            }
        }
        fn dead_rx(&self) -> watch::Receiver<bool> {
            self.dead
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| self.dead_keep.subscribe())
        }
        fn claims_lazily(&self) -> bool {
            self.lazy.is_some()
        }
        fn open_advisory(&self) -> Option<String> {
            self.advisory.clone()
        }
        async fn claim_talk(&self) -> TalkClaim {
            let Some(l) = &self.lazy else {
                return TalkClaim::Ready;
            };
            l.claims.fetch_add(1, Ordering::SeqCst);
            let gate = l.gate.lock().await.clone();
            if let Some(g) = gate {
                g.notified().await;
            }
            *l.outcome.lock().await
        }
        async fn release_talk(&self) {
            if let Some(l) = &self.lazy {
                l.releases.fetch_add(1, Ordering::SeqCst);
            }
        }
        fn talk_gen(&self) -> u64 {
            u64::try_from(
                self.lazy
                    .as_ref()
                    .map_or(0, |l| l.claims.load(Ordering::SeqCst)),
            )
            .unwrap_or(0)
        }
        fn talk_dead_rx(&self) -> Option<watch::Receiver<u64>> {
            self.lazy.as_ref().map(|l| l.dead_tx.subscribe())
        }
        fn claims_listen_lazily(&self) -> bool {
            self.lazy_listen.is_some()
        }
        async fn note_listen(&self, delta: i64) {
            if let Some(l) = &self.lazy_listen {
                l.interest.fetch_add(delta, Ordering::SeqCst);
            }
        }
        async fn claim_listen(&self) -> Result<(), Error> {
            let Some(l) = &self.lazy_listen else {
                return Ok(());
            };
            l.claims.fetch_add(1, Ordering::SeqCst);
            let gate = l.gate.lock().await.clone();
            if let Some(g) = gate {
                g.notified().await;
            }
            if l.fault {
                Err(Error::Protocol("claim refused".into()))
            } else {
                Ok(())
            }
        }
        fn bad_listen_rx(&self) -> Option<watch::Receiver<bool>> {
            self.lazy_listen.as_ref().map(|l| l.bad_tx.subscribe())
        }
        fn dead(&self) -> bool {
            let rx = self.dead_rx();
            *rx.borrow()
        }
    }

    struct StubClient {
        session: Result<Arc<StubSession>, Error>,
        opens: AtomicUsize,
        gate: Option<Arc<tokio::sync::Notify>>,
        want_talk: Mutex<Vec<bool>>,
    }

    #[async_trait::async_trait]
    impl crate::AudioClient for StubClient {
        async fn open(&self, want_talk: bool) -> Result<ArcAudioSession, Error> {
            self.opens.fetch_add(1, Ordering::SeqCst);
            self.want_talk.lock().await.push(want_talk);
            // Gate only the first open — subsequent opens proceed.
            if let Some(g) = &self.gate {
                if self.opens.load(Ordering::SeqCst) == 1 {
                    g.notified().await;
                }
            }
            match &self.session {
                Ok(s) => Ok(s.clone()),
                Err(_) => Err(Error::Unsupported(Direction::Listen)),
            }
        }
    }

    fn mid() -> MonitorId {
        "m1".to_owned().try_into().unwrap()
    }

    fn svc(
        client: Arc<StubClient>,
    ) -> (
        Arc<AudioService>,
        Arc<Mutex<Vec<(MonitorId, Vec<String>)>>>,
        Arc<Mutex<Vec<(MonitorId, Vec<String>)>>>,
    ) {
        let persisted = Arc::new(Mutex::new(Vec::<(MonitorId, Vec<String>)>::new()));
        let unmarked = Arc::new(Mutex::new(Vec::<(MonitorId, Vec<String>)>::new()));
        let p = persisted.clone();
        let u = unmarked.clone();
        let c = client.clone();
        (
            Arc::new(AudioService::new(
                Arc::new(move |_, _, _| c.clone()),
                Arc::new(move |id, marks| {
                    let p = p.clone();
                    Box::pin(async move { p.lock().await.push((id, marks)) })
                }),
                Arc::new(move |id, names| {
                    let u = u.clone();
                    Box::pin(async move { u.lock().await.push((id, names)) })
                }),
            )),
            persisted,
            unmarked,
        )
    }

    fn entry_of(_svc: &Arc<AudioService>, client: &Arc<StubClient>) -> Arc<AudioEntry> {
        // Direct build — bypasses the entries map for unit tests.
        Arc::new(AudioEntry::new(mid(), "k".to_owned(), client.clone()))
    }

    fn drop_tx() -> tokio::sync::mpsc::UnboundedSender<ConsumerDrop> {
        tokio::sync::mpsc::unbounded_channel().0
    }

    fn ok_session(listen: bool, talk: bool) -> Arc<StubSession> {
        Arc::new(StubSession {
            caps: AudioCaps { listen, talk },
            marks: Vec::new(),
            talked: Mutex::new(Vec::new()),
            closed: AtomicUsize::new(0),
            dead: std::sync::Mutex::new(None),
            dead_keep: watch::channel(false).0,
            lazy: None,
            lazy_listen: None,
            advisory: None,
        })
    }

    fn listen_lazy_session(fault: bool) -> Arc<StubSession> {
        Arc::new(StubSession {
            caps: AudioCaps {
                listen: true,
                talk: true,
            },
            marks: Vec::new(),
            talked: Mutex::new(Vec::new()),
            closed: AtomicUsize::new(0),
            dead: std::sync::Mutex::new(None),
            dead_keep: watch::channel(false).0,
            lazy: None,
            lazy_listen: Some(StubLazyListen {
                claims: AtomicUsize::new(0),
                interest: std::sync::atomic::AtomicI64::new(0),
                fault,
                bad_tx: watch::channel(false).0,
                gate: Mutex::new(None),
            }),
            advisory: None,
        })
    }

    fn advisory_session(msg: &str) -> Arc<StubSession> {
        let s = ok_session(true, false);
        // Rebuild with the advisory set — `open_advisory` reads it.
        Arc::new(StubSession {
            advisory: Some(msg.to_owned()),
            ..Arc::try_unwrap(s).unwrap_or_else(|_| unreachable!())
        })
    }

    fn lazy_session(outcome: TalkClaim) -> Arc<StubSession> {
        Arc::new(StubSession {
            caps: AudioCaps {
                listen: true,
                talk: true,
            },
            marks: Vec::new(),
            talked: Mutex::new(Vec::new()),
            closed: AtomicUsize::new(0),
            dead: std::sync::Mutex::new(None),
            dead_keep: watch::channel(false).0,
            lazy: Some(StubLazy {
                outcome: Mutex::new(outcome),
                claims: AtomicUsize::new(0),
                releases: AtomicUsize::new(0),
                dead_tx: watch::channel(0).0,
                gate: Mutex::new(None),
            }),
            lazy_listen: None,
            advisory: None,
        })
    }

    fn stub_client(sess: Arc<StubSession>) -> Arc<StubClient> {
        Arc::new(StubClient {
            session: Ok(sess),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        })
    }

    #[tokio::test]
    async fn lazy_claim_busy_is_retryable_listen_survives() {
        let sess = lazy_session(TalkClaim::Busy);
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Retryable(msg) => assert!(msg.contains("busy"), "{msg}"),
            other => panic!("expected Retryable, got {other:?}"),
        }
        // Lock released + session alive — retry ⊥ wedge, listen ⊥ harmed.
        assert!(!e.talk_owned().await);
        assert_eq!(e.consumer_count().await, 1);
        assert_eq!(sess.closed.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn absent_interest_talk_end_is_noop() {
        let sess = ok_session(true, true);
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut ctrl = match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(_, _, rx) => rx,
            other => panic!("expected open, got {other:?}"),
        };
        svc.remove_direction(&e, 1, Direction::Talk).await;
        assert!(ctrl.try_recv().is_err());
    }

    #[tokio::test]
    async fn lazy_claim_failure_broadcasts_talk_free_to_busy_waiter() {
        let sess = lazy_session(TalkClaim::Unreachable);
        let gate = Arc::new(tokio::sync::Notify::new());
        *sess.lazy.as_ref().unwrap().gate.lock().await = Some(gate.clone());
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();

        let svc_first = svc.clone();
        let e_first = e.clone();
        let drop_first = drop_tx.clone();
        let first = tokio::spawn(async move {
            svc_first
                .attach(&e_first, &mid(), 1, Direction::Talk, &[], &drop_first)
                .await
        });
        for _ in 0..100 {
            if sess.lazy.as_ref().unwrap().claims.load(Ordering::SeqCst) == 1 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(sess.lazy.as_ref().unwrap().claims.load(Ordering::SeqCst), 1);

        let mut busy_ctrl = match svc
            .attach(&e, &mid(), 2, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Busy(rx) => rx,
            other => panic!("expected busy, got {other:?}"),
        };
        gate.notify_one();
        match first.await.unwrap() {
            Attach::Retryable(_) => {}
            other => panic!("expected Retryable, got {other:?}"),
        }
        let msg = tokio::time::timeout(Duration::from_secs(2), busy_ctrl.recv())
            .await
            .expect("claim-fail release caps within 2s")
            .expect("ctrl channel");
        let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
        assert_eq!(v["type"], "caps");
        assert_eq!(v["talkFree"], true);
    }

    #[tokio::test]
    async fn lazy_claim_refused_marks_session_only() {
        let sess = lazy_session(TalkClaim::Refused);
        let client = stub_client(sess.clone());
        let (svc, persisted, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Retryable(_) => {}
            other => panic!("expected Retryable, got {other:?}"),
        }
        // Claim-time refusal marks the SESSION — capability was
        // proven at open; nothing persists (V275).
        assert!(persisted.lock().await.is_empty());
        assert!(e.session_marks.lock().await.contains("talk"));
        // The mark gates later attaches on this session.
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Unsupported => {}
            other => panic!("expected Unsupported, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn lazy_claim_unreachable_retryable_no_mark() {
        let sess = lazy_session(TalkClaim::Unreachable);
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Retryable(_) => {}
            other => panic!("expected Retryable, got {other:?}"),
        }
        assert!(!e.talk_owned().await);
        assert!(!e.session_marks.lock().await.contains("talk"));
    }

    #[tokio::test]
    async fn lazy_claim_install_release_reclaim() {
        let sess = lazy_session(TalkClaim::Ready);
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        assert_eq!(sess.lazy.as_ref().unwrap().claims.load(Ordering::SeqCst), 1);
        // Mic-up drops the claimed talker + frees the lock.
        svc.remove_direction(&e, 1, Direction::Talk).await;
        assert_eq!(
            sess.lazy.as_ref().unwrap().releases.load(Ordering::SeqCst),
            1
        );
        assert!(!e.talk_owned().await);
        // Second hold claims afresh.
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        assert_eq!(sess.lazy.as_ref().unwrap().claims.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn lazy_claim_death_releases_owner() {
        let sess = lazy_session(TalkClaim::Ready);
        let dead_tx = sess.lazy.as_ref().unwrap().dead_tx.clone();
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut ctrl = match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Open(_, _, rx) => rx,
            other => panic!("expected open, got {other:?}"),
        };
        // A stale-generation death ⊥ releases (V275 scoping).
        dead_tx.send(9).unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(e.talk_owned().await);
        // The held claim's death ⇒ lock release + implied talk-end.
        dead_tx.send(1).unwrap();
        let mut saw_error = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while let Ok(Ok(msg)) = tokio::time::timeout_at(deadline, ctrl.recv()).await {
            if msg.contains("talk claim lost") {
                let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
                assert_eq!(v["direction"], "talk");
                saw_error = true;
                break;
            }
        }
        assert!(saw_error);
        assert!(!e.talk_owned().await);
    }

    #[tokio::test]
    async fn stale_claim_drops_talker_no_zombie() {
        let gate = Arc::new(tokio::sync::Notify::new());
        let sess = lazy_session(TalkClaim::Ready);
        *sess.lazy.as_ref().unwrap().gate.lock().await = Some(gate.clone());
        let (dead_tx, dead_rx) = watch::channel(false);
        *sess.dead.lock().unwrap() = Some(dead_rx);
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        // Consumer 2 holds the session via listen.
        match svc
            .attach(&e, &mid(), 2, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        // Consumer 1's talk attach claims — the stub blocks on the gate.
        let (svc2, e2, dt2) = (svc.clone(), e.clone(), drop_tx.clone());
        let attach_task = tokio::spawn(async move {
            svc2.attach(&e2, &mid(), 1, Direction::Talk, &[], &dt2)
                .await
        });
        // Wait for the in-flight claim, then kill the session.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while sess.lazy.as_ref().unwrap().claims.load(Ordering::SeqCst) == 0 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "claim never started"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        dead_tx.send(true).unwrap();
        gate.notify_one();
        match attach_task.await.unwrap() {
            Attach::Retryable(_) => {}
            other => panic!("expected Retryable, got {other:?}"),
        }
        // ⊥ zombie — lock released, claim's talker dropped.
        assert!(!e.talk_owned().await);
        assert_eq!(
            sess.lazy.as_ref().unwrap().releases.load(Ordering::SeqCst),
            1
        );
    }

    #[tokio::test]
    async fn single_flight_share() {
        let sess = ok_session(true, true);
        let client = Arc::new(StubClient {
            session: Ok(sess),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        for i in 1..=2u64 {
            match svc
                .attach(&e, &mid(), i, Direction::Listen, &[], &drop_tx())
                .await
            {
                Attach::Open(caps, pcm, _ctrl) => {
                    assert!(caps.listen);
                    assert!(pcm.is_some());
                }
                _ => panic!("expected open"),
            }
        }
        assert_eq!(e.consumer_count().await, 2);
        // One camera session despite two consumers.
        // (opens counted via client)
    }

    #[tokio::test]
    async fn talk_lock_busy() {
        let client = Arc::new(StubClient {
            session: Ok(ok_session(true, true)),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let first = svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx())
            .await;
        assert!(matches!(first, Attach::Open(..)));
        let mut busy_ctrl = match svc
            .attach(&e, &mid(), 2, Direction::Talk, &[], &drop_tx())
            .await
        {
            Attach::Busy(rx) => rx,
            other => panic!("expected busy, got {other:?}"),
        };
        assert_eq!(e.consumer_count().await, 1, "busy denial stays unregistered");
        assert!(!e.has_interest(2).await);
        svc.remove_direction(&e, 1, Direction::Talk).await;
        let msg = tokio::time::timeout(Duration::from_secs(2), busy_ctrl.recv())
            .await
            .expect("release caps within 2s")
            .expect("ctrl channel");
        let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
        assert_eq!(v["type"], "caps");
        assert_eq!(v["talkFree"], true);
        let third = svc
            .attach(&e, &mid(), 2, Direction::Talk, &[], &drop_tx())
            .await;
        assert!(matches!(third, Attach::Open(..)));
    }

    #[tokio::test]
    async fn persisted_mark_blocks_attach() {
        let client = Arc::new(StubClient {
            session: Ok(ok_session(true, true)),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let marks = vec!["talk".to_owned()];
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &marks, &drop_tx())
            .await
        {
            Attach::Unsupported => {}
            _ => panic!("expected unsupported"),
        }
        // Mark short-circuit happens before the camera — no open.
        assert_eq!(client.opens.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn consumer_bound_refuses() {
        let client = Arc::new(StubClient {
            session: Ok(ok_session(true, true)),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        for i in 0..MAX_CONSUMERS as u64 {
            assert!(matches!(
                svc.attach(&e, &mid(), i, Direction::Listen, &[], &drop_tx())
                    .await,
                Attach::Open(..)
            ));
        }
        let over = svc
            .attach(
                &e,
                &mid(),
                MAX_CONSUMERS as u64,
                Direction::Listen,
                &[],
                &drop_tx(),
            )
            .await;
        assert!(matches!(over, Attach::Full));
    }

    #[tokio::test]
    async fn last_detach_closes_session() {
        let sess = ok_session(true, true);
        let client = Arc::new(StubClient {
            session: Ok(sess.clone()),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        _ = svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx())
            .await;
        svc.detach(&e, 1).await;
        assert_eq!(sess.closed.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn talk_only_session_errors_listen() {
        let client = Arc::new(StubClient {
            session: Ok(ok_session(false, true)),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        // want_talk open lands talk-only; a listen ctrl errors.
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx())
            .await
        {
            Attach::Open(caps, _, _ctrl) => {
                assert!(!caps.listen && caps.talk);
            }
            _ => panic!("expected open"),
        }
        match svc
            .attach(&e, &mid(), 2, Direction::Listen, &[], &drop_tx())
            .await
        {
            Attach::Unserved(_) => {}
            _ => panic!("expected unserved"),
        }
    }

    #[tokio::test]
    async fn non_owner_talk_drops() {
        let sess = ok_session(true, true);
        let client = Arc::new(StubClient {
            session: Ok(sess.clone()),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        // consumer 1 owns talk; consumer 2's frames drop.
        _ = svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx())
            .await;
        _ = svc
            .attach(&e, &mid(), 2, Direction::Listen, &[], &drop_tx())
            .await;
        e.talk(2, &[1, 2, 3]).await.unwrap();
        assert!(sess.talked.lock().await.is_empty());
        e.talk(1, &[4, 5]).await.unwrap();
        assert_eq!(sess.talked.lock().await.len(), 2);
    }

    #[tokio::test]
    async fn capability_marks_persist_session_marks_dont() {
        let sess = Arc::new(StubSession {
            caps: AudioCaps {
                listen: true,
                talk: false,
            },
            marks: vec![
                (Direction::Talk, FaultClass::Capability),
                (Direction::Listen, FaultClass::Session),
            ],
            talked: Mutex::new(Vec::new()),
            closed: AtomicUsize::new(0),
            dead: std::sync::Mutex::new(None),
            dead_keep: watch::channel(false).0,
            lazy: None,
            lazy_listen: None,
            advisory: None,
        });
        let client = Arc::new(StubClient {
            session: Ok(sess),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, persisted, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        _ = svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx())
            .await;
        assert_eq!(persisted.lock().await.len(), 1);
        assert_eq!(persisted.lock().await[0].1, vec!["talk".to_owned()]);
        // Session mark lives in the entry, not the persist sink.
        assert!(e.session_marks().await.contains(&"listen".to_owned()));
    }

    #[tokio::test]
    async fn open_fault_fans_out_to_joiners() {
        let gate = Arc::new(tokio::sync::Notify::new());
        let client = Arc::new(StubClient {
            session: Err(Error::Unsupported(Direction::Listen)),
            opens: AtomicUsize::new(0),
            gate: Some(gate.clone()),
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let svc2 = svc.clone();
        let e2 = e.clone();
        let j = tokio::spawn(async move {
            svc2.attach(&e2, &mid(), 2, Direction::Listen, &[], &drop_tx())
                .await
        });
        // Let j win the open and park on the gate, then release it
        // before attaching — a single-threaded runtime would
        // deadlock if attach awaited first.
        tokio::task::yield_now().await;
        gate.notify_waiters();
        let first = svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx())
            .await;
        let second = j.await.unwrap();
        assert!(matches!(first, Attach::Fault(_)));
        assert!(matches!(second, Attach::Fault(_)));
    }

    #[tokio::test]
    async fn token_single_use_and_ttl() {
        let (svc, _, _) = svc(Arc::new(StubClient {
            session: Ok(ok_session(true, true)),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        }));
        let t = svc.mint_token(mid()).await;
        assert_eq!(svc.consume_token(&t).await, Some(mid()));
        // Single-use — second consume fails.
        assert_eq!(svc.consume_token(&t).await, None);
        assert_eq!(svc.consume_token("bogus").await, None);
    }

    #[tokio::test]
    async fn want_talk_derives_from_persisted_marks_not_direction() {
        let client = Arc::new(StubClient {
            session: Ok(ok_session(true, true)),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());

        // A listen attach on an unmarked monitor still opens
        // want_talk — sendonly ⊥ addable mid-session.
        let e = entry_of(&svc, &client);
        _ = svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx())
            .await;
        // Talk marked persisted → the open skips sendonly.
        let e2 = entry_of(&svc, &client);
        _ = svc
            .attach(
                &e2,
                &mid(),
                2,
                Direction::Listen,
                &["talk".to_owned()],
                &drop_tx(),
            )
            .await;
        assert_eq!(*client.want_talk.lock().await, vec![true, false]);
    }

    #[tokio::test]
    async fn talk_release_broadcasts_caps() {
        let client = Arc::new(StubClient {
            session: Ok(ok_session(true, true)),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let Attach::Open(_, _, mut ctrl1) = svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx())
            .await
        else {
            panic!("expected open")
        };
        let Attach::Open(_, _, mut ctrl2) = svc
            .attach(&e, &mid(), 2, Direction::Listen, &[], &drop_tx())
            .await
        else {
            panic!("expected open")
        };
        svc.remove_direction(&e, 1, Direction::Talk).await;
        for rx in [&mut ctrl1, &mut ctrl2] {
            let msg = rx.recv().await.unwrap();
            let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
            assert_eq!(v["type"], "caps");
            assert_eq!(v["talkFree"], true);
        }
    }

    #[tokio::test]
    async fn session_death_drops_consumers_with_error_1000() {
        let (dead_tx, dead_rx) = watch::channel(false);
        let sess = ok_session(true, false);
        *sess.dead.lock().unwrap() = Some(dead_rx);
        let client = Arc::new(StubClient {
            session: Ok(sess.clone()),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, mut drop_rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            _ => panic!("expected open"),
        }
        dead_tx.send(true).unwrap();
        match tokio::time::timeout(std::time::Duration::from_secs(2), drop_rx.recv())
            .await
            .unwrap()
        {
            Some(ConsumerDrop::Error(_, 1000)) => {}
            other => panic!("expected error+close(1000), got {other:?}"),
        }
        // Session was torn down — the entry's slot is closed.
        assert!(sess.closed.load(Ordering::SeqCst) > 0);
    }
    /// Served-direction names in `entry.persisted` are removed via
    /// the unmark sink (raw-patch) + purged from the mirror —
    /// BEFORE any new-mark persist lands (V281 sequencing).
    #[tokio::test]
    async fn do_open_unmarks_served_persisted_names() {
        let sess = Arc::new(StubSession {
            caps: AudioCaps {
                listen: true,
                talk: true,
            },
            marks: Vec::new(),
            talked: Mutex::new(Vec::new()),
            closed: AtomicUsize::new(0),
            dead: std::sync::Mutex::new(None),
            dead_keep: watch::channel(false).0,
            lazy: None,
            lazy_listen: None,
            advisory: None,
        });
        let client = Arc::new(StubClient {
            session: Ok(sess),
            opens: AtomicUsize::new(0),
            gate: None,
            want_talk: Mutex::new(Vec::new()),
        });
        let (svc, persisted, unmarked) = svc(client.clone());
        let e = entry_of(&svc, &client);
        e.persisted.lock().await.insert("talk".to_owned());
        // Attach listen against a persisted `talk` mark — the
        // direction isn't gated, the open heals it.
        _ = svc
            .attach(
                &e,
                &mid(),
                1,
                Direction::Listen,
                &["talk".to_owned()],
                &drop_tx(),
            )
            .await;
        assert_eq!(
            unmarked.lock().await.as_slice(),
            &[(mid(), vec!["talk".to_owned()])]
        );
        assert!(!e.persisted.lock().await.contains("talk"));
        assert!(persisted.lock().await.is_empty());
    }

    /// V283 — a listen-claim fault is non-fatal: the attach still
    /// opens (parked broadcast), the `error` rides the ctrl, and
    /// no mark lands.
    #[tokio::test]
    async fn listen_claim_fault_opens_with_error_ctrl() {
        let sess = listen_lazy_session(true);
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(caps, pcm, mut ctrl) => {
                assert!(caps.listen);
                assert!(pcm.is_some());
                let msg = tokio::time::timeout(Duration::from_secs(2), ctrl.recv())
                    .await
                    .expect("error ctrl within 2s")
                    .expect("ctrl channel");
                assert!(msg.contains("\"error\""), "{msg}");
                let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
                assert_eq!(v["direction"], "listen");
            }
            other => panic!("expected open, got {other:?}"),
        }
        let l = sess.lazy_listen.as_ref().unwrap();
        assert_eq!(l.claims.load(Ordering::SeqCst), 1);
        assert_eq!(l.interest.load(Ordering::SeqCst), 1);
        assert!(e.session_marks.lock().await.is_empty(), "⊥ mark");
    }




    /// Oracle-healed persisted marks produce truthful post-install
    /// caps: consumers must not retain a stale unsupported mark or a
    /// pre-install all-false caps shape.
    #[tokio::test]
    async fn served_mark_heal_broadcasts_installed_caps() {
        let sess = ok_session(true, true);
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let mut ctrl = e.ctrl_tx.subscribe();
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(
                &e,
                &mid(),
                1,
                Direction::Talk,
                &["listen".to_owned()],
                &drop_tx,
            )
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut healed = false;
        while tokio::time::Instant::now() < deadline && !healed {
            let Ok(msg) = tokio::time::timeout_at(deadline, ctrl.recv()).await else {
                break;
            };
            let Ok(msg) = msg else { continue };
            let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
            if v["type"] == "caps" {
                healed = v["listen"] == true
                    && v["talk"] == true
                    && !v["unsupported"]
                        .as_array()
                        .is_some_and(|m| m.iter().any(|x| x == "listen"));
            }
        }
        assert!(healed, "post-install caps must report served directions without healed mark");
    }

    /// Sole-owner WS detach broadcasts a truthful free lock before
    /// idle teardown can collapse caps to all-false.
    #[tokio::test]
    async fn sole_owner_detach_broadcasts_talk_free_before_teardown() {
        let sess = ok_session(true, true);
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let mut ctrl = e.ctrl_tx.subscribe();
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        while ctrl.try_recv().is_ok() {}
        svc.detach(&e, 1).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut saw_free = false;
        while tokio::time::Instant::now() < deadline && !saw_free {
            let Ok(msg) = tokio::time::timeout_at(deadline, ctrl.recv()).await else {
                break;
            };
            let Ok(msg) = msg else { continue };
            let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
            saw_free |= v["type"] == "caps" && v["talkFree"] == true;
        }
        assert!(saw_free, "detach must broadcast talkFree true before teardown");
    }

    /// A lazy talker can die after install but before attach records
    /// the claim generation. The early death must be replayed when
    /// registration completes rather than dropped as a generation
    /// mismatch.
    #[tokio::test]
    async fn talk_death_before_generation_registration_is_not_lost() {
        let sess = ok_session(true, true);
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        e.register(
            1,
            Interest {
                listen: false,
                talk: true,
            },
            &drop_tx,
        )
        .await;
        assert!(e.try_take_talk(1).await);
        e.talker_died(7).await;
        assert!(
            e.owns_talk(1).await,
            "unregistered early death must stay pending, not revoke blindly"
        );
        e.record_claim_gen(7).await;
        assert!(!e.owns_talk(1).await, "registered pending death revokes owner");
        assert!(
            !e.has_interest(1).await,
            "registered pending death removes talk interest"
        );
    }

    /// One websocket consumer can hold both directions. Attaching
    /// the second direction preserves the first; stopping the second
    /// leaves the original talk hold intact.
    #[tokio::test]
    async fn second_direction_attach_preserves_first_interest() {
        let sess = ok_session(true, true);
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected talk open, got {other:?}"),
        }
        match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected listen open, got {other:?}"),
        }
        {
            let consumers = e.consumers.lock().await;
            let c = consumers.get(&1).expect("consumer registered");
            assert!(c.interest.talk, "listen attach must preserve talk interest");
            assert!(c.interest.listen, "listen interest installed");
        }
        svc.remove_direction(&e, 1, Direction::Listen).await;
        assert!(e.has_interest(1).await, "talk interest keeps consumer attached");
        assert!(e.owns_talk(1).await, "talk lock survives listen-stop");
    }

    /// A dead/replaced open never grants talk: the tentative lock
    /// unwinds and the attach surfaces a retryable session error.
    #[tokio::test]
    async fn dead_open_session_faults_talk_attach() {
        let sess = ok_session(true, true);
        let (dead_tx, dead_rx) = watch::channel(false);
        *sess.dead.lock().unwrap() = Some(dead_rx);
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (pcm_tx, _) = broadcast::channel(1);
        let open = Arc::new(OpenSession {
            session: sess.clone(),
            caps: sess.caps(),
            pcm_tx,
            _pump: tokio::spawn(async {}),
            _death_watch: tokio::spawn(async {}),
        });
        *e.slot.write().await = SessionSlot::Open(open);
        dead_tx.send(true).unwrap();
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let attach = svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await;
        assert!(
            matches!(attach, Attach::Retryable(ref msg) if msg.contains("talk unavailable")),
            "{attach:?}"
        );
        assert!(!e.talk_owned().await, "dead-session grant must release the lock");
    }

    /// An all-caps-faulted open with an operator advisory carries
    /// that exact explanation through the direction fault (⊥ the
    /// generic unavailable string).
    #[tokio::test]
    async fn caps_fault_uses_open_advisory() {
        let sess = advisory_session("v380 dialect >=31: AES-media unavailable");
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Talk, &[], &drop_tx)
            .await
        {
            Attach::Unserved(msg) => assert_eq!(
                msg, "v380 dialect >=31: AES-media unavailable",
                "unserved must preserve the operator advisory"
            ),
            other => panic!("expected unserved, got {other:?}"),
        }
    }

    /// A wedged listen claim never stalls the websocket attach: the
    /// consumer attaches to the parked broadcast, while the async
    /// claim fault still errors the ctrl.
    #[tokio::test]
    async fn wedged_listen_claim_does_not_stall_attach() {
        let sess = listen_lazy_session(true);
        let gate = Arc::new(tokio::sync::Notify::new());
        *sess.lazy_listen.as_ref().unwrap().gate.lock().await = Some(gate.clone());
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let attach = tokio::time::timeout(
            Duration::from_millis(100),
            svc.attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx),
        )
        .await
        .expect("attach must not await the listen claim");
        let mut ctrl = match attach {
            Attach::Open(.., ctrl) => ctrl,
            other => panic!("expected open, got {other:?}"),
        };
        gate.notify_one();
        let msg = tokio::time::timeout(Duration::from_secs(2), ctrl.recv())
            .await
            .expect("claim fault ctrl within 2s")
            .expect("ctrl channel");
        assert!(msg.contains("listen unavailable"), "{msg}");
    }

    /// V280 — a non-fatal open verdict errors the ctrl once per
    /// attach (the `do_open` broadcast precedes this consumer's
    /// subscribe, so `attach` re-emits).
    #[tokio::test]
    async fn open_advisory_errors_ctrl() {
        let sess = advisory_session("v380: creds failed");
        let client = stub_client(sess);
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(_, _, mut ctrl) => {
                let msg = tokio::time::timeout(Duration::from_secs(2), ctrl.recv())
                    .await
                    .expect("error ctrl within 2s")
                    .expect("ctrl channel");
                assert!(
                    msg.contains("\"error\"") && msg.contains("v380: creds failed"),
                    "{msg}"
                );
            }
            other => panic!("expected open, got {other:?}"),
        }
    }

    /// V283 — last detach releases the claim; a re-attach re-claims.
    #[tokio::test]
    async fn listen_reattach_reclaims() {
        let sess = listen_lazy_session(false);
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        let l = sess.lazy_listen.as_ref().unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while l.claims.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("first async claim within 2s");
        svc.detach(&e, 1).await;
        assert_eq!(
            l.interest.load(Ordering::SeqCst),
            0,
            "detach mirrors the interest drop"
        );
        match svc
            .attach(&e, &mid(), 2, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(..) => {}
            other => panic!("expected open, got {other:?}"),
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while l.claims.load(Ordering::SeqCst) < 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("re-attach re-claims within 2s");
        svc.detach(&e, 2).await;
    }

    /// V283 — a shared listen claim counts every interested
    /// consumer: a mid-set detach keeps the conn; the last one
    /// releases it.
    #[tokio::test]
    async fn listen_interest_counts_shared_consumers() {
        let sess = listen_lazy_session(false);
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        for consumer in 1..=2 {
            match svc
                .attach(&e, &mid(), consumer, Direction::Listen, &[], &drop_tx)
                .await
            {
                Attach::Open(..) => {}
                other => panic!("expected open, got {other:?}"),
            }
        }
        let l = sess.lazy_listen.as_ref().unwrap();
        assert_eq!(l.interest.load(Ordering::SeqCst), 2);
        svc.remove_direction(&e, 1, Direction::Listen).await;
        assert_eq!(
            l.interest.load(Ordering::SeqCst),
            1,
            "one listener left — conn stays"
        );
        svc.remove_direction(&e, 2, Direction::Listen).await;
        assert_eq!(
            l.interest.load(Ordering::SeqCst),
            0,
            "last detach releases the claim"
        );
    }

    /// V283 — the bad-media signal marks `listen` session-classed +
    /// errors the ctrl (⊥ session death, ⊥ silent drop).
    #[tokio::test]
    async fn listen_bad_media_marks_session() {
        let sess = listen_lazy_session(false);
        let client = stub_client(sess.clone());
        let (svc, _, _) = svc(client.clone());
        let e = entry_of(&svc, &client);
        let (drop_tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut ctrl = match svc
            .attach(&e, &mid(), 1, Direction::Listen, &[], &drop_tx)
            .await
        {
            Attach::Open(.., ctrl) => ctrl,
            other => panic!("expected open, got {other:?}"),
        };
        sess.lazy_listen
            .as_ref()
            .unwrap()
            .bad_tx
            .send(true)
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if e.session_marks.lock().await.contains("listen") {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("session mark within 2s");
        // The error + caps follow the mark.
        let mut saw_error = false;
        let mut saw_caps = false;
        for _ in 0..4 {
            let Ok(Ok(msg)) = tokio::time::timeout(Duration::from_secs(2), ctrl.recv()).await
            else {
                break;
            };
            if msg.contains("\"error\"") {
                let v: serde_json::Value = serde_json::from_str(&msg).unwrap();
                assert_eq!(v["direction"], "listen");
                saw_error = true;
            }
            saw_caps |= msg.contains("\"listen\"") && msg.contains("caps");
            if saw_error && saw_caps {
                break;
            }
        }
        assert!(saw_error && saw_caps, "error ctrl + caps broadcast");
        assert!(!sess.marks().iter().any(|(d, _)| *d == Direction::Listen));
    }
}
