// SPDX-License-Identifier: GPL-2.0-or-later

//! Session orchestration — `open(want_talk)` runs
//! `OPTIONS → DESCRIBE → SETUP(audio only) → PLAY`, wires the
//! RTP pump (recv) + pacer (talk) + keepalive, and surfaces
//! `AudioCaps` + direction marks.
//!
//! Negotiation rules (V257):
//! - `Require: www.onvif.org/ver20/backchannel` rides DESCRIBE,
//!   the sendonly SETUP, PLAY, and TEARDOWN — never the recvonly
//!   SETUP;
//! - `551`/Require rejection ⇒ untagged re-DESCRIBE →
//!   listen-only + talk mark candidate; a tagged 2xx SDP is
//!   authoritative and reused (some firmwares allow one
//!   DESCRIBE per connection);
//! - `a=sendonly` = talk, `a=recvonly` = listen, `a=sendrecv` =
//!   both, directionless = listen-only, `a=inactive` = session-only.

use crate::{
    ArcAudioSession, AudioCaps, AudioClient, AudioSession, Direction, Error, FaultClass, PcmChunk,
    TalkClaim, g711, rtp,
    rtsp::{Interleaved, RtspClient},
    sdp::{self, AudioMedia},
};
use async_trait::async_trait;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::{Mutex, Notify, broadcast, mpsc, watch};

/// Whole `open` handshake budget (V256 — incl. the VIGI probe the
/// talk path may add).
const OPEN_BUDGET: Duration = Duration::from_secs(10);
/// Per-request socket wait inside the handshake.
const REQ_TIMEOUT: Duration = Duration::from_secs(4);
/// ONVIF backchannel tag.
const REQUIRE: &str = "www.onvif.org/ver20/backchannel";
/// Keepalive bound — OPTIONS goes out at half the negotiated
/// `Session` timeout, capped here when the server omits one.
const DEFAULT_SESSION_TIMEOUT: Duration = Duration::from_secs(30);
/// 20 ms of 8 kHz mono PCM.
const FRAME_SAMPLES: usize = 160;
/// Talk queue bound — 400 ms of 8 kHz audio (V258 drop-oldest); sized
/// over the worst-case client capture burst (a 256 ms callback
/// lands ~13×20 ms frames at once).
const TALK_QUEUE_SAMPLES: usize = 3200;

/// Push talk PCM under a duration bound. Chunk count alone is ⊥ a
/// latency bound because WS clients control chunk size; excess age
/// drops oldest-first, including the oldest tail of an oversized
/// incoming chunk.
fn push_talk_chunk(q: &mut VecDeque<PcmChunk>, pcm: &[i16]) {
    if pcm.is_empty() {
        return;
    }
    let newest_start = pcm.len().saturating_sub(TALK_QUEUE_SAMPLES);
    let incoming = &pcm[newest_start..];
    let mut excess = (q.iter().map(Vec::len).sum::<usize>() + incoming.len())
        .saturating_sub(TALK_QUEUE_SAMPLES);
    while excess > 0 {
        let Some(oldest) = q.front_mut() else {
            break;
        };
        if oldest.len() <= excess {
            excess -= oldest.len();
            q.pop_front();
        } else {
            oldest.drain(..excess);
            excess = 0;
        }
    }
    q.push_back(incoming.to_vec());
}

/// Take exactly up to `n` samples in queue order, splitting the front
/// chunk when needed. V380 assembles blocks directly from the bounded
/// queue so no hidden staging buffer can exceed the 400 ms posture.
fn take_talk_samples(q: &mut VecDeque<PcmChunk>, n: usize) -> PcmChunk {
    let mut out = Vec::with_capacity(n);
    while out.len() < n {
        let need = n - out.len();
        let Some(front) = q.front_mut() else {
            break;
        };
        if front.len() <= need {
            out.append(front);
            q.pop_front();
        } else {
            out.extend(front.drain(..need));
        }
    }
    out
}

/// Listen broadcast depth.
const PCM_BROADCAST: usize = 16;

/// `AudioClient` over a raw RTSP session.
pub struct RtspAudioClient {
    url: url::Url,
    /// V265 fallback — `subStream`; `None` when it names the same
    /// endpoint as `url`.
    alt_url: Option<url::Url>,
    /// V380 probe inputs resolved live from `Config` at open —
    /// a `MonitorConfig` re-read on every `open` call (the entry
    /// may outlive a settings save).
    cfg: crate::service::CfgAccessor,
}

/// Creds-free endpoint identity — host, effective port, path,
/// query. A `subStream` equal to `mainStream` is no fallback.
fn same_endpoint(a: &url::Url, b: &url::Url) -> bool {
    a.host_str() == b.host_str()
        && a.port_or_known_default().unwrap_or(554) == b.port_or_known_default().unwrap_or(554)
        && a.path() == b.path()
        && a.query() == b.query()
}

impl RtspAudioClient {
    /// New client for a monitor's stream URLs (creds ride each
    /// URL's own userinfo); `alt` retries the open on a `429`,
    /// `cfg` resolves V380 probe inputs inside `open`.
    #[must_use]
    pub fn new(url: url::Url, alt: Option<url::Url>, cfg: crate::service::CfgAccessor) -> Self {
        let alt_url = alt.filter(|a| !same_endpoint(&url, a));
        Self { url, alt_url, cfg }
    }

    /// Camera host for the VIGI `:8800` probe (T142).
    #[must_use]
    pub fn host(&self) -> Option<&str> {
        self.url.host_str()
    }
}

#[async_trait]
impl AudioClient for RtspAudioClient {
    async fn open(&self, want_talk: bool) -> Result<ArcAudioSession, Error> {
        for (attempt, url) in std::iter::once(&self.url)
            .chain(self.alt_url.iter())
            .enumerate()
        {
            match tokio::time::timeout(OPEN_BUDGET, self.open_inner(url, want_talk, attempt > 0))
                .await
            {
                // A saturated primary fully released → retry once on
                // the alternate; a 429 there propagates as-is.
                Ok(Err(Error::StreamLimit)) if attempt == 0 && self.alt_url.is_some() => {}
                Ok(r) => return r,
                Err(_) => return Err(Error::Timeout("session open")),
            }
        }
        unreachable!()
    }
}

/// One selected track's wire binding.
#[derive(Clone)]
struct Binding {
    channel: u8,
    codec: sdp::Codec,
    pt: u8,
}

/// Outcome of the DESCRIBE phase.
struct Described {
    sdp: sdp::Sdp,
    /// Backchannel `Require` negotiated — the tag rides PLAY and
    /// TEARDOWN (never the recvonly SETUP).
    tagged: bool,
}

impl RtspAudioClient {
    /// One full negotiate on `url` — `alt` marks the V265 retry,
    /// whose capability observations stay session-only (V266).
    /// A pre-selection RTSP fault demotes to the private-protocol
    /// arm rather than killing the open (V278); `429`/`StreamLimit`
    /// propagates to the alt retry unprobed.
    #[allow(clippy::too_many_lines)]
    async fn open_inner(
        &self,
        url: &url::Url,
        want_talk: bool,
        alt: bool,
    ) -> Result<ArcAudioSession, Error> {
        // Probe budget shares this URL's open window — a mid-arm
        // exhaustion maps to ⊥-V380, ⊥ a second window.
        let deadline = tokio::time::Instant::now() + OPEN_BUDGET;

        let phase = async {
            let mut client = RtspClient::connect(url).await?;
            // Liveness probe — any response proves the RTSP stack;
            // a `429` is the saturation signal the retry acts on.
            let resp = timed(client.request("OPTIONS", client.base(), &[])).await?;
            if resp.status == 429 {
                return Err(Error::StreamLimit);
            }
            let described = describe(&client, url, want_talk).await?;
            let media_rx = client
                .take_media()
                .ok_or_else(|| Error::Protocol("media channel already taken".into()))?;
            Ok((client, described, media_rx))
        }
        .await;

        let (mut rtsp_client, described, media_rx, orig_fault) = match phase {
            Ok((c, d, r)) => (Some(c), Some(d), Some(r), None),
            Err(Error::StreamLimit) => return Err(Error::StreamLimit),
            Err(e) => (None, None, None, Some(e)),
        };

        // Track selection + marks — the fault arm starts markless.
        let (listen_sel, talk_sel, mut marks) = match &described {
            Some(d) => select(&d.sdp, want_talk),
            None => (None, None, Vec::new()),
        };

        // VIGI :8800 talk fallback (V259) — ONVIF yielded no talk
        // track on a want_talk open ⇒ unconditional probe; outcome
        // decides the talk mark's class. Capability-only under V275:
        // a `Ready` talker is dropped immediately (the slot frees —
        // claims happen per hold), a `-52405` grant still proves the
        // protocol. The fault arm evaluates it before V380 (V278).
        let vigi = if want_talk && talk_sel.is_none() {
            probe_vigi(url, &mut marks).await
        } else {
            VigiOut::NotProbed
        };
        let vigi_claim = match &vigi {
            VigiOut::Served(c) => Some(VigiClaim {
                host: c.host.clone(),
                user: c.user.clone(),
                pass: c.pass.clone(),
            }),
            _ => None,
        };

        // V380 fallback (V278) — a wanted direction uncovered AND
        // the VIGI dialect ⊥-proven (absent, Refused, Unreachable —
        // a `Ready`/`Busy` settle proves VIGI owns `:8800`).
        let uncovered = listen_sel.is_none() || (want_talk && talk_sel.is_none());
        let v380 = if uncovered && !matches!(vigi, VigiOut::Served(_)) {
            let cfg = (self.cfg)().await;
            probe_v380(url, &cfg, deadline).await
        } else {
            V380Out::Skipped
        };
        let (v380_serves_listen, v380_serves_talk, v380_compose, v380_claim) = apply_v380(
            &v380,
            &vigi,
            listen_sel.is_none(),
            talk_sel.is_none() && vigi_claim.is_none(),
            &mut marks,
        );

        // Compose gate — anything negotiated ∨ lazily claimed ∨
        // oracle-minted keeps the session alive.
        let rtsp_composed = listen_sel.is_some() || talk_sel.is_some() || vigi_claim.is_some();
        if !rtsp_composed && !v380_compose {
            if let Some(c) = &mut rtsp_client {
                c.close();
            }
            // A creds/result verdict carries its message; the fault
            // arm otherwise propagates the original fault (V278).
            if let V380Out::Creds(m) = v380 {
                return Err(Error::Protocol(m));
            }
            if let Some(f) = orig_fault {
                return Err(f);
            }
            return Err(Error::Protocol("no usable audio path".into()));
        }

        // A selection-arm pure-V380 compose owns ⊥ RTSP session —
        // the conn closes post-`select` (V278); mixed composes keep
        // it for the negotiated direction.
        if !rtsp_composed && orig_fault.is_none() {
            if let Some(c) = rtsp_client.take() {
                c.close();
            }
        }
        let client = rtsp_client.map(Arc::new);

        // SETUP each selected track on fresh channel pairs. A
        // `sendrecv` line serving both directions is SETUP'd once —
        // one control URL owns both bindings. ⊥-RTSP arms (fault,
        // pure-V380) skip SETUP/PLAY entirely.
        let (session_id, listen, talk) = match (&client, &described) {
            (Some(c), Some(d)) => setup_tracks(c, d, listen_sel, talk_sel).await?,
            _ => (String::new(), None, None),
        };

        // PLAY the aggregate control URL — only when a track was
        // SETUP'd; a pure private-protocol session owns no RTSP
        // session.
        let mut keepalive = DEFAULT_SESSION_TIMEOUT;
        if let (Some(c), Some(d)) = (&client, &described) {
            if listen.is_some() || talk.is_some() {
                let session_hdr = ("Session", session_id.as_str());
                let require_hdr = ("Require", REQUIRE);
                let mut extra = vec![session_hdr];
                if d.tagged {
                    extra.push(require_hdr);
                }
                let resp = timed(c.request("PLAY", &d.sdp.control, &extra)).await?;
                if resp.status == 429 {
                    release(c, &d.sdp.control, &session_id).await;
                    return Err(Error::StreamLimit);
                }
                if resp.status / 100 != 2 {
                    release(c, &d.sdp.control, &session_id).await;
                    return Err(Error::Protocol(format!("PLAY status {}", resp.status)));
                }
                keepalive = session_timeout(&resp);
            }
        }

        // V266 — capability faults learned on the alternate URL
        // disprove that URL only; downgrade them session-only so
        // they never persist `audio.unsupported`.
        if alt {
            for (_, class) in &mut marks {
                if *class == FaultClass::Capability {
                    *class = FaultClass::Session;
                }
            }
        }

        let (control, tagged) =
            described.map_or((String::new(), false), |d| (d.sdp.control, d.tagged));
        // V280 — a creds/result verdict composing alongside
        // negotiated directions is non-fatal: the session carries
        // it as a one-shot advisory (`error` ctrl on open).
        let advisory = match &v380 {
            V380Out::Creds(m) => Some(m.clone()),
            V380Out::Dialect31 => Some("v380 dialect >=31: AES-media unavailable".to_owned()),
            _ => None,
        };
        Ok(RtspSession::start(
            client,
            session_id,
            control,
            tagged,
            keepalive,
            listen,
            talk,
            vigi_claim,
            v380_claim.map(|claim| ComposedV380 {
                claim,
                serves_listen: v380_serves_listen,
                serves_talk: v380_serves_talk,
            }),
            media_rx,
            marks,
            advisory,
        ))
    }
}

/// Bound one request wait.
async fn timed<F, T>(f: F) -> Result<T, Error>
where
    F: std::future::Future<Output = Result<T, Error>>,
{
    match tokio::time::timeout(REQ_TIMEOUT, f).await {
        Ok(r) => r,
        Err(_) => Err(Error::Timeout("rtsp request")),
    }
}

/// Best-effort release — `TEARDOWN` when a `Session` was issued,
/// then socket close. The reader aborts on drop regardless; this
/// adds the graceful peer notification where possible.
async fn release(client: &RtspClient, control: &str, session_id: &str) {
    if !session_id.is_empty() {
        _ = timed(client.request("TEARDOWN", control, &[("Session", session_id)])).await;
    }
    client.close();
}

/// DESCRIBE (+`Require` when `want_talk`); a tagged 2xx SDP is
/// reused, the `551`/Require-rejection carries no SDP and retries
/// untagged.
async fn describe(
    client: &RtspClient,
    base: &url::Url,
    want_talk: bool,
) -> Result<Described, Error> {
    let accept = ("Accept", "application/sdp");
    if want_talk {
        let resp =
            timed(client.request("DESCRIBE", client.base(), &[accept, ("Require", REQUIRE)]))
                .await?;
        if resp.status == 429 {
            return Err(Error::StreamLimit);
        }
        if resp.status / 100 == 2 {
            let sdp = parse_body(&resp, base)?;
            // A 2xx SDP is authoritative — a missing sendonly means
            // the server ignored Require, so reuse it rather than
            // re-DESCRIBE: VIGI firmware 400s ANY second DESCRIBE on
            // a connection (B118).
            let tagged = sdp
                .audio
                .iter()
                .any(|m| m.direction.talks() && !m.payloads.is_empty());
            return Ok(Described { sdp, tagged });
        }
        // 551 / Require rejection carries no SDP → untagged pass.
    }
    let resp = timed(client.request("DESCRIBE", client.base(), &[accept])).await?;
    if resp.status == 429 {
        return Err(Error::StreamLimit);
    }
    if resp.status / 100 != 2 {
        return Err(Error::Protocol(format!("DESCRIBE status {}", resp.status)));
    }
    Ok(Described {
        sdp: parse_body(&resp, base)?,
        tagged: false,
    })
}

fn parse_body(resp: &crate::rtsp::Response, base: &url::Url) -> Result<sdp::Sdp, Error> {
    let text =
        std::str::from_utf8(&resp.body).map_err(|_| Error::Protocol("non-utf8 sdp".into()))?;
    Ok(sdp::parse(text, base))
}

/// Track selection + direction marks — first usable track per
/// direction; mark classes per V260/V259.
fn select(
    s: &sdp::Sdp,
    want_talk: bool,
) -> (
    Option<&AudioMedia>,
    Option<&AudioMedia>,
    Vec<(Direction, FaultClass)>,
) {
    let usable = |talk: bool| {
        s.audio.iter().find(|m| {
            (if talk {
                m.direction.talks()
            } else {
                m.direction.listens()
            }) && !m.payloads.is_empty()
        })
    };
    let listen_sel = usable(false);
    let talk_sel = if want_talk { usable(true) } else { None };

    let mut marks = Vec::new();
    if listen_sel.is_none() {
        // A listenable-but-codec-less line ⇒ capability; an
        // all-inactive SDP ⇒ session-only; absent audio media ⇒
        // capability (absent m=audio ∀ the direction).
        let class = if s.audio.iter().any(|m| m.direction.listens()) {
            FaultClass::Capability
        } else if !s.audio.is_empty()
            && s.audio
                .iter()
                .all(|m| m.direction == sdp::SdpDirection::Inactive)
        {
            FaultClass::Session
        } else {
            FaultClass::Capability
        };
        marks.push((Direction::Listen, class));
    }
    if want_talk && talk_sel.is_none() {
        // sendonly offered but codec-less ⇒ capability; absent
        // sendonly ⇒ session-only — the VIGI probe decides
        // persistence (V259: `:8800` outcome rules).
        let class = if s.audio.iter().any(|m| m.direction.talks()) {
            FaultClass::Capability
        } else {
            FaultClass::Session
        };
        marks.push((Direction::Talk, class));
    }
    (listen_sel, talk_sel, marks)
}

/// SETUP each selected track on fresh channel pairs — a
/// `sendrecv` line serving both directions binds once (one
/// control URL owns both bindings). On failure the caller's
/// release is handled inside via the aggregate control URL.
async fn setup_tracks(
    client: &RtspClient,
    described: &Described,
    listen_sel: Option<&AudioMedia>,
    talk_sel: Option<&AudioMedia>,
) -> Result<(String, Option<Binding>, Option<Binding>), Error> {
    let mut session_id = String::new();
    let mut next_ch: u8 = 0;
    let mut listen: Option<Binding> = None;
    let mut talk: Option<Binding> = None;
    let same_media = match (listen_sel, talk_sel) {
        (Some(a), Some(b)) => a.control == b.control,
        _ => false,
    };
    for (sel, is_talk) in [(listen_sel, false), (talk_sel, true)] {
        let Some(m) = sel else { continue };
        if is_talk && same_media {
            talk.clone_from(&listen);
            continue;
        }
        let ch = next_ch;
        next_ch += 2;
        let codec = m.payloads[0].codec;
        let pt = m.payloads[0].pt;
        match setup(
            client,
            m,
            ch,
            described.tagged && (is_talk || same_media),
            &session_id,
        )
        .await
        {
            Ok(Some(id)) => session_id = id,
            Ok(None) => {}
            Err(e) => {
                release(client, &described.sdp.control, &session_id).await;
                return Err(e);
            }
        }
        let b = Binding {
            channel: ch,
            codec,
            pt,
        };
        if is_talk {
            talk = Some(b);
        } else {
            listen = Some(b);
        }
    }
    Ok((session_id, listen, talk))
}

/// One track's SETUP — TCP-interleaved channel pair; `Require`
/// only on the sendonly SETUP of a tagged session.
async fn setup(
    client: &RtspClient,
    m: &AudioMedia,
    channel: u8,
    require: bool,
    session_id: &str,
) -> Result<Option<String>, Error> {
    let transport = format!("RTP/AVP/TCP;unicast;interleaved={channel}-{}", channel + 1);
    let mut extra = vec![("Transport", transport.as_str())];
    if require {
        extra.push(("Require", REQUIRE));
    }
    if !session_id.is_empty() {
        extra.push(("Session", session_id));
    }
    let resp = timed(client.request("SETUP", &m.control, &extra)).await?;
    if resp.status == 429 {
        return Err(Error::StreamLimit);
    }
    if resp.status / 100 != 2 {
        return Err(Error::Protocol(format!("SETUP status {}", resp.status)));
    }
    if session_id.is_empty() {
        return Ok(resp
            .header("Session")
            .map(|s| s.split(';').next().unwrap_or("").trim().to_owned()));
    }
    Ok(None)
}

/// `Session` timeout negotiation → keepalive interval bound.
fn session_timeout(resp: &crate::rtsp::Response) -> Duration {
    resp.header("Session")
        .and_then(|s| s.split(';').nth(1))
        .and_then(|p| p.trim().strip_prefix("timeout="))
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map_or(DEFAULT_SESSION_TIMEOUT, |s| {
            Duration::from_secs(s).min(DEFAULT_SESSION_TIMEOUT)
        })
}

/// Listen-path state — decoded PCM fans out on a broadcast.
struct ListenState {
    rx: Mutex<broadcast::Receiver<PcmChunk>>,
    /// The parked broadcast's sender ∀ attach-claimed listen
    /// (V283) — keeps `recv()` open while unclaimed; `close`
    /// drops it for EOS. `None` ∀ the RTSP pump path.
    tx: Mutex<Option<broadcast::Sender<PcmChunk>>>,
    lazy_v380: Option<LazyV380Stream>,
}

/// An installed V380 stream conn — the pump task owns both
/// halves; drop aborts it and the conn closes (B122).
struct V380Streamer {
    task: tokio::task::JoinHandle<()>,
}

impl Drop for V380Streamer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Attach-claimed stream-conn slot (V283) — `Claiming` publishes
/// the outcome so a concurrent first-listen attach joins it (⊥ a
/// second `:8800` dial); a release ∨ the last interest drop
/// mid-claim supersedes the in-flight outcome.
enum ListenSlot {
    /// Never claimed ∨ released.
    Idle,
    /// In-flight claim — the sender publishes once; the generation
    /// prevents a superseded completion installing through its replacement.
    Claiming {
        id: u64,
        tx: watch::Sender<Option<Result<(), String>>>,
    },
    /// Claimed + pumping — the streamer is held for its `Drop`
    /// (pump-task abort + conn close), ⊥ field reads.
    Live(#[allow(dead_code)] V380Streamer),
}

/// Attach-claimed V380 `:8800` stream conn (V283) — the talk
/// claim's posture on the listen side: connect outside locks,
/// install under the slot write lock gated on a live session +
/// live listen-interest.
struct LazyV380Stream {
    slot: Mutex<ListenSlot>,
    next_claim: std::sync::atomic::AtomicU64,
    claim: V380Claim,
    /// Live listen-interest mirrored by the entry — the install
    /// gate + the release-on-zero trigger.
    interest: std::sync::atomic::AtomicUsize,
    /// Non-`22` audio-type signal — the entry marks `listen`
    /// session-classed + errors the ctrl.
    bad_tx: watch::Sender<bool>,
}

impl LazyV380Stream {
    fn new(claim: V380Claim) -> Self {
        Self {
            slot: Mutex::new(ListenSlot::Idle),
            next_claim: std::sync::atomic::AtomicU64::new(0),
            claim,
            interest: std::sync::atomic::AtomicUsize::new(0),
            bad_tx: watch::channel(false).0,
        }
    }

    /// Fresh-conn stream claim — `1167` on a login conn then
    /// `301`+`401` → `303` on a SECOND conn authenticated by the
    /// login's cross-conn ticket (V283 — a same-conn `1167`+`301`
    /// is refused, live-verified aydeh: the conn closes). The
    /// login conn drops post-`303`; the stream persists. `Ok` =
    /// conn halves post-stream-start.
    async fn claim(
        claim: &V380Claim,
    ) -> Result<(crate::v380::V380Reader, crate::v380::V380Writer), Error> {
        let mut login_conn = crate::v380::V380Conn::connect(&claim.host).await?;
        let resp = login_conn
            .login(claim.device_id, &claim.user, &claim.pass)
            .await?;
        if resp.result != crate::v380::login_result::OK {
            return Err(Error::Protocol(format!(
                "v380 stream login ({})",
                resp.result
            )));
        }
        let mut conn = crate::v380::V380Conn::connect(&claim.host).await?;
        let (result, comms_ver) = conn
            .stream_open(claim.device_id, resp.ticket, claim.channel, claim.version)
            .await?;
        if result != crate::v380::login_result::OK {
            return Err(Error::Protocol(format!("v380 stream-open ({result})")));
        }
        // The negotiated comms-ver is read back (⊥ echo-assumed) —
        // our packets are v20/v21-shaped ∀ else.
        if !(20..=21).contains(&comms_ver) {
            return Err(Error::Protocol(format!("v380 comms-ver {comms_ver}")));
        }
        conn.stream_start().await?;
        drop(login_conn);
        Ok(conn.into_split())
    }
}

/// Stream-conn pump (V283) — `0x7f` fragments reassemble into
/// audio frames: `type@1` = `22` ⇒ IMA-ADPCM ⇒ the listen
/// broadcast; other audio-typed frames flag the entry once (⊥
/// silent drop); a conn fault signals session transport death
/// (V256 teardown applies).
async fn v380_listen_pump(
    mut rd: crate::v380::V380Reader,
    mut wr: crate::v380::V380Writer,
    channel: u32,
    tx: broadcast::Sender<PcmChunk>,
    bad_tx: watch::Sender<bool>,
    dead_tx: watch::Sender<bool>,
) {
    let mut reasm = crate::v380::Reassembler::new();
    let mut tick = tokio::time::interval(Duration::from_millis(2_500));
    tick.tick().await; // skip the immediate first tick
    loop {
        tokio::select! {
            frag = rd.next_fragment() => {
                let Ok(frag) = frag else {
                    _ = dead_tx.send(true);
                    return;
                };
                match reasm.push(&frag) {
                    Ok(Some(frame)) if frag.type_ == crate::v380::AUDIO_TYPE_IMA => {
                        let mut pcm =
                            Vec::with_capacity(crate::v380::IMA_BLOCK_SAMPLES);
                        for blk in frame.chunks_exact(crate::v380::IMA_BLOCK_BYTES)
                        {
                            pcm.extend_from_slice(&crate::v380::ima_decode_block(
                                blk.try_into().expect("block-sized chunk"),
                            ));
                        }
                        _ = tx.send(pcm); // zero listeners ≠ death
                    }
                    Ok(Some(_)) => {
                        // Audio-typed frame ∀ a codec we can't
                        // decode — session-classed `Listen` mark +
                        // `error` ctrl upstream.
                        _ = bad_tx.send(true);
                    }
                    Ok(None) => {}
                    Err(_) => {
                        _ = dead_tx.send(true);
                        return;
                    }
                }
            }
            _ = tick.tick() => {
                // `8449`+channel+audio-`4097` keepalive ≤3 s (V283).
                if wr.keepalive_stream(channel, true).await.is_err() {
                    _ = dead_tx.send(true);
                    return;
                }
            }
        }
    }
}

/// Where the pacer writes talk media — RTSP interleaved or a
/// lazily-claimed private-protocol talker (V259 VIGI / V282 V380).
enum TalkOut {
    Rtsp { ch: u8, pt: u8 },
    Vigi(Box<LazyVigi>),
    V380(Box<LazyV380>),
}

/// Credentials for a per-hold `:8800` claim (V275).
struct VigiClaim {
    host: String,
    user: String,
    pass: String,
}

/// Lazily-claimed `:8800` talker — the slot fills on mic-hold and
/// empties on release (V275), ⊥ held for session life.
struct LazyVigi {
    slot: Mutex<Option<crate::vigi::VigiTalk>>,
    claim: VigiClaim,
    /// In-flight claim — `talk()` buffers through it (V275).
    claiming: std::sync::atomic::AtomicBool,
    /// Single-flight claim serialization.
    claim_lock: Mutex<()>,
    /// Installed-claim generation — bumped per install; pacer
    /// faults report the dead generation for scoped release.
    claim_gen: std::sync::atomic::AtomicU64,
    /// Claim-scoped death signal (the dead generation) — the entry's
    /// watcher releases the lock on a match (⊥ session death, V275).
    dead_tx: watch::Sender<u64>,
}

impl LazyVigi {
    fn new(claim: VigiClaim) -> Self {
        Self {
            slot: Mutex::new(None),
            claim,
            claiming: std::sync::atomic::AtomicBool::new(false),
            claim_lock: Mutex::new(()),
            claim_gen: std::sync::atomic::AtomicU64::new(0),
            dead_tx: watch::channel(0).0,
        }
    }
}

/// One installed V380 talk conn + its send-side state — the
/// IMA accumulation and block sequence live per-claim, so a
/// fresh claim starts a clean predictor (V282).
struct V380Talker {
    conn: crate::v380::V380Conn,
    /// `180` seq byte — wraps.
    seq: u8,
    enc: crate::v380::ImaEncoder,
    /// Ideal next-send deadline. 505 samples at 8 kHz = 63.125 ms;
    /// the 20 ms pacer may round to the nearest tick but never drains
    /// a backlog at 20 ms cadence.
    next_send: tokio::time::Instant,
}

/// Lazily-claimed V380 `:8800` talker — same shape as `LazyVigi`:
/// a fresh `1167` login + `377` per hold, released on mic-up.
struct LazyV380 {
    slot: Mutex<Option<V380Talker>>,
    claim: V380Claim,
    claiming: std::sync::atomic::AtomicBool,
    claim_lock: Mutex<()>,
    claim_gen: std::sync::atomic::AtomicU64,
    dead_tx: watch::Sender<u64>,
}

impl LazyV380 {
    fn new(claim: V380Claim) -> Self {
        Self {
            slot: Mutex::new(None),
            claim,
            claiming: std::sync::atomic::AtomicBool::new(false),
            claim_lock: Mutex::new(()),
            claim_gen: std::sync::atomic::AtomicU64::new(0),
            dead_tx: watch::channel(0).0,
        }
    }

    /// Two-conn claim — `1167` on a login conn, `377` on a SECOND
    /// conn authenticated by the login's `authTicket`; the login
    /// conn drops post-`477`. A same-conn `1167`+`377` gets the
    /// conn closed live (V282). `Ok(conn)` = `477`+`1001`.
    async fn claim(claim: &V380Claim) -> Result<crate::v380::V380Conn, Error> {
        let mut login_conn = crate::v380::V380Conn::connect(&claim.host).await?;
        let resp = login_conn
            .login(claim.device_id, &claim.user, &claim.pass)
            .await?;
        if resp.result != crate::v380::login_result::OK {
            return Err(Error::Protocol(format!(
                "v380 claim login ({})",
                resp.result
            )));
        }
        let mut conn = crate::v380::V380Conn::connect(&claim.host).await?;
        let result = conn
            .talk_open(claim.device_id, resp.ticket, claim.channel)
            .await?;
        if result != crate::v380::login_result::OK {
            // ∀ non-`1001` `477` = an availability event (V282) —
            // `Busy`, ⊥ capability evidence.
            return Err(Error::Protocol(format!("v380 talk-open ({result})")));
        }
        Ok(conn)
    }
}

/// VIGI `:8800` probe outcome — distinct so the V380 arm can
/// tell a complete `Refused` verdict (whose talk-mark upgrade
/// persists) from an unanswered dialect question (V278).
enum VigiOut {
    /// Gated out — `want_talk` false ∨ a talk track negotiated.
    NotProbed,
    /// `Ready` ∨ `Busy` — VIGI dialect proven; claim descriptor.
    Served(VigiClaim),
    /// Complete refusal — the talk mark upgraded to `Capability`.
    Refused,
    /// Transport/gate-fail — the dialect question went unanswered.
    Unreachable,
}

/// VIGI `:8800` capability probe (V259/V275) — `Ready` ∨ `Busy`
/// proves the protocol and yields a lazy-claim descriptor;
/// `Refused` upgrades the talk mark to capability; `Unreachable`
/// leaves the class untouched.
async fn probe_vigi(url: &url::Url, marks: &mut Vec<(Direction, FaultClass)>) -> VigiOut {
    let Some(host) = url.host_str().map(str::to_owned) else {
        return VigiOut::Unreachable;
    };
    let user = crate::decode_userinfo(url.username());
    let pass = url
        .password()
        .map_or_else(String::new, crate::decode_userinfo);
    match crate::vigi::VigiTalk::connect(&host, &user, &pass).await {
        crate::vigi::VigiProbe::Ready(_) | crate::vigi::VigiProbe::Busy => {
            marks.retain(|(d, _)| *d != Direction::Talk);
            VigiOut::Served(VigiClaim { host, user, pass })
        }
        crate::vigi::VigiProbe::Unreachable => VigiOut::Unreachable,
        crate::vigi::VigiProbe::Refused => {
            for (d, c) in marks.iter_mut() {
                if *d == Direction::Talk {
                    *c = FaultClass::Capability;
                }
            }
            VigiOut::Refused
        }
    }
}

/// Credentials for every lazily-claimed V380 conn (V281 — each
/// conn self-authenticates with a fresh `1167`; ⊥ cross-conn
/// ticket reuse). Resolved once at open from config + oracle.
#[derive(Clone)]
struct V380Claim {
    host: String,
    device_id: u32,
    user: String,
    pass: String,
    /// `chNN` index from the monitor's RTSP path, oracle-clamped.
    channel: u32,
    /// Login's `version` — `stream_open`'s comms-ver gate (V283).
    version: u8,
}

/// A V380 dialect proven at open — the claim descriptor the lazy
/// talker (V282) and the attach-claimed stream conn (V283)
/// re-authenticate with; `serves_*` = the login's caps oracle.
struct ComposedV380 {
    claim: V380Claim,
    serves_listen: bool,
    serves_talk: bool,
}

/// The V380 `1167` probe's disposition (V280).
enum V380Out {
    /// `1001` + `version<31` — the caps oracle answered.
    Served(Box<V380Served>),
    /// `1001` + `version≥31` — dialect proven, AES-media
    /// unavailable; session marks carry the verdict.
    Dialect31,
    /// `1168` seen ∧ creds exhausted (`1011`/`1012`/`1018`) ∨ an
    /// unknown `loginResult` — a real verdict, ⊥ marks.
    Creds(String),
    /// ⊥ `1168` — dial fault, silence, garbage head, derive
    /// fault, budget exhaustion: the dialect went unanswered.
    Unanswered,
    /// Empty creds — the V246 skip posture (⊥ an evaluated
    /// outcome: marks keep their class).
    Skipped,
}

/// `1001` payload the session composes on.
struct V380Served {
    claim: V380Claim,
    /// `nAudioPri>0` — mic-listen capable.
    n_audio_pri: bool,
    /// `nSpeaker>0` — talk capable.
    n_speaker: bool,
}

/// V380 dialect probe (V278/V279) — deviceId resolve (config
/// override → ONVIF-serial derive ≤3 s), ≤3 username candidates
/// on fresh conns, all inside `deadline`. Any `1168` proves
/// dialect ∀ `loginResult`; ⊥ `1168` is `Unanswered`.
async fn probe_v380(
    url: &url::Url,
    cfg: &crate::service::V380Cfg,
    deadline: tokio::time::Instant,
) -> V380Out {
    use crate::v380::login_result as lr;
    let Some(host) = url.host_str().map(str::to_owned) else {
        return V380Out::Unanswered;
    };
    let rtsp_user = crate::decode_userinfo(url.username());
    let rtsp_pass = url
        .password()
        .map_or_else(String::new, crate::decode_userinfo);
    // V246 empty-creds posture — nothing to authenticate with.
    if rtsp_user.is_empty() && rtsp_pass.is_empty() && cfg.user.is_none() {
        return V380Out::Skipped;
    }
    let remaining = |min: Duration| {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        (left > min).then_some(left)
    };
    // deviceId — configured override wins; else the ONVIF-serial
    // derivation, bounded ≤3 s (V279).
    let device_id = if let Some(id) = cfg.device_id {
        id
    } else {
        let Some(xaddr) = crate::v380::derive_xaddr(url.as_str(), &cfg.onvif_addr) else {
            return V380Out::Unanswered;
        };
        let Some(bound) = remaining(Duration::ZERO).map(|d| d.min(Duration::from_secs(3))) else {
            return V380Out::Unanswered;
        };
        let soap = onvif::SoapClient::new();
        let creds = (!rtsp_user.is_empty()).then_some((rtsp_user.as_str(), rtsp_pass.as_str()));
        let Some(id) = crate::v380::derive_device_id(&soap, &xaddr, creds, bound).await else {
            return V380Out::Unanswered;
        };
        id
    };
    let channel = crate::v380::channel_from_path(url.path());
    let users = crate::v380::username_candidates(cfg.user.as_deref(), &rtsp_user);
    let Some(bound) = remaining(Duration::from_millis(500)) else {
        return V380Out::Unanswered; // mid-arm budget exhaustion
    };
    let Ok(Ok((_conn, user, resp))) = tokio::time::timeout(
        bound,
        crate::v380::V380Conn::login_viable(&host, device_id, &users, &rtsp_pass),
    )
    .await
    else {
        return V380Out::Unanswered;
    };
    match resp.result {
        lr::OK if resp.version >= 31 => V380Out::Dialect31,
        lr::OK => {
            // A parsed index ≥ `nChannels` clamps to 0 (V279).
            let channel = if channel >= u32::from(resp.n_channels) {
                0
            } else {
                channel
            };
            V380Out::Served(Box::new(V380Served {
                claim: V380Claim {
                    host,
                    device_id,
                    user,
                    pass: rtsp_pass.clone(),
                    channel,
                    version: resp.version,
                },
                n_audio_pri: resp.n_audio_pri > 0,
                n_speaker: resp.n_speaker > 0,
            }))
        }
        r => V380Out::Creds(format!("v380 login refused ({r})")),
    }
}

/// Apply the probe disposition to `marks` (V280/V281) — returns
/// `(serves_listen, serves_talk, composes, claim)`:
/// - `Served`: a served direction's pending marks drop ∀ producer
///   (the oracle outranks the absent-`m=audio` heuristic ∧ a
///   `Refused` from a non-VIGI `:8800` service); a ⊥-served
///   direction's mark mints `Session`-class only when nothing else
///   covers it (⊥ marks a direction the session serves).
/// - `Dialect31`: session-classed marks both directions, ⊥
///   persisted (V280); the session still composes to carry them.
/// - `Unanswered`: `select`-produced marks degrade to
///   `Session`-class — the dialect question went unanswered; a
///   mark minted by a COMPLETE verdict (the VIGI `Refused` class
///   upgrade) keeps its class + persistence (V278).
/// - `Creds`/`Skipped`: marks untouched.
fn apply_v380(
    v380: &V380Out,
    vigi: &VigiOut,
    listen_uncovered: bool,
    talk_uncovered: bool,
    marks: &mut Vec<(Direction, FaultClass)>,
) -> (bool, bool, bool, Option<V380Claim>) {
    match v380 {
        V380Out::Served(p) => {
            for (dir, served, uncovered) in [
                (Direction::Listen, p.n_audio_pri, listen_uncovered),
                (Direction::Talk, p.n_speaker, talk_uncovered),
            ] {
                marks.retain(|(d, _)| *d != dir);
                if !served && uncovered {
                    marks.push((dir, FaultClass::Session));
                }
            }
            (p.n_audio_pri, p.n_speaker, true, Some(p.claim.clone()))
        }
        V380Out::Dialect31 => {
            for dir in [Direction::Listen, Direction::Talk] {
                marks.retain(|(d, _)| *d != dir);
                marks.push((dir, FaultClass::Session));
            }
            (false, false, true, None)
        }
        V380Out::Unanswered => {
            let verdict_dir = matches!(vigi, VigiOut::Refused).then_some(Direction::Talk);
            for (d, c) in &mut *marks {
                if Some(*d) != verdict_dir {
                    *c = FaultClass::Session;
                }
            }
            (false, false, false, None)
        }
        V380Out::Creds(_) | V380Out::Skipped => (false, false, false, None),
    }
}

/// Talk-path state — bounded PCM queue shared with the pacer.
struct TalkShared {
    queue: Mutex<VecDeque<PcmChunk>>,
    notify: Notify,
    codec: sdp::Codec,
    out: TalkOut,
    dead_tx: watch::Sender<bool>,
}

/// A live audio session.
pub struct RtspSession {
    /// `None` on a pure private-protocol compose (fault arm ∨
    /// selection-arm pure-V380 — the RTSP conn closed post-`select`).
    client: Option<Arc<RtspClient>>,
    session_id: String,
    control: String,
    tagged: bool,
    caps: AudioCaps,
    marks: Vec<(Direction, FaultClass)>,
    listen: Option<ListenState>,
    talk: Option<Arc<TalkShared>>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    closed: AtomicBool,
    /// Abnormal-task-exit signal — pump/pacer/keepalive send on
    /// transport death; `close` aborts tasks ⊥ signalling.
    dead_tx: watch::Sender<bool>,
    /// Non-fatal open verdict (V280 — a V380 creds fault composing
    /// alongside negotiated directions); surfaced as `error` ctrl.
    advisory: Option<String>,
}

impl RtspSession {
    /// Wire the negotiated bindings: recv pump, talk pacer,
    /// keepalive.
    #[allow(clippy::too_many_arguments)]
    fn start(
        client: Option<Arc<RtspClient>>,
        session_id: String,
        control: String,
        tagged: bool,
        keepalive: Duration,
        listen: Option<Binding>,
        talk: Option<Binding>,
        vigi_claim: Option<VigiClaim>,
        v380: Option<ComposedV380>,
        media_rx: Option<mpsc::Receiver<Interleaved>>,
        marks: Vec<(Direction, FaultClass)>,
        advisory: Option<String>,
    ) -> ArcAudioSession {
        let mut tasks = Vec::new();
        let (dead_tx, _) = watch::channel(false);

        // Listen pump — interleaved → RTP → seq-check → G.711 → PCM.
        // A V380-served listen (V283) allocates the broadcast at
        // compose and parks unclaimed — the `tx` is held so `recv()`
        // waits (⊥ EOS); the first-attach stream-conn claim pumps it.
        let listen_state = listen
            .and_then(|b| media_rx.map(|rx| (b, rx)))
            .map(|(b, media_rx)| {
                let (tx, rx) = broadcast::channel(PCM_BROADCAST);
                let mut channels: HashMap<u8, (u8, sdp::Codec)> = HashMap::new();
                channels.insert(b.channel, (b.pt, b.codec));
                tasks.push(tokio::spawn(pump(media_rx, channels, tx, dead_tx.clone())));
                ListenState {
                    rx: Mutex::new(rx),
                    tx: Mutex::new(None),
                    lazy_v380: None,
                }
            })
            .or_else(|| {
                v380.as_ref().filter(|v| v.serves_listen).map(|v| {
                    let (tx, rx) = broadcast::channel(PCM_BROADCAST);
                    ListenState {
                        rx: Mutex::new(rx),
                        tx: Mutex::new(Some(tx)),
                        lazy_v380: Some(LazyV380Stream::new(v.claim.clone())),
                    }
                })
            });

        // Talk pacer — 20 ms ticks, one ≤160-sample frame per tick.
        let talk_state = talk
            .map(|b| {
                (
                    b.codec,
                    TalkOut::Rtsp {
                        ch: b.channel,
                        pt: b.pt,
                    },
                )
            })
            .or_else(|| {
                vigi_claim.map(|c| (sdp::Codec::Pcma, TalkOut::Vigi(Box::new(LazyVigi::new(c)))))
            })
            .or_else(|| {
                v380.filter(|v| v.serves_talk).map(|v| {
                    (
                        sdp::Codec::Pcma,
                        TalkOut::V380(Box::new(LazyV380::new(v.claim))),
                    )
                })
            })
            .map(|(codec, out)| {
                let t = Arc::new(TalkShared {
                    queue: Mutex::new(VecDeque::with_capacity(
                        TALK_QUEUE_SAMPLES / FRAME_SAMPLES,
                    )),
                    notify: Notify::new(),
                    codec,
                    out,
                    dead_tx: dead_tx.clone(),
                });
                tasks.push(tokio::spawn(pacer(client.clone(), t.clone())));
                t
            });

        let session = Arc::new(Self {
            client,
            session_id,
            control,
            tagged,
            caps: AudioCaps {
                listen: listen_state.is_some(),
                talk: talk_state.is_some(),
            },
            marks,
            listen: listen_state,
            talk: talk_state,
            tasks: Mutex::new(tasks),
            closed: AtomicBool::new(false),
            dead_tx,
            advisory,
        });
        // A pure-VIGI session owns no RTSP session — nothing to keep
        // alive.
        if !session.session_id.is_empty() {
            session.clone().spawn_keepalive(keepalive);
        }
        session
    }

    /// OPTIONS keepalive at ≤ half the negotiated session timeout
    /// against the aggregate control URL w/ `Session` +
    /// `Authorization` where challenged.
    fn spawn_keepalive(self: &Arc<Self>, timeout: Duration) {
        let interval = timeout.min(DEFAULT_SESSION_TIMEOUT) / 2;
        let this = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(interval);
            tick.tick().await; // first tick fires immediately — skip it
            while !this.closed.load(Ordering::Relaxed) {
                tick.tick().await;
                if this.closed.load(Ordering::Relaxed) {
                    break;
                }
                let extra = [("Session", this.session_id.as_str())];
                let ok = match &this.client {
                    Some(c) => c
                        .request("OPTIONS", &this.control, &extra)
                        .await
                        .map(|r| r.status / 100 == 2)
                        .unwrap_or(false),
                    None => false,
                };
                if !ok {
                    // Socket fault ∨ non-2xx (`429`/`454`) — the
                    // camera dropped the session; teardown follows.
                    _ = this.dead_tx.send(true);
                    break;
                }
            }
        });
    }
}

/// Recv pump — consume interleaved frames for the bound channels.
async fn pump(
    mut media_rx: mpsc::Receiver<Interleaved>,
    channels: HashMap<u8, (u8, sdp::Codec)>,
    tx: broadcast::Sender<PcmChunk>,
    dead_tx: watch::Sender<bool>,
) {
    let mut last_seq: HashMap<u8, u16> = HashMap::new();
    while let Some(f) = media_rx.recv().await {
        let Some(&(pt, codec)) = channels.get(&f.channel) else {
            continue;
        };
        let Some(pkt) = rtp::parse(&f.payload) else {
            continue;
        };
        if pkt.pt != pt {
            continue; // stray RTCP-as-RTP / unnegotiated PT
        }
        // Drop out-of-order/duplicate (no jitter buffer v1).
        match last_seq.get(&f.channel) {
            Some(&last) if !rtp::newer(pkt.seq, last) => continue,
            _ => {
                last_seq.insert(f.channel, pkt.seq);
            }
        }
        let pcm = g711::decode(codec, &pkt.payload);
        _ = tx.send(pcm); // zero listeners ≠ death — keep decoding
    }
    _ = dead_tx.send(true); // media_rx closed — reader task died
}

/// Talk pacer — emits at most one ≤160-sample RTP frame per 20 ms
/// tick; queue underruns skip the tick (drop-oldest happens at the
/// push side). >160-sample chunks re-queue the remainder.
async fn pacer(client: Option<Arc<RtspClient>>, state: Arc<TalkShared>) {
    let mut tick = tokio::time::interval(Duration::from_millis(20));
    let mut seq: u16 = rand::random();
    let mut ts: u32 = rand::random();
    let ssrc: u32 = rand::random();
    loop {
        tick.tick().await;
        // Lazy-claim arms — the talker is claimed per hold (V275
        // VIGI / V282 V380): ⊥ pop while unclaimed, the send rides
        // the claim-slot lock (a release can't interleave mid-send),
        // a send fault is claim-scoped (drop the talker + signal the
        // generation — the SESSION survives).
        if let TalkOut::Vigi(lazy) = &state.out {
            let mut slot = lazy.slot.lock().await;
            let Some(talker) = slot.as_mut() else {
                drop(slot);
                continue;
            };
            let mut q = state.queue.lock().await;
            let Some(mut chunk) = q.pop_front() else {
                drop(q);
                drop(slot);
                continue;
            };
            let rest = (chunk.len() > FRAME_SAMPLES).then(|| chunk.split_off(FRAME_SAMPLES));
            if let Some(rest) = rest {
                q.push_front(rest);
            }
            drop(q);
            let claim_gen = lazy.claim_gen.load(Ordering::Relaxed);
            if talker.send(&chunk, ts).await.is_err() {
                *slot = None; // drop the dead talker — slot freed
                drop(slot);
                _ = lazy.dead_tx.send(claim_gen);
            }
            ts = ts.wrapping_add(u32::try_from(chunk.len()).unwrap_or(0));
            continue;
        }
        if let TalkOut::V380(lazy) = &state.out {
            // V380 arm (V282) — PCM accumulates into 505-sample
            // blocks ⇒ IMA-ADPCM ⇒ `180` frames; the 20 ms tick +
            // block gate lands sends ~63 ms apart in realtime.
            let mut slot = lazy.slot.lock().await;
            let Some(t) = slot.as_mut() else {
                drop(slot);
                continue;
            };
            const V380_BLOCK_PERIOD: Duration =
                Duration::from_nanos(crate::v380::IMA_BLOCK_SAMPLES as u64 * 1_000_000_000 / 8_000);
            let now = tokio::time::Instant::now();
            // Round the ideal 63.125 ms deadline to the nearest 20 ms
            // tick. Sending early by half a tick is acceptable; sending
            // every tick under backlog is not.
            if now + Duration::from_millis(10) < t.next_send {
                drop(slot);
                continue;
            }
            let block = {
                let mut q = state.queue.lock().await;
                if q.iter().map(Vec::len).sum::<usize>() < crate::v380::IMA_BLOCK_SAMPLES {
                    drop(q);
                    drop(slot);
                    continue;
                }
                take_talk_samples(&mut q, crate::v380::IMA_BLOCK_SAMPLES)
            };
            let enc = t.enc.encode_block(&block);
            let seq = t.seq;
            t.seq = t.seq.wrapping_add(1);
            // The cadence chain anchors at the first send, ⊥ the
            // claim-install instant — otherwise a backlog burst right
            // after install collapses the first inter-block gap.
            t.next_send = if seq == 0 {
                now + V380_BLOCK_PERIOD
            } else {
                let ideal_next = t.next_send + V380_BLOCK_PERIOD;
                if ideal_next < now {
                    now + V380_BLOCK_PERIOD
                } else {
                    ideal_next
                }
            };
            let claim_gen = lazy.claim_gen.load(Ordering::Relaxed);
            if t.conn.send_talk_block(&enc, seq).await.is_err() {
                *slot = None;
                drop(slot);
                _ = lazy.dead_tx.send(claim_gen);
            }
            continue;
        }
        let mut q = state.queue.lock().await;
        let Some(mut chunk) = q.pop_front() else {
            drop(q);
            continue;
        };
        let rest = (chunk.len() > FRAME_SAMPLES).then(|| chunk.split_off(FRAME_SAMPLES));
        if let Some(rest) = rest {
            q.push_front(rest);
        }
        drop(q);
        let sent = match &state.out {
            TalkOut::Rtsp { ch, pt } => match &client {
                Some(c) => {
                    let payload = g711::encode(state.codec, &chunk);
                    c.send_interleaved(*ch, &rtp::build(*pt, seq, ts, ssrc, &payload))
                        .await
                        .is_ok()
                }
                None => false,
            },
            TalkOut::Vigi(_) | TalkOut::V380(_) => unreachable!("lazy arms handled above"),
        };
        if !sent {
            _ = state.dead_tx.send(true);
            return;
        }
        seq = seq.wrapping_add(1);
        ts = ts.wrapping_add(u32::try_from(chunk.len()).unwrap_or(0));
    }
}

#[async_trait]
impl AudioSession for RtspSession {
    fn caps(&self) -> AudioCaps {
        self.caps
    }

    fn marks(&self) -> Vec<(Direction, FaultClass)> {
        self.marks.clone()
    }

    async fn recv(&self) -> Option<PcmChunk> {
        let Some(l) = &self.listen else { return None };
        loop {
            match l.rx.lock().await.recv().await {
                Ok(pcm) => return Some(pcm),
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }

    async fn talk(&self, pcm: &[i16]) -> Result<(), Error> {
        let Some(t) = &self.talk else {
            return Err(Error::Unsupported(Direction::Talk));
        };
        // V275/V282 — an unclaimed lazy talker ⊥ claim-in-flight
        // errors; frames buffer through an in-flight claim.
        let unclaimed = match &t.out {
            TalkOut::Vigi(l) => {
                l.slot.lock().await.is_none() && !l.claiming.load(Ordering::Relaxed)
            }
            TalkOut::V380(l) => {
                l.slot.lock().await.is_none() && !l.claiming.load(Ordering::Relaxed)
            }
            TalkOut::Rtsp { .. } => false,
        };
        if unclaimed {
            return Err(Error::Protocol("talker unclaimed".into()));
        }
        let mut q = t.queue.lock().await;
        push_talk_chunk(&mut q, pcm);
        t.notify.notify_one();
        Ok(())
    }

    async fn wait_dead(&self) {
        let mut rx = self.dead_tx.subscribe();
        _ = rx.wait_for(|d| *d).await;
    }

    async fn close(&self) {
        if self.closed.swap(true, Ordering::Relaxed) {
            return;
        }
        // Pure-VIGI talk sessions hold no RTSP session — skip.
        if !self.session_id.is_empty() {
            let extra: Vec<(&str, &str)> = if self.tagged {
                vec![("Session", &self.session_id), ("Require", REQUIRE)]
            } else {
                vec![("Session", &self.session_id)]
            };
            if let Some(c) = &self.client {
                // Bounded wait — a silent-but-open peer must not stall
                // the active `:8800` release behind it (B122 posture).
                let _ = timed(c.request("TEARDOWN", &self.control, &extra)).await;
            }
        }
        for task in self.tasks.lock().await.drain(..) {
            task.abort();
        }
        if let Some(c) = &self.client {
            c.close();
        }
        // ACTIVE close of a held `:8800` talker (V275/B122 — the
        // device slot must free, ⊥ Arc-drop reliance).
        self.drop_talker().await;
        // V283 — release the claimed stream conn the same way, and
        // drop the parked broadcast sender so `recv()` EOSes.
        if let Some(l) = &self.listen {
            if let Some(lazy) = &l.lazy_v380 {
                *lazy.slot.lock().await = ListenSlot::Idle;
            }
            l.tx.lock().await.take();
        }
    }

    fn dead_rx(&self) -> watch::Receiver<bool> {
        self.dead_tx.subscribe()
    }

    fn talk_dead_rx(&self) -> Option<watch::Receiver<u64>> {
        match &self.talk.as_ref()?.out {
            TalkOut::Vigi(l) => Some(l.dead_tx.subscribe()),
            TalkOut::V380(l) => Some(l.dead_tx.subscribe()),
            TalkOut::Rtsp { .. } => None,
        }
    }

    fn claims_lazily(&self) -> bool {
        matches!(
            self.talk.as_ref().map(|t| &t.out),
            Some(TalkOut::Vigi(_) | TalkOut::V380(_))
        )
    }

    /// V275/V282 claim — connect OUTSIDE locks, install under the
    /// claim-slot lock, single-flight via `claim_lock`.
    async fn claim_talk(&self) -> TalkClaim {
        if let Some(lazy) = self.lazy_v380() {
            let _one = lazy.claim_lock.lock().await;
            if lazy.slot.lock().await.is_some() {
                return TalkClaim::Ready;
            }
            lazy.claiming.store(true, Ordering::Relaxed);
            lazy.claim_gen.fetch_add(1, Ordering::Relaxed);
            let claim = LazyV380::claim(&lazy.claim).await;
            lazy.claiming.store(false, Ordering::Relaxed);
            return match claim {
                Ok(conn) => {
                    if self.dead() {
                        return TalkClaim::Unreachable;
                    }
                    *lazy.slot.lock().await = Some(V380Talker {
                        conn,
                        seq: 0,
                        enc: crate::v380::ImaEncoder::new(),
                        next_send: tokio::time::Instant::now(),
                    });
                    TalkClaim::Ready
                }
                // ∀ non-`1001` `477`/login result = availability, ⊥
                // capability evidence (V282 — asymmetric w/ VIGI's
                // `Refused`-marks deliberately).
                Err(Error::Protocol(_)) => TalkClaim::Busy,
                Err(_) => TalkClaim::Unreachable,
            };
        }
        let Some(lazy) = self.lazy_vigi() else {
            return TalkClaim::Ready;
        };
        let _one = lazy.claim_lock.lock().await;
        if lazy.slot.lock().await.is_some() {
            return TalkClaim::Ready;
        }
        lazy.claiming.store(true, Ordering::Relaxed);
        lazy.claim_gen.fetch_add(1, Ordering::Relaxed);
        let probe =
            crate::vigi::VigiTalk::connect(&lazy.claim.host, &lazy.claim.user, &lazy.claim.pass)
                .await;
        lazy.claiming.store(false, Ordering::Relaxed);
        match probe {
            crate::vigi::VigiProbe::Ready(t) => {
                if self.dead() {
                    return TalkClaim::Unreachable;
                }
                *lazy.slot.lock().await = Some(t);
                TalkClaim::Ready
            }
            crate::vigi::VigiProbe::Busy => TalkClaim::Busy,
            crate::vigi::VigiProbe::Refused => TalkClaim::Refused,
            crate::vigi::VigiProbe::Unreachable => TalkClaim::Unreachable,
        }
    }

    async fn release_talk(&self) {
        let Some(t) = &self.talk else { return };
        // Queue flush ∀ paths — ⊥ predecessor audio leaking into
        // the next hold (V275).
        t.queue.lock().await.clear();
        self.drop_talker().await;
    }

    fn talk_gen(&self) -> u64 {
        if let Some(l) = self.lazy_v380() {
            return l.claim_gen.load(Ordering::Relaxed);
        }
        self.lazy_vigi()
            .map_or(0, |l| l.claim_gen.load(Ordering::Relaxed))
    }

    fn claims_listen_lazily(&self) -> bool {
        self.lazy_stream().is_some()
    }

    /// V283 — live listen-interest mirror: `+1` per listen attach,
    /// `-1` per detach; reaching `0` releases the conn (B122).
    async fn note_listen(&self, delta: i64) {
        let Some(lazy) = self.lazy_stream() else {
            return;
        };
        if delta > 0 {
            lazy.interest
                .fetch_add(usize::try_from(delta).unwrap_or(1), Ordering::Relaxed);
            return;
        }
        let n = usize::try_from(delta.unsigned_abs()).unwrap_or(1);
        let zeroed = lazy
            .interest
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |c| {
                Some(c.saturating_sub(n))
            })
            .is_ok_and(|prev| prev <= n);
        if zeroed {
            *lazy.slot.lock().await = ListenSlot::Idle;
        }
    }

    /// V283 — connect outside locks, single-flight (joiners
    /// subscribe to the in-flight outcome — ⊥ a second dial),
    /// install under the slot write lock gated on a live session
    /// + live listen-interest (a stale claim drops its conn).
    async fn claim_listen(&self) -> Result<(), Error> {
        let Some(l_state) = &self.listen else {
            return Ok(());
        };
        let Some(lazy) = &l_state.lazy_v380 else {
            return Ok(());
        };
        let mut claim_id = 0;
        let join = {
            let mut slot = lazy.slot.lock().await;
            match &*slot {
                ListenSlot::Live(_) => return Ok(()),
                ListenSlot::Claiming { tx, .. } => Some(tx.subscribe()),
                ListenSlot::Idle => {
                    let (tx, _rx) = watch::channel(None);
                    claim_id = lazy.next_claim.fetch_add(1, Ordering::Relaxed) + 1;
                    *slot = ListenSlot::Claiming { id: claim_id, tx };
                    None
                }
            }
        };
        if let Some(mut rx) = join {
            _ = rx.wait_for(Option::is_some).await;
            return match rx.borrow().clone() {
                Some(Ok(())) => Ok(()),
                Some(Err(e)) => Err(Error::Protocol(e)),
                None => Err(Error::Protocol("listen claim aborted".into())),
            };
        }
        // We claim — the handshake runs outside the slot lock.
        let claimed = LazyV380Stream::claim(&lazy.claim).await;
        let mut slot = lazy.slot.lock().await;
        let ListenSlot::Claiming { id, tx: publisher } = &*slot else {
            // Released mid-claim — drop the conn (⊥ installs).
            return Err(Error::Protocol("listen claim superseded".into()));
        };
        if *id != claim_id {
            // A replacement claim owns the slot now — this completion is
            // stale even though the slot variant still says `Claiming`.
            return Err(Error::Protocol("listen claim superseded".into()));
        }
        let publisher = publisher.clone();
        let parked = l_state.tx.lock().await.clone();
        let (outcome, next) = match claimed {
            Err(e) => (Err(e.to_string()), ListenSlot::Idle),
            Ok((rd, wr)) => {
                let stale = self.dead() || lazy.interest.load(Ordering::Relaxed) == 0;
                match (parked, stale) {
                    (Some(tx), false) => (
                        Ok(()),
                        ListenSlot::Live(V380Streamer {
                            task: tokio::spawn(v380_listen_pump(
                                rd,
                                wr,
                                lazy.claim.channel,
                                tx,
                                lazy.bad_tx.clone(),
                                self.dead_tx.clone(),
                            )),
                        }),
                    ),
                    _ => (Err("listen claim superseded".to_owned()), ListenSlot::Idle),
                }
            }
        };
        *slot = next;
        drop(slot);
        _ = publisher.send(Some(outcome.clone()));
        outcome.map_err(Error::Protocol)
    }

    fn bad_listen_rx(&self) -> Option<watch::Receiver<bool>> {
        self.lazy_stream().map(|l| l.bad_tx.subscribe())
    }

    fn dead(&self) -> bool {
        self.closed.load(Ordering::Relaxed) || *self.dead_tx.borrow()
    }

    fn open_advisory(&self) -> Option<String> {
        self.advisory.clone()
    }
}

impl RtspSession {
    /// The lazy VIGI slot, when this session carries one.
    fn lazy_vigi(&self) -> Option<&LazyVigi> {
        match self.talk.as_ref().map(|t| &t.out) {
            Some(TalkOut::Vigi(lazy)) => Some(lazy),
            _ => None,
        }
    }

    /// The lazy V380 slot, when this session carries one.
    fn lazy_v380(&self) -> Option<&LazyV380> {
        match self.talk.as_ref().map(|t| &t.out) {
            Some(TalkOut::V380(lazy)) => Some(lazy),
            _ => None,
        }
    }

    /// The attach-claimed stream-conn slot, when this session's
    /// listen rides V380 (V283).
    fn lazy_stream(&self) -> Option<&LazyV380Stream> {
        self.listen.as_ref()?.lazy_v380.as_ref()
    }

    /// Drop the installed `:8800` talker — TCP close frees the
    /// device-side single-talker slot (R63).
    async fn drop_talker(&self) {
        if let Some(l) = self.lazy_vigi() {
            l.slot.lock().await.take();
        }
        if let Some(l) = self.lazy_v380() {
            l.slot.lock().await.take();
        }
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::as_conversions,
    clippy::cast_possible_truncation
)]
mod tests {
    use super::*;
    use crate::{Codec, Direction};

    /// Serializes tests that can hit the fixed `:8800` port —
    /// a bound stub would answer *any* test's probe.
    static PORT_8800: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    use pretty_assertions::assert_eq;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc as tmpsc;

    /// Canned request transcript — `(assertion, reply)`.
    struct Stub {
        port: u16,
        _stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        got: tmpsc::Receiver<String>,
        _task: tokio::task::JoinHandle<()>,
    }

    async fn read_head(rd: &mut tokio::io::BufReader<tokio::net::tcp::OwnedReadHalf>) -> String {
        let mut out = String::new();
        loop {
            let mut line = String::new();
            rd.read_line(&mut line).await.unwrap();
            if line == "\r\n" {
                break;
            }
            out.push_str(&line);
        }
        out
    }

    fn reply(req: &str, status: &str, extra: &str, body: &str) -> String {
        let cseq = req
            .lines()
            .find_map(|l| l.strip_prefix("CSeq: "))
            .unwrap()
            .trim();
        let mut r = format!("RTSP/1.0 {status}\r\nCSeq: {cseq}\r\n");
        if !body.is_empty() {
            write!(
                r,
                "Content-Type: application/sdp\r\nContent-Length: {}\r\n",
                body.len()
            )
            .ok();
        }
        r.push_str(extra);
        r.push_str("\r\n");
        r.push_str(body);
        r
    }

    use std::fmt::Write as _;

    /// Spawn a stub RTSP server replying 200+`Session: s1` to every
    /// request; all requests stream into `got` for assertions.
    async fn stub(sdp_body: &'static str) -> Stub {
        let lis = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = lis.local_addr().unwrap().port();
        let (tx, got) = tmpsc::channel::<String>(64);
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        let h = tokio::spawn(async move {
            let Ok((stream, _)) = lis.accept().await else {
                return;
            };
            let (rd, mut wr) = stream.into_split();
            let mut rd = tokio::io::BufReader::new(rd);
            loop {
                if stop2.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                let mut peek = [0_u8; 1];
                let Ok(Ok(n)) =
                    tokio::time::timeout(Duration::from_millis(3000), rd.read(&mut peek)).await
                else {
                    break;
                };
                if n == 0 {
                    break;
                }
                if peek[0] == b'$' {
                    // Swallow interleaved (RTCP echo etc.).
                    let mut rest = [0_u8; 3];
                    if rd.read_exact(&mut rest).await.is_err() {
                        break;
                    }
                    let len = usize::from(u16::from_be_bytes([rest[1], rest[2]]));
                    let mut p = vec![0_u8; len];
                    if rd.read_exact(&mut p).await.is_err() {
                        break;
                    }
                    tx.send(format!("$frame ch={} len={len}", rest[0]))
                        .await
                        .ok();
                    continue;
                }
                // Reattach first byte into a head read.
                let mut head = String::from_utf8(vec![peek[0]]).unwrap();
                loop {
                    let mut line = String::new();
                    if rd.read_line(&mut line).await.is_err() {
                        return;
                    }
                    head.push_str(&line);
                    if line == "\r\n" {
                        break;
                    }
                }
                let is_describe = head.starts_with("DESCRIBE");
                let body = if is_describe { sdp_body } else { "" };
                let extra = if head.starts_with("SETUP") {
                    "Session: s1;timeout=60\r\n"
                } else {
                    ""
                };
                if tx.send(head.clone()).await.is_err() {
                    break;
                }
                let r = reply(&head, "200 OK", extra, body);
                if wr.write_all(r.as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        Stub {
            port,
            _stop: stop,
            got,
            _task: h,
        }
    }

    fn no_cfg() -> crate::service::CfgAccessor {
        std::sync::Arc::new(|| {
            let f: std::pin::Pin<
                Box<dyn std::future::Future<Output = crate::service::V380Cfg> + Send>,
            > = Box::pin(async { crate::service::V380Cfg::default() });
            f
        })
    }

    fn url(port: u16) -> url::Url {
        url::Url::parse(&format!("rtsp://127.0.0.1:{port}/live")).unwrap()
    }

    /// Scripted stub — `status_of` picks the reply per request
    /// head; `session_timeout` rides SETUP replies. Logs every
    /// request + an `EOF` marker when the client socket closes.
    async fn stub_scripted(
        status_of: impl Fn(&str) -> &'static str + Send + 'static,
        sdp_body: &'static str,
        session_timeout: u32,
    ) -> Stub {
        let lis = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = lis.local_addr().unwrap().port();
        let (tx, got) = tmpsc::channel::<String>(64);
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        let h = tokio::spawn(async move {
            let Ok((stream, _)) = lis.accept().await else {
                return;
            };
            let (rd, mut wr) = stream.into_split();
            let mut rd = tokio::io::BufReader::new(rd);
            loop {
                if stop2.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                let mut peek = [0_u8; 1];
                let Ok(Ok(n)) =
                    tokio::time::timeout(Duration::from_millis(3000), rd.read(&mut peek)).await
                else {
                    break;
                };
                if n == 0 {
                    tx.send("EOF".to_owned()).await.ok();
                    break;
                }
                if peek[0] == b'$' {
                    let mut rest = [0_u8; 3];
                    if rd.read_exact(&mut rest).await.is_err() {
                        break;
                    }
                    let len = usize::from(u16::from_be_bytes([rest[1], rest[2]]));
                    let mut p = vec![0_u8; len];
                    if rd.read_exact(&mut p).await.is_err() {
                        break;
                    }
                    continue;
                }
                let mut head = String::from_utf8(vec![peek[0]]).unwrap();
                loop {
                    let mut line = String::new();
                    if rd.read_line(&mut line).await.is_err() {
                        return;
                    }
                    head.push_str(&line);
                    if line == "\r\n" {
                        break;
                    }
                }
                let status = status_of(&head);
                let is_describe = head.starts_with("DESCRIBE") && status.starts_with('2');
                let body = if is_describe { sdp_body } else { "" };
                let extra = if (head.starts_with("SETUP") || head.starts_with("PLAY"))
                    && status.starts_with('2')
                {
                    format!("Session: s1;timeout={session_timeout}\r\n")
                } else {
                    String::new()
                };
                if tx.send(head.clone()).await.is_err() {
                    break;
                }
                // Empty status = the peer stonewalls this method —
                // socket held open, reply never written.
                if status.is_empty() {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    continue;
                }
                let r = reply(&head, status, &extra, body);
                if wr.write_all(r.as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        Stub {
            port,
            _stop: stop,
            got,
            _task: h,
        }
    }

    /// Stub replying `429` to requests starting with `fail_on`.
    async fn stub_429(fail_on: &'static str, sdp_body: &'static str) -> Stub {
        stub_scripted(
            move |head| {
                if head.starts_with(fail_on) {
                    "429 Too Many Requests"
                } else {
                    "200 OK"
                }
            },
            sdp_body,
            60,
        )
        .await
    }

    fn drain(rx: &mut tmpsc::Receiver<String>) -> Vec<String> {
        let mut out = Vec::new();
        while let Ok(r) = rx.try_recv() {
            out.push(r);
        }
        out
    }

    /// Drain entries until the `EOF` marker arrives (or `ms`
    /// elapses) — socket-close detection is asynchronous.
    async fn collect(rx: &mut tmpsc::Receiver<String>, ms: u64) -> Vec<String> {
        let mut out = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
        while let Ok(Some(r)) = tokio::time::timeout_at(deadline, rx.recv()).await {
            let eof = r == "EOF";
            out.push(r);
            if eof {
                break;
            }
        }
        out
    }

    const DUPLEX_SDP: &str = "v=0\r\nm=audio 0 RTP/AVP 0\r\na=recvonly\r\na=control:trackID=1\r\n\
         m=audio 0 RTP/AVP 0\r\na=sendonly\r\na=control:trackID=2\r\n";

    /// Usable recvonly PCMU + sendonly AAC — the sendonly line is
    /// offered but codec-less after filtering ⇒ capability mark.
    const ALT_AAC_TALK_SDP: &str = "v=0\r\nm=audio 0 RTP/AVP 0\r\na=recvonly\r\na=control:trackID=1\r\n\
         m=audio 0 RTP/AVP 96\r\na=rtpmap:96 AAC/16000\r\na=sendonly\r\na=control:trackID=2\r\n";

    #[tokio::test]
    async fn open_duplex_negotiates_backchannel() {
        let mut st = stub(DUPLEX_SDP).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: true
            }
        );
        assert!(sess.marks().is_empty());
        sess.close().await;

        let mut reqs = Vec::new();
        while let Ok(r) = st.got.try_recv() {
            reqs.push(r);
        }
        let describe = reqs.iter().find(|r| r.starts_with("DESCRIBE")).unwrap();
        assert!(
            describe.contains("Require: www.onvif.org/ver20/backchannel"),
            "{describe}"
        );
        let setups: Vec<_> = reqs.iter().filter(|r| r.starts_with("SETUP")).collect();
        assert_eq!(setups.len(), 2);
        // The recvonly SETUP carries no Require; the sendonly does.
        assert!(!setups[0].contains("Require:"), "{}", setups[0]);
        assert!(setups[1].contains("Require:"), "{}", setups[1]);
        let play = reqs.iter().find(|r| r.starts_with("PLAY")).unwrap();
        assert!(play.contains("Require:"), "{play}");
    }

    #[tokio::test]
    async fn open_listen_only_negotiates_no_require() {
        const RECV_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 8\r\na=recvonly\r\na=control:trackID=1\r\n";
        let mut st = stub(RECV_SDP).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(false).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: false
            }
        );
        sess.close().await;
        let mut reqs = Vec::new();
        while let Ok(r) = st.got.try_recv() {
            reqs.push(r);
        }
        assert!(reqs.iter().all(|r| !r.contains("Require:")), "{reqs:?}");
    }

    #[tokio::test]
    async fn want_talk_absent_sendonly_reuses_tagged_sdp() {
        // VIGI firmware 400s ANY second DESCRIBE on a connection —
        // a tagged 2xx SDP that merely lacks sendonly must be reused
        // for the untagged session, not re-described (B118).
        const RECV_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 8\r\na=recvonly\r\na=control:trackID=1\r\n";
        let _port_guard = PORT_8800.lock().await;
        let mut st = stub(RECV_SDP).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: false
            }
        );
        let talk_mark = sess
            .marks()
            .into_iter()
            .find(|(d, _)| *d == Direction::Talk);
        assert!(
            matches!(talk_mark, Some((_, FaultClass::Session))),
            "{:?}",
            sess.marks()
        );
        sess.close().await;
        let mut describes = Vec::new();
        while let Ok(r) = st.got.try_recv() {
            if r.starts_with("DESCRIBE") {
                describes.push(r);
            }
        }
        assert_eq!(describes.len(), 1);
        assert!(describes[0].contains("Require:"));
    }

    #[tokio::test]
    async fn want_talk_551_retries_untagged() {
        // Require genuinely rejected (551) carries no SDP — the
        // untagged DESCRIBE still runs on the same connection.
        const RECV_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 8\r\na=recvonly\r\na=control:trackID=1\r\n";
        let mut st = stub_scripted(
            |head| {
                if head.starts_with("DESCRIBE") && head.contains("Require:") {
                    "551"
                } else {
                    "200"
                }
            },
            RECV_SDP,
            10,
        )
        .await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(true).await.unwrap();
        assert!(sess.caps().listen);
        sess.close().await;
        let mut describes = Vec::new();
        while let Ok(r) = st.got.try_recv() {
            if r.starts_with("DESCRIBE") {
                describes.push(r);
            }
        }
        assert_eq!(describes.len(), 2);
        assert!(describes[0].contains("Require:"));
        assert!(!describes[1].contains("Require:"));
    }

    #[tokio::test]
    #[ignore = "live probe — needs RTSP_URL env"]
    async fn live_open_smoke() {
        let u = std::env::var("RTSP_URL").unwrap();
        let parsed = url::Url::parse(&u).unwrap();
        // Optional V380 creds via env — `V380_LIVE_USER`,
        // `V380_LIVE_DEVID` (omit to exercise the ONVIF serial
        // derive), `V380_ONVIF_ADDR` (derive endpoint).
        let cfg: crate::service::CfgAccessor = std::sync::Arc::new(|| {
            let f: std::pin::Pin<
                Box<dyn std::future::Future<Output = crate::service::V380Cfg> + Send>,
            > = Box::pin(async {
                crate::service::V380Cfg {
                    device_id: std::env::var("V380_LIVE_DEVID")
                        .ok()
                        .and_then(|v| v.parse().ok()),
                    user: std::env::var("V380_LIVE_USER").ok(),
                    onvif_addr: std::env::var("V380_ONVIF_ADDR").unwrap_or_default(),
                }
            });
            f
        });
        let client = RtspAudioClient::new(parsed, None, cfg);
        let sess = client.open(true).await.unwrap();
        eprintln!("caps: {:?} marks: {:?}", sess.caps(), sess.marks());
        sess.close().await;
    }

    #[tokio::test]
    async fn talk_only_session() {
        const TALK_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 0\r\na=sendonly\r\na=control:trackID=9\r\n";
        let mut st = stub(TALK_SDP).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: false,
                talk: true
            }
        );
        // listen marked (session or capability) since nothing listens.
        assert!(sess.marks().iter().any(|(d, _)| *d == Direction::Listen));
        sess.close().await;
        let _ = &mut st;
    }

    #[tokio::test]
    async fn inactive_only_sdp_opens_nothing() {
        const INACT: &str = "v=0\r\nm=audio 0 RTP/AVP 0\r\na=inactive\r\na=control:trackID=1\r\n";
        let _port_guard = PORT_8800.lock().await;
        let st = stub(INACT).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let Err(err) = client.open(true).await else {
            panic!("expected open failure")
        };
        assert!(matches!(err, Error::Protocol(_)), "{err:?}");
        let _ = st;
    }

    #[tokio::test]
    async fn recv_pump_decodes_incoming_rtp() {
        const RECV_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 0\r\na=recvonly\r\na=control:trackID=1\r\n";
        // Server completes SETUP then pushes two PCMU $-frames (one
        // duplicate seq — must drop).
        let lis = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = lis.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let (stream, _) = lis.accept().await.unwrap();
            let (rd, mut wr) = stream.into_split();
            let mut rd = tokio::io::BufReader::new(rd);
            loop {
                let head = read_head(&mut rd).await;
                let extra = if head.starts_with("SETUP") {
                    "Session: s1\r\n"
                } else {
                    ""
                };
                let body = if head.starts_with("DESCRIBE") {
                    RECV_SDP
                } else {
                    ""
                };
                wr.write_all(reply(&head, "200 OK", extra, body).as_bytes())
                    .await
                    .unwrap();
                if head.starts_with("PLAY") {
                    break;
                }
            }
            let frame = |seq: u16, data: &[u8]| -> Vec<u8> {
                let mut f = vec![b'$', 0, 0, 0];
                let rtp = crate::rtp::build(0, seq, 0, 1, data);
                f[2..4].copy_from_slice(&u16::try_from(rtp.len()).unwrap().to_be_bytes());
                f.extend_from_slice(&rtp);
                f
            };
            wr.write_all(&frame(10, &crate::g711::encode(Codec::Pcmu, &[1000; 4])))
                .await
                .unwrap();
            wr.write_all(&frame(10, &crate::g711::encode(Codec::Pcmu, &[2000; 4])))
                .await
                .unwrap(); // dup seq — dropped
            wr.write_all(&frame(11, &crate::g711::encode(Codec::Pcmu, &[2000; 4])))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_secs(2)).await;
        });
        let client = RtspAudioClient::new(url(port), None, no_cfg());
        let sess = client.open(false).await.unwrap();
        let first = sess.recv().await.unwrap();
        assert_eq!(first.len(), 4);
        let second = sess.recv().await.unwrap();
        assert!(
            second.iter().all(|&v| (1900..2100).contains(&v)),
            "{second:?}"
        );
        sess.close().await;
        task.abort();
    }

    /// Talk-path RTSP stub — answers DESCRIBE with `sdp`, forwards
    /// `$` interleaved payloads to the returned channel.
    fn spawn_talk_stub(
        sdp: &'static str,
    ) -> (u16, tmpsc::Receiver<Vec<u8>>, tokio::task::JoinHandle<()>) {
        let (tx, got) = tmpsc::channel::<Vec<u8>>(64);
        let lis = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        lis.set_nonblocking(true).unwrap();
        let port = lis.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let lis = TcpListener::from_std(lis).unwrap();
            let (stream, _) = lis.accept().await.unwrap();
            let (rd, mut wr) = stream.into_split();
            let mut rd = tokio::io::BufReader::new(rd);
            let mut pending = Vec::new();
            loop {
                // Peek first byte — request head or $ frame.
                let mut first = [0_u8; 1];
                let n = tokio::time::timeout(Duration::from_secs(2), rd.read(&mut first))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or(0);
                if n == 0 {
                    break;
                }
                if first[0] == b'$' {
                    let mut hdr = [0_u8; 3];
                    rd.read_exact(&mut hdr).await.unwrap();
                    let len = usize::from(u16::from_be_bytes([hdr[1], hdr[2]]));
                    let mut payload = vec![0_u8; len];
                    rd.read_exact(&mut payload).await.unwrap();
                    tx.send(payload).await.unwrap();
                    continue;
                }
                let mut head = String::from_utf8(vec![first[0]]).unwrap();
                loop {
                    let mut line = String::new();
                    rd.read_line(&mut line).await.unwrap();
                    head.push_str(&line);
                    if line == "\r\n" {
                        break;
                    }
                }
                pending.push(head.clone());
                let body = if head.starts_with("DESCRIBE") {
                    sdp
                } else {
                    ""
                };
                wr.write_all(reply(&head, "200 OK", "Session: s1\r\n", body).as_bytes())
                    .await
                    .unwrap();
            }
        });
        (port, got, task)
    }

    #[test]
    fn talk_queue_bounds_samples_not_chunks() {
        let mut q = VecDeque::new();
        for _ in 0..20 {
            push_talk_chunk(&mut q, &[1_i16; 320]);
        }
        let total = q.iter().map(Vec::len).sum::<usize>();
        assert!(total <= TALK_QUEUE_SAMPLES);
        assert_eq!(total, TALK_QUEUE_SAMPLES);

        push_talk_chunk(&mut q, &[2_i16; TALK_QUEUE_SAMPLES]);
        let total = q.iter().map(Vec::len).sum::<usize>();
        assert_eq!(total, TALK_QUEUE_SAMPLES);
        assert_eq!(q.len(), 1);

        push_talk_chunk(&mut q, &[3_i16; TALK_QUEUE_SAMPLES + 160]);
        let total = q.iter().map(Vec::len).sum::<usize>();
        assert_eq!(total, TALK_QUEUE_SAMPLES);
        assert_eq!(q.len(), 1);
        assert!(q[0].iter().all(|sample| *sample == 3));

        q.clear();
        push_talk_chunk(&mut q, &[4_i16; TALK_QUEUE_SAMPLES]);
        push_talk_chunk(&mut q, &[5_i16; 160]);
        let total = q.iter().map(Vec::len).sum::<usize>();
        assert_eq!(total, TALK_QUEUE_SAMPLES);
        assert_eq!(q.len(), 2);
        assert_eq!(q[0].len(), TALK_QUEUE_SAMPLES - 160);
        assert!(q[0].iter().all(|sample| *sample == 4));
        assert!(q[1].iter().all(|sample| *sample == 5));

        q.clear();
        push_talk_chunk(&mut q, &[]);
        assert!(q.is_empty());
    }

    #[test]
    fn v380_blocks_draw_directly_from_duration_bounded_queue() {
        let mut q = VecDeque::new();
        push_talk_chunk(&mut q, &[1_i16; TALK_QUEUE_SAMPLES]);
        let block = take_talk_samples(&mut q, crate::v380::IMA_BLOCK_SAMPLES);
        assert_eq!(block.len(), crate::v380::IMA_BLOCK_SAMPLES);
        assert!(block.iter().all(|sample| *sample == 1));
        assert_eq!(
            q.iter().map(Vec::len).sum::<usize>(),
            TALK_QUEUE_SAMPLES - crate::v380::IMA_BLOCK_SAMPLES
        );

        // Hostile oversized input after partial drain still enters the
        // one authoritative bounded queue; no hidden staging buffer can
        // aggregate past 400 ms.
        push_talk_chunk(&mut q, &[2_i16; TALK_QUEUE_SAMPLES]);
        assert_eq!(q.iter().map(Vec::len).sum::<usize>(), TALK_QUEUE_SAMPLES);
    }

    #[tokio::test]
    async fn talk_pacer_writes_rtp_frames() {
        const TALK_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 0\r\na=sendonly\r\na=control:trackID=9\r\n";
        let (port, mut got, task) = spawn_talk_stub(TALK_SDP);
        let client = RtspAudioClient::new(url(port), None, no_cfg());
        let sess = client.open(true).await.unwrap();
        sess.talk(&[1000_i16; 160]).await.unwrap();
        let f1 = tokio::time::timeout(Duration::from_secs(2), got.recv())
            .await
            .unwrap()
            .unwrap();
        let p1 = rtp::parse(&f1).unwrap();
        assert_eq!(p1.pt, 0);
        assert_eq!(p1.payload.len(), 160); // one G.711 byte per sample
        sess.talk(&[1000_i16; 320]).await.unwrap(); // splits into 2 frames
        let f2 = tokio::time::timeout(Duration::from_secs(2), got.recv())
            .await
            .unwrap()
            .unwrap();
        let f3 = tokio::time::timeout(Duration::from_secs(2), got.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(rtp::parse(&f2).unwrap().payload.len(), 160);
        assert_eq!(rtp::parse(&f3).unwrap().payload.len(), 160);
        sess.close().await;
        task.abort();
    }

    #[tokio::test]
    async fn talk_burst_does_not_drop() {
        // A capture callback lands ~13×160-sample frames at once —
        // the bounded queue must absorb the whole burst undropped.
        const TALK_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 0\r\na=sendonly\r\na=control:trackID=9\r\n";
        let (port, mut got, task) = spawn_talk_stub(TALK_SDP);
        let client = RtspAudioClient::new(url(port), None, no_cfg());
        let sess = client.open(true).await.unwrap();
        for _ in 0..13 {
            sess.talk(&[7_i16; 160]).await.unwrap();
        }
        for _ in 0..13 {
            let f = tokio::time::timeout(Duration::from_secs(2), got.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(rtp::parse(&f).unwrap().payload.len(), 160);
        }
        sess.close().await;
        task.abort();
    }

    #[tokio::test]
    async fn talk_unnegotiated_errors() {
        const RECV_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 8\r\na=recvonly\r\na=control:trackID=1\r\n";
        let mut st = stub(RECV_SDP).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(false).await.unwrap();
        let Err(err) = sess.talk(&[0; 160]).await else {
            panic!("expected talk failure")
        };
        assert!(matches!(err, Error::Unsupported(Direction::Talk)));
        sess.close().await;
        let _ = &mut st;
    }

    #[tokio::test]
    async fn keepalive_fires_options() {
        const RECV_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 8\r\na=recvonly\r\na=control:trackID=1\r\n";
        let mut st = stub(RECV_SDP).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(false).await.unwrap();
        // Session timeout negotiated 60s → keepalive at 30s — too
        // long to observe; assert the plumbing only via OPTIONS
        // presence in the transcript (skip waiting).
        sess.close().await;
        let mut n_opts = 0;
        while let Ok(r) = st.got.try_recv() {
            if r.starts_with("OPTIONS") {
                n_opts += 1;
            }
        }
        assert_eq!(n_opts, 1); // the initial probe only
    }

    /// VIGI composition (V259): recvonly-only SDP on a `want_talk`
    /// open → `:8800` probe answers → talk rides the VIGI writer.
    /// Skips silently when `:8800` is already bound locally.
    #[tokio::test]
    async fn vigi_fallback_composes_duplex() {
        const RECV_SDP_V: &str =
            "v=0\r\nm=audio 0 RTP/AVP 8\r\na=recvonly\r\na=control:trackID=1\r\n";
        let _port_guard = PORT_8800.lock().await;
        let Ok(lis8800) = TcpListener::bind("127.0.0.1:8800").await else {
            return; // port held — skip
        };
        // Other want_talk tests may have failed a real `127.0.0.1`
        // dial earlier in this process — clear the gate entry.
        crate::vigi::gate_reset_for_test("127.0.0.1");
        let (tx, mut parts) = tmpsc::channel::<Vec<u8>>(32);
        tokio::spawn(async move {
            // Lazy claim ⇒ one conn for the open-time probe, another
            // per mic-hold — serve each on its own task.
            loop {
                let Ok((stream, _)) = lis8800.accept().await else {
                    return;
                };
                let tx = tx.clone();
                tokio::spawn(async move {
                    let (rd, mut wr) = stream.into_split();
                    let mut rd = tokio::io::BufReader::new(rd);
                    // 200 immediately (no auth challenge — stub posture).
                    let _ = read_head(&mut rd).await;
                    wr.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: multipart/mixed\r\n\r\n")
                        .await
                        .unwrap();
                    let mut buf = vec![0_u8; 4096];
                    // Talk-request part → session_id reply.
                    let _ = rd.read(&mut buf).await.unwrap();
                    let body = r#"{"params":{"session_id":"s1"}}"#;
                    let sid = format!(
                        "----device-stream-boundary--\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    );
                    wr.write_all(sid.as_bytes()).await.unwrap();
                    loop {
                        let n = rd.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        if tx.send(buf[..n].to_vec()).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });

        let mut st = stub(RECV_SDP_V).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: true
            }
        );
        // The talk mark candidate cleared on VIGI success.
        assert!(
            !sess.marks().iter().any(|(d, _)| *d == Direction::Talk),
            "{:?}",
            sess.marks()
        );
        // Unclaimed — ⊥ queue, ⊥ send (V275): talk must error.
        assert!(sess.talk(&[1000_i16; 160]).await.is_err());
        // Lazy claim — mic-hold acquires the `:8800` talker now.
        assert!(matches!(sess.claim_talk().await, TalkClaim::Ready));
        sess.talk(&[1000_i16; 160]).await.unwrap();
        // The pacer emits an audio/mp2t part within a tick.
        let mut got = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !got.windows(4).any(|w| w == b"\r\n\r\n") {
            let Ok(Some(chunk)) = tokio::time::timeout_at(deadline, parts.recv()).await else {
                break;
            };
            got.extend_from_slice(&chunk);
        }
        let text = String::from_utf8_lossy(&got);
        assert!(
            text.contains("audio/mp2t") || got.windows(4).any(|w| w == b"\r\n\r\n"),
            "{text}"
        );
        sess.close().await;
        let _ = &mut st;
    }

    /// Live ear-test — `SS_LIVE_TONE=1` streams a 440 Hz sine for
    /// ~15 s through the real claim+pacer path on 6eqdc. Residual
    /// chop is audible as tone stutter; the probe also fails on
    /// any send error. Not CI-safe — env-gated.
    #[tokio::test]
    async fn live_tone_probe() {
        if std::env::var("SS_LIVE_TONE").is_err() {
            return;
        }
        let cfg_path = std::env::var("SS_LIVE_CFG")
            .unwrap_or_else(|_| "/tmp/ss-run/configs/monitors/6eqdc.json".into());
        let cfg = std::fs::read_to_string(cfg_path).expect("monitor config");
        let main =
            serde_json::from_str::<serde_json::Value>(&cfg).unwrap()["sourcertsp"]["mainStream"]
                .as_str()
                .unwrap()
                .to_owned();
        let client = RtspAudioClient::new(url::Url::parse(&main).unwrap(), None, no_cfg());
        let sess = client.open(true).await.expect("open");
        assert!(sess.caps().talk, "{:?}", sess.caps());
        match sess.claim_talk().await {
            TalkClaim::Ready => {}
            other => panic!("claim {other:?}"),
        }
        // Prime the queue, then feed one 160-sample frame per 20 ms —
        // matches the pacer's drain rate so nothing drops.
        let mut phase = 0.0_f32;
        let mut frame = || {
            (0..160)
                .map(|_| {
                    phase += 440.0 * std::f32::consts::TAU / 8000.0;
                    (phase.sin() * 28_000.0) as i16
                })
                .collect::<Vec<i16>>()
        };
        for _ in 0..4 {
            sess.talk(&frame()).await.unwrap();
        }
        let start = tokio::time::Instant::now();
        for i in 0..746 {
            sess.talk(&frame()).await.unwrap();
            let target = start + Duration::from_millis(20 * (i + 1));
            if let Some(d) = target.checked_duration_since(tokio::time::Instant::now()) {
                tokio::time::sleep(d).await;
            }
        }
        sess.release_talk().await;
        sess.close().await;
    }

    #[tokio::test]
    async fn teardown_sent_on_close() {
        const RECV_SDP: &str =
            "v=0\r\nm=audio 0 RTP/AVP 8\r\na=recvonly\r\na=control:trackID=1\r\n";
        let mut st = stub(RECV_SDP).await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(false).await.unwrap();
        sess.close().await;
        let mut saw_teardown = false;
        while let Ok(r) = st.got.try_recv() {
            if r.starts_with("TEARDOWN") {
                saw_teardown = true;
                assert!(r.contains("Session: s1"), "{r}");
            }
        }
        assert!(saw_teardown);
    }

    #[tokio::test]
    async fn play_429_retries_alternate() {
        let mut primary = stub_429("PLAY", DUPLEX_SDP).await;
        let mut alt = stub_scripted(|_| "200 OK", DUPLEX_SDP, 60).await;
        let client = RtspAudioClient::new(url(primary.port), Some(url(alt.port)), no_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: true
            }
        );
        sess.close().await;

        let reqs = collect(&mut primary.got, 500).await;
        assert!(reqs.iter().any(|r| r.starts_with("PLAY")), "{reqs:?}");
        // Session id already issued at SETUP → TEARDOWN, then EOF.
        assert!(reqs.iter().any(|r| r.starts_with("TEARDOWN")), "{reqs:?}");
        assert!(reqs.iter().any(|r| r == "EOF"), "{reqs:?}");
        let alt_reqs = drain(&mut alt.got);
        assert!(
            alt_reqs.iter().any(|r| r.starts_with("PLAY")),
            "{alt_reqs:?}"
        );
    }

    #[tokio::test]
    async fn describe_429_retries_alternate() {
        let mut primary = stub_429("DESCRIBE", DUPLEX_SDP).await;
        let alt = stub_scripted(|_| "200 OK", DUPLEX_SDP, 60).await;
        let client = RtspAudioClient::new(url(primary.port), Some(url(alt.port)), no_cfg());
        let sess = client.open(false).await.unwrap();
        assert!(sess.caps().listen);
        sess.close().await;
        let reqs = collect(&mut primary.got, 500).await;
        assert!(reqs.iter().any(|r| r.starts_with("DESCRIBE")), "{reqs:?}");
        assert!(reqs.iter().any(|r| r == "EOF"), "{reqs:?}");
    }

    #[tokio::test]
    async fn options_429_retries_alternate() {
        let mut primary = stub_429("OPTIONS", DUPLEX_SDP).await;
        let alt = stub_scripted(|_| "200 OK", DUPLEX_SDP, 60).await;
        let client = RtspAudioClient::new(url(primary.port), Some(url(alt.port)), no_cfg());
        let sess = client.open(false).await.unwrap();
        assert!(sess.caps().listen);
        sess.close().await;
        let reqs = collect(&mut primary.got, 500).await;
        assert!(reqs.iter().any(|r| r.starts_with("OPTIONS")), "{reqs:?}");
        // OPTIONS was the first request — no Session id → no TEARDOWN.
        assert!(!reqs.iter().any(|r| r.starts_with("TEARDOWN")), "{reqs:?}");
        assert!(reqs.iter().any(|r| r == "EOF"), "{reqs:?}");
    }

    #[tokio::test]
    async fn setup_429_retries_alternate() {
        let primary = stub_429("SETUP", DUPLEX_SDP).await;
        let mut alt = stub_scripted(|_| "200 OK", DUPLEX_SDP, 60).await;
        let client = RtspAudioClient::new(url(primary.port), Some(url(alt.port)), no_cfg());
        let sess = client.open(false).await.unwrap();
        assert!(sess.caps().listen);
        sess.close().await;
        let alt_reqs = drain(&mut alt.got);
        assert!(
            alt_reqs.iter().any(|r| r.starts_with("PLAY")),
            "{alt_reqs:?}"
        );
    }

    #[tokio::test]
    async fn play_429_without_alternate_is_stream_limit() {
        let _g = PORT_8800.lock().await;
        let mut primary = stub_429("PLAY", DUPLEX_SDP).await;
        let client = RtspAudioClient::new(url(primary.port), None, no_cfg());
        let Err(err) = client.open(false).await else {
            panic!("expected StreamLimit");
        };
        assert!(matches!(err, Error::StreamLimit), "{err:?}");
        assert_eq!(err.class(), FaultClass::Transport);
        // Payload-free — no URL can leak into error ctrls (V258).
        assert!(!format!("{err}").contains("rtsp"), "{err}");
        let reqs = collect(&mut primary.got, 500).await;
        assert!(reqs.iter().any(|r| r == "EOF"), "{reqs:?}");
    }

    #[tokio::test]
    async fn both_urls_429_propagates_stream_limit() {
        let _g = PORT_8800.lock().await;
        let primary = stub_429("PLAY", DUPLEX_SDP).await;
        let alt = stub_429("PLAY", DUPLEX_SDP).await;
        let client = RtspAudioClient::new(url(primary.port), Some(url(alt.port)), no_cfg());
        let Err(err) = client.open(false).await else {
            panic!("expected StreamLimit");
        };
        assert!(matches!(err, Error::StreamLimit), "{err:?}");
    }

    #[tokio::test]
    async fn same_endpoint_alternate_not_retried() {
        let _g = PORT_8800.lock().await;
        let mut primary = stub_429("PLAY", DUPLEX_SDP).await;
        // Same endpoint, different userinfo → deduped at construction.
        let creds = url::Url::parse(&format!(
            "rtsp://u%40x:p%40ss@127.0.0.1:{}/live",
            primary.port
        ))
        .unwrap();
        let client = RtspAudioClient::new(url(primary.port), Some(creds), no_cfg());
        let Err(err) = client.open(false).await else {
            panic!("expected StreamLimit");
        };
        assert!(matches!(err, Error::StreamLimit), "{err:?}");
        let reqs = drain(&mut primary.got);
        // A self-retry would re-run the whole handshake on a second
        // connection — got holds exactly one DESCRIBE + one PLAY.
        assert_eq!(
            1,
            reqs.iter().filter(|r| r.starts_with("DESCRIBE")).count(),
            "{reqs:?}"
        );
        assert_eq!(
            1,
            reqs.iter().filter(|r| r.starts_with("PLAY")).count(),
            "{reqs:?}"
        );
    }

    #[tokio::test]
    async fn alternate_capability_marks_stay_session_only() {
        let _g = PORT_8800.lock().await;
        let primary = stub_429("PLAY", DUPLEX_SDP).await;
        // Alt SDP: sendonly AAC → talk capability mark (codec-less);
        // 127.0.0.1:8800 refused → mark survives, downgraded alt-side.
        let mut alt = stub_scripted(|_| "200 OK", ALT_AAC_TALK_SDP, 60).await;
        let client = RtspAudioClient::new(url(primary.port), Some(url(alt.port)), no_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: false
            }
        );
        for (d, class) in sess.marks() {
            assert_eq!(
                FaultClass::Session,
                class,
                "alt-learned {d:?} mark must not persist as capability"
            );
        }
        sess.close().await;
        let _ = &mut alt;
    }

    #[tokio::test]
    async fn keepalive_non_2xx_kills_session() {
        let _g = PORT_8800.lock().await;
        // First OPTIONS answers the handshake probe; later ones 500.
        let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = count.clone();
        let mut st = stub_scripted(
            move |head| {
                if head.starts_with("OPTIONS")
                    && c.fetch_add(1, std::sync::atomic::Ordering::Relaxed) > 0
                {
                    "500 Internal Server Error"
                } else {
                    "200 OK"
                }
            },
            DUPLEX_SDP,
            2,
        )
        .await;
        let client = RtspAudioClient::new(url(st.port), None, no_cfg());
        let sess = client.open(false).await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), sess.wait_dead())
            .await
            .expect("session must die on keepalive 500");
        sess.close().await;
        let _ = &mut st;
    }

    // ── V380 fallback (V278–V281) ────────────────────────────────

    /// `1168` reply bytes — fields per `parse_login_resp`.
    fn v380_reply(
        result: i32,
        version: u8,
        n_channels: u8,
        n_audio_pri: u8,
        n_speaker: u8,
    ) -> Vec<u8> {
        let mut b = vec![0_u8; 68];
        b[0..4].copy_from_slice(&1168_u32.to_le_bytes());
        b[4..8].copy_from_slice(&result.to_le_bytes());
        b[12] = version;
        b[13..17].copy_from_slice(&0x1234_u32.to_le_bytes()); // ticket
        b[63] = n_channels;
        b[64] = n_audio_pri;
        b[66] = n_speaker;
        b
    }

    struct V380Stub {
        conns: std::sync::Arc<std::sync::atomic::AtomicU32>,
        _task: tokio::task::JoinHandle<()>,
    }

    /// `:8800` stub — each accepted conn reads the 256 B login,
    /// replies `1168` with `results[conn_idx]` (clamped to last),
    /// then stays open for any follow-up packets.
    /// `garbage` replies a non-`1168` head instead.
    async fn v380_stub(
        results: &'static [i32],
        version: u8,
        audio_pri: u8,
        speaker: u8,
    ) -> Option<V380Stub> {
        let lis = TcpListener::bind("127.0.0.1:8800").await.ok()?;
        let conns = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let conns2 = conns.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = lis.accept().await else {
                    return;
                };
                let idx =
                    usize::try_from(conns2.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
                        .unwrap_or_default();
                tokio::spawn(async move {
                    let (mut rd, mut wr) = stream.into_split();
                    // Dialect sniff — a non-`1167` head (e.g. a VIGI
                    // HTTP POST probing the same port) gets an instant
                    // close rather than a stall on a partial packet.
                    let mut head = [0_u8; 4];
                    if rd.read_exact(&mut head).await.is_err() {
                        return;
                    }
                    if u32::from_le_bytes(head) != 1167 {
                        return;
                    }
                    let mut pkt = [0_u8; 256];
                    pkt[0..4].copy_from_slice(&head);
                    if rd.read_exact(&mut pkt[4..]).await.is_err() {
                        return;
                    }
                    let result = results[idx.min(results.len() - 1)];
                    let resp = v380_reply(result, version, 1, audio_pri, speaker);
                    if wr.write_all(&resp).await.is_err() {
                        return;
                    }
                    let mut sink = vec![0_u8; 512];
                    loop {
                        if rd.read(&mut sink).await.unwrap_or(0) == 0 {
                            return;
                        }
                    }
                });
            }
        });
        Some(V380Stub { conns, _task: task })
    }

    fn v380_cfg() -> crate::service::CfgAccessor {
        std::sync::Arc::new(|| {
            let f: std::pin::Pin<
                Box<dyn std::future::Future<Output = crate::service::V380Cfg> + Send>,
            > = Box::pin(async {
                crate::service::V380Cfg {
                    device_id: Some(46_078_507),
                    ..Default::default()
                }
            });
            f
        })
    }

    fn url_creds(port: u16) -> url::Url {
        url_creds_ch(port, 0)
    }

    fn url_creds_ch(port: u16, channel: u32) -> url::Url {
        url::Url::parse(&format!(
            "rtsp://admin:pass@127.0.0.1:{port}/live/ch{channel:02}_0"
        ))
        .unwrap()
    }

    /// Video-only SDP — both audio directions uncovered.
    const VIDEO_SDP: &str = "v=0\r\nm=video 0 RTP/AVP 96\r\na=control:trackID=0\r\n";
    /// Listen-only SDP — talk uncovered.
    const RECV_SDP_V380: &str =
        "v=0\r\nm=audio 0 RTP/AVP 8\r\na=recvonly\r\na=control:trackID=1\r\n";
    /// Talk-only SDP — listen uncovered.
    const SEND_SDP_V380: &str =
        "v=0\r\nm=audio 0 RTP/AVP 0\r\na=sendonly\r\na=control:trackID=9\r\n";

    /// `1001`+caps ⇒ pure-V380 compose — both directions served,
    /// select-minted marks dropped, RTSP conn closed post-select.
    #[tokio::test]
    async fn v380_1001_composes_pure_and_closes_rtsp() {
        let _g = PORT_8800.lock().await;
        let Some(v) = v380_stub(&[1001], 3, 1, 1).await else {
            return;
        };
        let mut st = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: true
            }
        );
        assert!(sess.marks().is_empty(), "{:?}", sess.marks());
        assert!(sess.claims_lazily());
        // Pure-V380 ⇒ the RTSP conn closed post-select (EOF marker).
        let saw_eof = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(m) = st.got.recv().await {
                if m == "EOF" {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        assert!(saw_eof, "selection-arm pure-V380 must close the RTSP conn");
        sess.close().await;
        drop(v);
    }

    /// caps-zero oracle ⇒ session still composes, session-class
    /// marks on both directions, deduped.
    #[tokio::test]
    async fn v380_caps_zero_composes_session_marks() {
        let _g = PORT_8800.lock().await;
        let Some(_v) = v380_stub(&[1001], 3, 0, 0).await else {
            return;
        };
        let mut st = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: false,
                talk: false
            }
        );
        assert_eq!(
            sess.marks(),
            vec![
                (Direction::Listen, FaultClass::Session),
                (Direction::Talk, FaultClass::Session),
            ]
        );
        let _ = &mut st;
        sess.close().await;
    }

    /// `nChannels = 0` still clamps any parsed nonzero index to
    /// channel 0 — the oracle has no valid nonzero channel.
    #[tokio::test]
    async fn v380_zero_channel_oracle_clamps_channel() {
        let _g = PORT_8800.lock().await;
        let Some(mut st) = v380_stream_stub_channels(1, 1, 0).await else {
            return;
        };
        let rtsp = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds_ch(rtsp.port, 1), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        sess.note_listen(1).await;
        sess.claim_listen().await.unwrap();
        let ch = tokio::time::timeout(Duration::from_secs(2), st.open_ch.recv())
            .await
            .expect("stream-open channel within 2s")
            .expect("channel receiver");
        assert_eq!(ch, 0, "zero-channel oracle clamps parsed ch01");
        drop(rtsp);
        sess.close().await;
    }

    /// `1001`+`version`≥31 ⇒ session marks both dirs, still `Ok`.
    #[tokio::test]
    async fn v380_version31_composes_session_marks() {
        let _g = PORT_8800.lock().await;
        let Some(_v) = v380_stub(&[1001], 31, 1, 1).await else {
            return;
        };
        let mut st = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: false,
                talk: false
            }
        );
        assert!(
            sess.marks().iter().all(|(_, c)| *c == FaultClass::Session),
            "{:?}",
            sess.marks()
        );
        assert_eq!(
            sess.open_advisory().as_deref(),
            Some("v380 dialect >=31: AES-media unavailable")
        );
        let _ = &mut st;
        sess.close().await;
    }

    /// Creds verdict non-fatal when a direction composed — the
    /// negotiated listen survives a talk-arm `1018`.
    #[tokio::test]
    async fn v380_creds_fault_nonfatal_with_listen() {
        let _g = PORT_8800.lock().await;
        let Some(_v) = v380_stub(&[1018], 3, 1, 1).await else {
            return;
        };
        let mut st = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: false
            }
        );
        assert!(
            sess.open_advisory().is_some_and(|m| m.contains("1018")),
            "advisory carries the creds verdict"
        );
        let _ = &mut st;
        sess.close().await;
    }

    /// Creds verdict fatal when nothing composed — the `1018`
    /// message rides the open error.
    #[tokio::test]
    async fn v380_creds_fault_fatal_when_nothing_composed() {
        let _g = PORT_8800.lock().await;
        let Some(_v) = v380_stub(&[1018], 3, 1, 1).await else {
            return;
        };
        let mut st = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let r = client.open(true).await;
        let Err(err) = r else {
            panic!("expected creds-fatal open fault")
        };
        assert!(format!("{err:?}").contains("1018"), "{err:?}");
        let _ = &mut st;
    }

    /// ⊥-`1168` ⊥-V380 ⇒ `select`-minted marks degrade to
    /// `Session`-class — the absent-`m=audio` `Capability` on an
    /// unanswered dialect ⊥ persists.
    #[tokio::test]
    async fn v380_unanswered_downgrades_select_marks() {
        let _g = PORT_8800.lock().await;
        // ⊥ :8800 bound — the probe's dial faults.
        let mut st = stub_scripted(|_| "200 OK", SEND_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: false,
                talk: true
            }
        );
        assert_eq!(
            sess.marks(),
            vec![(Direction::Listen, FaultClass::Session)],
            "{:?}",
            sess.marks()
        );
        let _ = &mut st;
        sess.close().await;
    }

    /// A VIGI `Refused` verdict mark keeps its `Capability` class
    /// through a ⊥-`1168` V380 outcome — the downgrade covers
    /// `select`-produced marks only.
    #[tokio::test]
    async fn v380_vigi_verdict_mark_keeps_class() {
        let _g = PORT_8800.lock().await;
        // Conn1 VIGI Refused; conn2 replies garbage (non-`1168`).
        let lis = TcpListener::bind("127.0.0.1:8800").await;
        let Ok(lis) = lis else { return };
        crate::vigi::gate_reset_for_test("127.0.0.1");
        let idx = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let idx2 = idx.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = lis.accept().await else {
                    return;
                };
                let n = idx2.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                tokio::spawn(async move {
                    let (rd, mut wr) = stream.into_split();
                    let mut rd = tokio::io::BufReader::new(rd);
                    if n == 0 {
                        let _ = read_head(&mut rd).await;
                        _ = wr
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: multipart/mixed\r\n\r\n")
                            .await;
                        let mut buf = vec![0_u8; 4096];
                        let _ = rd.read(&mut buf).await.unwrap_or(0);
                        let body = r#"{"params":{"error_code":-1}}"#;
                        let part = format!(
                            "----device-stream-boundary--\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        _ = wr.write_all(part.as_bytes()).await;
                        return;
                    }
                    let mut pkt = [0_u8; 256];
                    if rd.read_exact(&mut pkt).await.is_err() {
                        return;
                    }
                    _ = wr.write_all(b"\xde\xad\xbe\xef garbage head").await;
                });
            }
        });
        let mut st = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: false
            }
        );
        assert_eq!(
            sess.marks(),
            vec![(Direction::Talk, FaultClass::Capability)],
            "{:?}",
            sess.marks()
        );
        let _ = &mut st;
        sess.close().await;
    }

    /// Empty creds ⇒ the probe skips (V246 posture) — ⊥ an
    /// evaluated outcome: the `Capability` mark keeps its class.
    #[tokio::test]
    async fn v380_empty_creds_skips_probe() {
        let _g = PORT_8800.lock().await;
        let Some(v) = v380_stub(&[1001], 3, 1, 1).await else {
            return;
        };
        let mut st = stub_scripted(|_| "200 OK", SEND_SDP_V380, 60).await;
        // url() carries ⊥ userinfo.
        let client = RtspAudioClient::new(url(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: false,
                talk: true
            }
        );
        assert_eq!(
            sess.marks(),
            vec![(Direction::Listen, FaultClass::Capability)],
            "{:?}",
            sess.marks()
        );
        assert_eq!(v.conns.load(std::sync::atomic::Ordering::Relaxed), 0);
        let _ = &mut st;
        sess.close().await;
    }

    /// Fault arm: DESCRIBE fault + `1001` ⇒ pure-V380 session.
    #[tokio::test]
    async fn v380_fault_arm_composes_pure() {
        let _g = PORT_8800.lock().await;
        let Some(_v) = v380_stub(&[1001], 3, 1, 1).await else {
            return;
        };
        let mut st = stub_scripted(
            |head| {
                if head.starts_with("DESCRIBE") {
                    "500 Internal Server Error"
                } else {
                    "200 OK"
                }
            },
            VIDEO_SDP,
            60,
        )
        .await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: true
            }
        );
        assert!(sess.marks().is_empty(), "{:?}", sess.marks());
        let _ = &mut st;
        sess.close().await;
    }

    /// Fault arm ⊥-V380 ⇒ the original RTSP fault propagates.
    #[tokio::test]
    async fn v380_fault_arm_propagates_original_fault() {
        let _g = PORT_8800.lock().await;
        // ⊥ :8800 bound — V380 dial faults.
        let mut st = stub_scripted(
            |head| {
                if head.starts_with("DESCRIBE") {
                    "500 Internal Server Error"
                } else {
                    "200 OK"
                }
            },
            VIDEO_SDP,
            60,
        )
        .await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let r = client.open(true).await;
        let Err(err) = r else {
            panic!("expected original fault to propagate")
        };
        assert!(format!("{err:?}").contains("500"), "{err:?}");
        let _ = &mut st;
    }

    /// `429` propagates to the alt-URL retry unprobed — the V380
    /// stub sees ⊥ conns.
    #[tokio::test]
    async fn v380_429_retries_alt_unprobed() {
        let _g = PORT_8800.lock().await;
        let Some(v) = v380_stub(&[1001], 3, 1, 1).await else {
            return;
        };
        let mut primary = stub_scripted(
            |head| {
                if head.starts_with("OPTIONS") {
                    "429 Too Many Requests"
                } else {
                    "200 OK"
                }
            },
            VIDEO_SDP,
            60,
        )
        .await;
        let mut alt = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(
            url_creds(primary.port),
            Some(url_creds(alt.port)),
            v380_cfg(),
        );
        let sess = client.open(true).await.unwrap();
        // Alt yielded a listen track; talk stayed uncovered — the
        // probe MAY run on the alt URL (it's the surviving attempt),
        // but the primary's `429` itself was ⊥-probed.
        assert!(sess.caps().listen);
        let _ = (&mut primary, &mut alt);
        drop(v);
        sess.close().await;
    }

    /// Mixed compose — RTSP listen + V380 talk keeps the conn:
    /// SETUP + PLAY ran, no EOF.
    #[tokio::test]
    async fn v380_mixed_compose_keeps_rtsp() {
        let _g = PORT_8800.lock().await;
        let Some(_v) = v380_stub(&[1001], 3, 0, 1).await else {
            return;
        };
        let mut st = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert_eq!(
            sess.caps(),
            AudioCaps {
                listen: true,
                talk: true
            }
        );
        assert!(sess.marks().is_empty(), "{:?}", sess.marks());
        // The conn stayed — SETUP + PLAY requests ran.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let mut saw_setup = false;
        let mut saw_play = false;
        while let Ok(m) = st.got.try_recv() {
            saw_setup |= m.starts_with("SETUP");
            saw_play |= m.starts_with("PLAY");
        }
        assert!(saw_setup && saw_play, "mixed compose must SETUP+PLAY");
        sess.close().await;
    }

    /// `:8800` claim stub — every conn answers `1167` with `1001`,
    /// then an 85 B `377` handshake replies `talk_result`; `180`
    /// blocks (272 B) stream into `frames`. `closed` reports the
    /// conn index on server-side EOF; `kill` severs live conns.
    struct V380TalkStub {
        conns: std::sync::Arc<std::sync::atomic::AtomicU32>,
        frames: tmpsc::Receiver<Vec<u8>>,
        closed: tmpsc::Receiver<u32>,
        kill: std::sync::Arc<tokio::sync::Notify>,
        _task: tokio::task::JoinHandle<()>,
    }

    async fn v380_talk_stub(talk_result: i32) -> Option<V380TalkStub> {
        let lis = TcpListener::bind("127.0.0.1:8800").await.ok()?;
        let conns = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let (frames_tx, frames) = tmpsc::channel::<Vec<u8>>(64);
        let (closed_tx, closed) = tmpsc::channel::<u32>(64);
        let kill = std::sync::Arc::new(tokio::sync::Notify::new());
        let conns2 = conns.clone();
        let kill2 = kill.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = lis.accept().await else {
                    return;
                };
                let idx = conns2.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let frames_tx = frames_tx.clone();
                let closed_tx = closed_tx.clone();
                let kill = kill2.clone();
                tokio::spawn(async move {
                    let (mut rd, mut wr) = stream.into_split();
                    // Dialect sniff — the head picks the conn role:
                    // `1167` ⇒ login conn (a second packet on it =
                    // a same-conn media cmd ⇒ close, the live
                    // posture); `377` ⇒ the cross-conn talk conn;
                    // anything else (VIGI probe) closes instantly.
                    let mut head = [0_u8; 4];
                    if rd.read_exact(&mut head).await.is_err() {
                        return;
                    }
                    match u32::from_le_bytes(head) {
                        1167 => {
                            let mut pkt = [0_u8; 256];
                            pkt[0..4].copy_from_slice(&head);
                            if rd.read_exact(&mut pkt[4..]).await.is_err() {
                                return;
                            }
                            if wr.write_all(&v380_reply(1001, 3, 1, 1, 1)).await.is_err() {
                                return;
                            }
                            // Any further packet on the login conn ⇒
                            // same-conn media cmd ⇒ close (live rule).
                            let mut one = [0_u8; 1];
                            _ = rd.read_exact(&mut one).await;
                        }
                        377 => {
                            // `377` handshake — 85 B, channel u32@12.
                            let mut rest = [0_u8; 81];
                            if rd.read_exact(&mut rest).await.is_err() {
                                _ = closed_tx.send(idx).await;
                                return;
                            }
                            let mut r = [0_u8; 8];
                            r[0..4].copy_from_slice(&477_u32.to_le_bytes());
                            r[4..8].copy_from_slice(&talk_result.to_le_bytes());
                            if wr.write_all(&r).await.is_err() {
                                return;
                            }
                            if talk_result != 1001 {
                                return; // refused claim — the conn dies
                            }
                            let mut f = [0_u8; 272];
                            loop {
                                tokio::select! {
                                    n = rd.read_exact(&mut f) => {
                                        if n.is_err() {
                                            _ = closed_tx.send(idx).await;
                                            return;
                                        }
                                        if frames_tx.send(f.to_vec()).await.is_err() {
                                            return;
                                        }
                                    }
                                    () = kill.notified() => {
                                        _ = closed_tx.send(idx).await;
                                        return;
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                });
            }
        });
        Some(V380TalkStub {
            conns,
            frames,
            closed,
            kill,
            _task: task,
        })
    }

    /// A silent-but-open peer must not stall session close behind
    /// an unanswered TEARDOWN — the active-close posture (talker
    /// release, task aborts) waits on a bounded request only.
    #[tokio::test]
    async fn close_completes_when_peer_stonewalls_teardown() {
        let st = stub_scripted(
            |head| {
                if head.starts_with("TEARDOWN") {
                    ""
                } else {
                    "200 OK"
                }
            },
            RECV_SDP_V380,
            60,
        )
        .await;
        let client = RtspAudioClient::new(url(st.port), None, v380_cfg());
        let sess = client.open(false).await.unwrap();
        tokio::time::timeout(Duration::from_secs(REQ_TIMEOUT.as_secs() + 3), sess.close())
            .await
            .expect("close must complete despite a stonewalled TEARDOWN");
    }

    /// Backlog burst right at claim completion must still hold the
    /// realtime cadence: the pacing chain anchors at the first send,
    /// ⊥ the claim-install instant — otherwise the first inter-block
    /// gap can collapse to one or two ticks.
    #[tokio::test]
    async fn v380_first_gap_holds_cadence_under_burst() {
        let _g = PORT_8800.lock().await;
        let Some(mut v) = v380_talk_stub(1001).await else {
            return;
        };
        let st = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert!(matches!(sess.claim_talk().await, TalkClaim::Ready));
        // Burst: several blocks worth of PCM lands immediately after
        // the claim completes — the worst case for anchor drift.
        for _ in 0..20 {
            sess.talk(&[1000_i16; 160]).await.unwrap();
        }
        let mut last_at = None;
        for _ in 0..3_u8 {
            let f = tokio::time::timeout(Duration::from_secs(2), v.frames.recv())
                .await
                .expect("a 180 block within 2s")
                .expect("frame channel open");
            let at = tokio::time::Instant::now();
            if let Some(prev) = last_at {
                let gap = at.duration_since(prev);
                assert!(
                    gap >= Duration::from_millis(53),
                    "inter-block gap must hold >= 53 ms (63.125 - half tick): {gap:?}"
                );
            }
            last_at = Some(at);
            assert_eq!(u32::from_le_bytes(f[0..4].try_into().unwrap()), 180);
        }
    }

    /// Claim success ⇒ `180` blocks stream onto the claim conn —
    /// 272 B framed (cmd `180`, codec `22`, 256 B payload, seq++).
    #[tokio::test]
    async fn v380_claim_paces_180_blocks() {
        let _g = PORT_8800.lock().await;
        let Some(mut v) = v380_talk_stub(1001).await else {
            return;
        };
        let st = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert!(sess.caps().talk, "{:?}", sess.caps());
        // Unclaimed ⇒ ⊥ sends (V282 lazy posture).
        assert!(sess.talk(&[0_i16; 160]).await.is_err());
        let pre_claim_conns = v.conns.load(std::sync::atomic::Ordering::Relaxed);
        assert!(matches!(sess.claim_talk().await, TalkClaim::Ready));
        // Two fresh conns for the claim (login + talk), independent
        // of whether the gated VIGI fallback probe dialed first.
        assert_eq!(
            v.conns.load(std::sync::atomic::Ordering::Relaxed),
            pre_claim_conns + 2
        );
        // >505 samples ⇒ one `180` per drain; 3 blocks expected.
        for _ in 0..10 {
            sess.talk(&[1000_i16; 160]).await.unwrap();
        }
        let mut last_at = None;
        for want_seq in 0..3_u8 {
            let f = tokio::time::timeout(Duration::from_secs(2), v.frames.recv())
                .await
                .expect("a 180 block within 2s")
                .expect("frame channel open");
            let at = tokio::time::Instant::now();
            if let Some(prev) = last_at {
                assert!(
                    at.duration_since(prev) >= Duration::from_millis(45),
                    "backlog must not drain blocks faster than realtime: {:?}",
                    at.duration_since(prev)
                );
            }
            last_at = Some(at);
            assert_eq!(f.len(), 272);
            assert_eq!(u32::from_le_bytes(f[0..4].try_into().unwrap()), 180);
            assert_eq!(f[6], 22, "codecType IMA");
            assert_eq!(u16::from_le_bytes(f[13..15].try_into().unwrap()), 256);
            assert_eq!(f[15], want_seq, "seq increments per block");
        }
        sess.close().await;
    }

    /// `477`≠`1001` ⇒ `Busy` — availability verdict ⊥ capability
    /// evidence: ⊥ mark, lock released, a re-claim re-tries.
    #[tokio::test]
    async fn v380_claim_477_fail_is_busy_no_mark() {
        let _g = PORT_8800.lock().await;
        let Some(v) = v380_talk_stub(1009).await else {
            return;
        };
        let st = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        let before = sess.marks();
        assert!(matches!(sess.claim_talk().await, TalkClaim::Busy));
        assert_eq!(sess.marks(), before, "a 477 verdict ⊥ mint marks");
        // The claim lock released — a second attempt resolves too.
        assert!(matches!(sess.claim_talk().await, TalkClaim::Busy));
        drop(v);
        sess.close().await;
    }

    /// Mid-hold conn death ⇒ the claim-scoped dead signal carries
    /// the generation — ⊥ a session mark, ⊥ session death; a
    /// re-claim lands a fresh conn.
    #[tokio::test]
    async fn v380_mid_hold_death_signals_talk_dead() {
        let _g = PORT_8800.lock().await;
        let Some(v) = v380_talk_stub(1001).await else {
            return;
        };
        let st = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        let mut dead = sess.talk_dead_rx().expect("lazy talk_dead_rx");
        assert!(matches!(sess.claim_talk().await, TalkClaim::Ready));
        // Backlog of blocks so the pacer keeps sending into the
        // severed conn — the fault must surface within a few ticks.
        for _ in 0..20 {
            sess.talk(&[1000_i16; 160]).await.unwrap();
        }
        v.kill.notify_waiters();
        tokio::time::timeout(Duration::from_secs(3), dead.changed())
            .await
            .expect("talk dead signal within 3s")
            .expect("signal");
        assert_eq!(*dead.borrow(), 1, "generation of the first claim");
        // The session itself survives — only the claim died.
        assert!(!*sess.dead_rx().borrow());
        // Talker dropped ⇒ unclaimed error until a re-claim.
        assert!(sess.talk(&[0_i16; 160]).await.is_err());
        assert!(matches!(sess.claim_talk().await, TalkClaim::Ready));
        drop(v);
        sess.close().await;
    }

    /// Release ⇒ the claim conn closes (server-side EOF) + the slot
    /// frees — `talk()` unclaims again, a re-claim re-connects.
    #[tokio::test]
    async fn v380_release_closes_conn_and_frees_slot() {
        let _g = PORT_8800.lock().await;
        let Some(mut v) = v380_talk_stub(1001).await else {
            return;
        };
        let st = stub_scripted(|_| "200 OK", RECV_SDP_V380, 60).await;
        let client = RtspAudioClient::new(url_creds(st.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert!(matches!(sess.claim_talk().await, TalkClaim::Ready));
        sess.release_talk().await;
        // The talk conn (idx 2 — probe 0, claim login 1) EOFs
        // server-side.
        let saw_close = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if v.closed.recv().await == Some(2) {
                    return true;
                }
            }
        })
        .await
        .unwrap_or(false);
        assert!(saw_close, "release must close the claim conn");
        assert!(sess.talk(&[0_i16; 160]).await.is_err());
        assert!(matches!(sess.claim_talk().await, TalkClaim::Ready));
        assert_eq!(v.conns.load(std::sync::atomic::Ordering::Relaxed), 5);
        drop(v);
        sess.close().await;
    }

    struct V380StreamStub {
        conns: std::sync::Arc<std::sync::atomic::AtomicU32>,
        /// Feed raw `0x7f` fragment bytes onto stream conns.
        feed: broadcast::Sender<Vec<u8>>,
        /// `8449` keepalives observed — the channel field.
        ka: tmpsc::Receiver<u32>,
        /// One event per `303` stream-start.
        started: tmpsc::Receiver<()>,
        /// Conn EOF/kill observed — the conn index.
        closed: tmpsc::Receiver<u32>,
        /// `301` channel values observed, in conn order.
        open_ch: tmpsc::Receiver<u32>,
        /// Kill every live conn.
        kill: std::sync::Arc<tokio::sync::Notify>,
        _task: tokio::task::JoinHandle<()>,
    }

    /// `:8800` stream stub — `1167` → `301` → `303`, then feed
    /// mode: scripted fragments out, `8449` keepalives + conn
    /// EOF/kill reported. Caps ride the `1168` reply.
    #[allow(clippy::too_many_lines)]
    async fn v380_stream_stub(audio_pri: u8, speaker: u8) -> Option<V380StreamStub> {
        v380_stream_stub_channels(audio_pri, speaker, 1).await
    }

    async fn v380_stream_stub_channels(
        audio_pri: u8,
        speaker: u8,
        n_channels: u8,
    ) -> Option<V380StreamStub> {
        let lis = TcpListener::bind("127.0.0.1:8800").await.ok()?;
        let conns = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let (feed_tx, _) = broadcast::channel::<Vec<u8>>(16);
        let (ka_tx, ka) = tmpsc::channel::<u32>(64);
        let (started_tx, started) = tmpsc::channel::<()>(16);
        let (closed_tx, closed) = tmpsc::channel::<u32>(64);
        let (open_ch_tx, open_ch) = tmpsc::channel::<u32>(64);
        let kill = std::sync::Arc::new(tokio::sync::Notify::new());
        let conns2 = conns.clone();
        let kill2 = kill.clone();
        let feed_tx2 = feed_tx.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = lis.accept().await else {
                    return;
                };
                let idx = conns2.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let mut feed_rx = feed_tx2.subscribe();
                let (ka_tx, started_tx, closed_tx, open_ch_tx) = (
                    ka_tx.clone(),
                    started_tx.clone(),
                    closed_tx.clone(),
                    open_ch_tx.clone(),
                );
                let kill = kill2.clone();
                tokio::spawn(async move {
                    let (mut rd, mut wr) = stream.into_split();
                    // Dialect sniff — the claim splits conns: `1167`
                    // heads = the login conn (reply `1168`, hold till
                    // close), `301` = the stream conn carrying a
                    // cross-conn ticket. Other heads close instantly,
                    // ⊥ stall on a partial packet.
                    let mut head = [0_u8; 4];
                    if rd.read_exact(&mut head).await.is_err() {
                        return;
                    }
                    if u32::from_le_bytes(head) == 1167 {
                        let mut pkt = [0_u8; 256];
                        pkt[0..4].copy_from_slice(&head);
                        if rd.read_exact(&mut pkt[4..]).await.is_err() {
                            return;
                        }
                        if wr
                            .write_all(&v380_reply(1001, 3, n_channels, audio_pri, speaker))
                            .await
                            .is_err()
                        {
                            return;
                        }
                        // Login conn idles until the claim drops it.
                        let mut sink = Vec::new();
                        _ = rd.read_buf(&mut sink).await;
                        return;
                    }
                    if u32::from_le_bytes(head) != 301 {
                        return;
                    }
                    let mut open = [0_u8; 256];
                    open[0..4].copy_from_slice(&head);
                    if rd.read_exact(&mut open[4..]).await.is_err() {
                        _ = closed_tx.send(idx).await;
                        return;
                    }
                    _ = open_ch_tx
                        .send(u32::from_le_bytes(open[8..12].try_into().unwrap()))
                        .await;
                    let mut resp = [0_u8; 32];
                    resp[0..4].copy_from_slice(&401_u32.to_le_bytes());
                    resp[4..8].copy_from_slice(&1001_i32.to_le_bytes());
                    resp[8..10].copy_from_slice(&20_u16.to_le_bytes());
                    if wr.write_all(&resp).await.is_err() {
                        return;
                    }
                    // `303` stream-start (256 B) → feed mode.
                    let mut start = [0_u8; 256];
                    if rd.read_exact(&mut start).await.is_err() {
                        _ = closed_tx.send(idx).await;
                        return;
                    }
                    if u32::from_le_bytes(start[0..4].try_into().unwrap()) != 303 {
                        _ = closed_tx.send(idx).await;
                        return;
                    }
                    _ = started_tx.send(()).await;
                    let mut ka_buf = Vec::new();
                    loop {
                        tokio::select! {
                            f = feed_rx.recv() => {
                                match f {
                                    Ok(bytes) => {
                                        if wr.write_all(&bytes).await.is_err() {
                                            break;
                                        }
                                    }
                                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                                    Err(_) => break,
                                }
                            }
                            r = rd.read_buf(&mut ka_buf) => {
                                match r {
                                    Ok(0) | Err(_) => break,
                                    Ok(_) => {
                                        while ka_buf.len() >= 16 {
                                            if u32::from_le_bytes(
                                                ka_buf[0..4].try_into().unwrap(),
                                            ) == 8449
                                            {
                                                _ = ka_tx
                                                    .send(u32::from_le_bytes(
                                                        ka_buf[4..8]
                                                            .try_into()
                                                            .unwrap(),
                                                    ))
                                                    .await;
                                            }
                                            ka_buf.drain(..16);
                                        }
                                    }
                                }
                            }
                            () = kill.notified() => break,
                        }
                    }
                    _ = closed_tx.send(idx).await;
                });
            }
        });
        Some(V380StreamStub {
            conns,
            feed: feed_tx,
            ka,
            started,
            closed,
            open_ch,
            kill,
            _task: task,
        })
    }

    /// `0x7f` fragment — `type`@1, `total`@3, `idx`@5, `len`@7.
    fn v380_frag(type_: u8, total: u16, idx: u16, payload: &[u8]) -> Vec<u8> {
        let mut f = Vec::with_capacity(12 + payload.len());
        f.extend_from_slice(&[0x7f, type_, 0]);
        f.extend_from_slice(&total.to_le_bytes());
        f.extend_from_slice(&idx.to_le_bytes());
        f.extend_from_slice(
            &u16::try_from(payload.len())
                .unwrap_or(u16::MAX)
                .to_le_bytes(),
        );
        f.extend_from_slice(&[0, 0, 0]);
        f.extend_from_slice(payload);
        f
    }

    /// A typed audio frame — 16 B inner hdr (`codecType`@4, live
    /// v3-era wire) + `blocks` × 256 B IMA blocks.
    fn v380_audio_frame(type_: u16, blocks: &[[u8; 256]]) -> Vec<u8> {
        let mut f = vec![0_u8; 16];
        f[4..6].copy_from_slice(&type_.to_le_bytes());
        for b in blocks {
            f.extend_from_slice(b);
        }
        f
    }

    /// Parked broadcast ⇒ `recv()` blocks unclaimed (⊥ EOS);
    /// claim ⇒ `301`/`303` then fragmented `22` frames ⇒ PCM,
    /// `8449` keepalives flow.
    #[tokio::test]
    async fn v380_listen_parks_then_streams_pcm() {
        let _g = PORT_8800.lock().await;
        let Some(mut st) = v380_stream_stub(1, 1).await else {
            return;
        };
        let rtsp = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(rtsp.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        assert!(sess.caps().listen, "{:?}", sess.caps());
        assert!(sess.claims_listen_lazily());
        // Unclaimed `recv()` parks — ⊥ EOS.
        assert!(
            tokio::time::timeout(Duration::from_millis(150), sess.recv())
                .await
                .is_err(),
            "recv() must park on an unclaimed lazy listen"
        );
        sess.note_listen(1).await;
        sess.claim_listen().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), st.started.recv())
            .await
            .expect("303 within 2s")
            .expect("started channel");
        // `22` frame split over two fragments ⇒ decoded PCM.
        let frame = v380_audio_frame(
            22,
            &[crate::v380::ImaEncoder::new()
                .encode_block(&[0_i16; crate::v380::IMA_BLOCK_SAMPLES])],
        );
        let half = frame.len() / 2;
        st.feed.send(v380_frag(22, 2, 0, &frame[..half])).unwrap();
        st.feed.send(v380_frag(22, 2, 1, &frame[half..])).unwrap();
        let pcm = tokio::time::timeout(Duration::from_secs(2), sess.recv())
            .await
            .expect("pcm within 2s")
            .expect("broadcast open");
        assert_eq!(pcm.len(), crate::v380::IMA_BLOCK_SAMPLES);
        // `8449`+channel keepalive ≤3 s.
        let ch = tokio::time::timeout(Duration::from_secs(4), st.ka.recv())
            .await
            .expect("keepalive within 4s")
            .expect("ka channel");
        assert_eq!(ch, 0, "ch00 channel");
        drop(rtsp);
        sess.close().await;
    }

    /// Interleaved video fragments ⊥ reset the pending audio
    /// assembly — the `22` frame still completes.
    #[tokio::test]
    async fn v380_listen_video_frag_keeps_assembly() {
        let _g = PORT_8800.lock().await;
        let Some(mut st) = v380_stream_stub(1, 1).await else {
            return;
        };
        let rtsp = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(rtsp.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        sess.note_listen(1).await;
        sess.claim_listen().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), st.started.recv())
            .await
            .unwrap()
            .unwrap();
        let frame = v380_audio_frame(
            22,
            &[crate::v380::ImaEncoder::new()
                .encode_block(&[0_i16; crate::v380::IMA_BLOCK_SAMPLES])],
        );
        let half = frame.len() / 2;
        st.feed.send(v380_frag(22, 2, 0, &frame[..half])).unwrap();
        // Video fragments interleaved mid-audio — skipped ⊥ reset.
        st.feed.send(v380_frag(1, 3, 0, &[0xff; 64])).unwrap();
        st.feed.send(v380_frag(1, 3, 1, &[0xee; 64])).unwrap();
        st.feed.send(v380_frag(22, 2, 1, &frame[half..])).unwrap();
        let pcm = tokio::time::timeout(Duration::from_secs(2), sess.recv())
            .await
            .expect("pcm within 2s")
            .expect("broadcast open");
        assert_eq!(pcm.len(), crate::v380::IMA_BLOCK_SAMPLES);
        drop(rtsp);
        sess.close().await;
    }

    /// An audio-typed frame ∀ a codec ≠ `22` ⇒ the bad-media signal
    /// fires (the entry marks `listen` session-classed + errors).
    #[tokio::test]
    async fn v380_listen_bad_type_flags() {
        let _g = PORT_8800.lock().await;
        let Some(mut st) = v380_stream_stub(1, 1).await else {
            return;
        };
        let rtsp = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(rtsp.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        let mut bad = sess.bad_listen_rx().expect("bad_listen_rx");
        sess.note_listen(1).await;
        sess.claim_listen().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), st.started.recv())
            .await
            .unwrap()
            .unwrap();
        st.feed
            .send(v380_frag(21, 1, 0, &v380_audio_frame(21, &[[7_u8; 256]])))
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), bad.wait_for(|b| *b))
            .await
            .expect("bad-media signal within 2s")
            .expect("signal");
        // The session survives — only the codec was foreign.
        assert!(!*sess.dead_rx().borrow());
        drop(rtsp);
        sess.close().await;
    }

    /// Mid-session conn death ⇒ session transport fault —
    /// `wait_dead` resolves (V256 teardown applies).
    #[tokio::test]
    async fn v380_listen_conn_death_fires_dead() {
        let _g = PORT_8800.lock().await;
        let Some(mut st) = v380_stream_stub(1, 1).await else {
            return;
        };
        let rtsp = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(rtsp.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        sess.note_listen(1).await;
        sess.claim_listen().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), st.started.recv())
            .await
            .unwrap()
            .unwrap();
        st.kill.notify_waiters();
        tokio::time::timeout(Duration::from_secs(3), sess.wait_dead())
            .await
            .expect("session death within 3s");
        drop(rtsp);
    }

    /// Last-interest release ⇒ conn EOFs server-side + the slot
    /// frees; a re-attach claims a fresh conn (`301`/`303` again).
    #[tokio::test]
    async fn v380_listen_release_closes_and_reclaims() {
        let _g = PORT_8800.lock().await;
        let Some(mut st) = v380_stream_stub(1, 1).await else {
            return;
        };
        let rtsp = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(rtsp.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        sess.note_listen(1).await;
        sess.claim_listen().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), st.started.recv())
            .await
            .unwrap()
            .unwrap();
        // The claim's conns are idx 1+2 (open probe = 0; login +
        // stream conn per claim).
        assert_eq!(st.conns.load(std::sync::atomic::Ordering::Relaxed), 3);
        sess.note_listen(-1).await;
        let saw_close = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(idx) = st.closed.recv().await {
                if idx == 2 {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        assert!(saw_close, "last detach must close the stream conn");
        // Re-attach re-claims — fresh conns run `301`/`303`.
        sess.note_listen(1).await;
        sess.claim_listen().await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), st.started.recv())
            .await
            .expect("second 303 within 3s")
            .expect("started channel");
        assert_eq!(st.conns.load(std::sync::atomic::Ordering::Relaxed), 5);
        drop(rtsp);
        sess.close().await;
    }

    /// A claim superseded mid-handshake never installs through a
    /// replacement claim: the stale completion errors, while the
    /// replacement generation owns the live install.
    #[tokio::test]
    async fn v380_stale_listen_claim_never_installs_through_replacement() {
        let _g = PORT_8800.lock().await;
        let lis = TcpListener::bind("127.0.0.1:8800").await;
        let Ok(lis) = lis else { return };
        let (open_tx, mut open_rx) = tmpsc::channel::<u32>(16);
        let (release_tx, _) = broadcast::channel::<u32>(16);
        let server_release_tx = release_tx.clone();
        let server = tokio::spawn(async move {
            let mut idx = 0_u32;
            loop {
                let Ok((stream, _)) = lis.accept().await else {
                    return;
                };
                idx += 1;
                let conn_idx = idx;
                let open_tx = open_tx.clone();
                let release_tx = server_release_tx.clone();
                tokio::spawn(async move {
                    let (mut rd, mut wr) = stream.into_split();
                    let mut head = [0_u8; 4];
                    if rd.read_exact(&mut head).await.is_err() {
                        return;
                    }
                    if u32::from_le_bytes(head) == 1167 {
                        let mut pkt = [0_u8; 256];
                        pkt[0..4].copy_from_slice(&head);
                        if rd.read_exact(&mut pkt[4..]).await.is_err() {
                            return;
                        }
                        if wr
                            .write_all(&v380_reply(1001, 3, 1, 1, 1))
                            .await
                            .is_err()
                        {
                            return;
                        }
                        let mut sink = Vec::new();
                        _ = rd.read_buf(&mut sink).await;
                        return;
                    }
                    if u32::from_le_bytes(head) != 301 {
                        return;
                    }
                    let mut open = [0_u8; 256];
                    open[0..4].copy_from_slice(&head);
                    if rd.read_exact(&mut open[4..]).await.is_err() {
                        return;
                    }
                    _ = open_tx.send(conn_idx).await;
                    let mut releases = release_tx.subscribe();
                    loop {
                        match releases.recv().await {
                            Ok(want) if want == conn_idx => break,
                            Ok(_) => continue,
                            Err(_) => return,
                        }
                    }
                    let mut resp = [0_u8; 32];
                    resp[0..4].copy_from_slice(&401_u32.to_le_bytes());
                    resp[4..8].copy_from_slice(&1001_i32.to_le_bytes());
                    resp[8..10].copy_from_slice(&20_u16.to_le_bytes());
                    if wr.write_all(&resp).await.is_err() {
                        return;
                    }
                    let mut start = [0_u8; 256];
                    _ = rd.read_exact(&mut start).await;
                });
            }
        });
        let rtsp = stub_scripted(|_| "200 OK", VIDEO_SDP, 60).await;
        let client = RtspAudioClient::new(url_creds(rtsp.port), None, v380_cfg());
        let sess = client.open(true).await.unwrap();
        sess.note_listen(1).await;
        let a_sess = sess.clone();
        let a = tokio::spawn(async move { a_sess.claim_listen().await });
        let a_conn = tokio::time::timeout(Duration::from_secs(2), open_rx.recv())
            .await
            .expect("first stream-open within 2s")
            .expect("open channel");
        sess.note_listen(-1).await;
        sess.note_listen(1).await;
        let b_sess = sess.clone();
        let b = tokio::spawn(async move { b_sess.claim_listen().await });
        let b_conn = tokio::time::timeout(Duration::from_secs(2), open_rx.recv())
            .await
            .expect("replacement stream-open within 2s")
            .expect("open channel");
        release_tx.send(a_conn).unwrap();
        let a_outcome = tokio::time::timeout(Duration::from_secs(2), a)
            .await
            .expect("stale claim resolves within 2s")
            .expect("stale task");
        assert!(
            a_outcome.is_err(),
            "stale claim must drop instead of installing through replacement"
        );
        release_tx.send(b_conn).unwrap();
        let b_outcome = tokio::time::timeout(Duration::from_secs(2), b)
            .await
            .expect("replacement claim resolves within 2s")
            .expect("replacement task");
        assert!(b_outcome.is_ok(), "replacement claim owns the install");
        drop(rtsp);
        sess.close().await;
        server.abort();
    }

    /// Probe classification preserves reachability: socket/timeout
    /// failures are unreachable, auth stays auth, protocol stays protocol.
    #[test]
    fn v380_probe_error_classification_distinguishes_reachability() {
        assert_eq!(
            probe_error_class(&Error::Timeout("v380 read")),
            "unreachable"
        );
        assert_eq!(
            probe_error_class(&Error::Transport(std::io::Error::new(
                std::io::ErrorKind::ConnectionRefused,
                "refused"
            ))),
            "unreachable"
        );
        assert_eq!(probe_error_class(&Error::Auth), "auth");
        assert_eq!(
            probe_error_class(&Error::Protocol("bad reply".into())),
            "protocol"
        );
        assert_eq!(probe_error_class(&Error::StreamLimit), "protocol");
    }

    /// Classify a probe-stage error without collapsing transport
    /// reachability into protocol failure (V397 evidence semantics).
    fn probe_error_class(e: &Error) -> &'static str {
        match e {
            Error::Timeout(_) | Error::Transport(_) => "unreachable",
            Error::Auth => "auth",
            Error::Protocol(_) | Error::StreamLimit | Error::Unsupported(_) => "protocol",
        }
    }

    /// Inputs for the unified live V380 verification probe. Secrets
    /// stay in memory only; evidence records never include user/pass
    /// or creds-bearing URLs.
    struct LiveProbeInput {
        host: String,
        /// Configured/env device id. `None` triggers the production
        /// ONVIF low-serial derivation inside the evidence-bearing run.
        device_id: Option<u32>,
        /// Settle-ordered username candidates; names stay out of evidence.
        users: Vec<String>,
        /// RTSP username used for the ONVIF derivation only.
        rtsp_user: String,
        pass: String,
        channel: u32,
        unit: String,
        /// RTSP main URL used only for host/ONVIF endpoint derivation.
        main_stream: String,
        onvif_addr: String,
    }

    fn probe_json_id(v: &serde_json::Value) -> Option<u32> {
        v.as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .or_else(|| v.as_str()?.parse().ok())
    }

    /// Resolve probe inputs from `V380_PROBE_CONFIG` plus explicit
    /// `V380_LIVE_*` overrides. The config file is parsed locally; no
    /// secret value is printed or written to evidence. Missing V380
    /// identity keys are not setup failures: the probe uses the same
    /// ONVIF derivation + username settle order as production.
    fn resolve_live_probe_input() -> Result<LiveProbeInput, String> {
        let env_user = std::env::var("V380_LIVE_USER").ok();
        let mut host = std::env::var("V380_LIVE_HOST").ok();
        let mut device_id = std::env::var("V380_LIVE_DEVID")
            .ok()
            .and_then(|v| v.parse::<u32>().ok());
        let mut pass = std::env::var("V380_LIVE_PASS").ok();
        let mut channel = std::env::var("V380_LIVE_CH")
            .ok()
            .and_then(|v| v.parse::<u32>().ok());
        let mut unit = std::env::var("V380_LIVE_UNIT").ok();
        let mut cfg_user: Option<String> = None;
        let mut rtsp_user = String::new();
        let mut main_stream = String::new();
        let mut onvif_addr = String::new();

        if let Ok(path) = std::env::var("V380_PROBE_CONFIG") {
            let text = std::fs::read_to_string(&path)
                .map_err(|e| format!("probe config unreadable: {e}"))?;
            let cfg: serde_json::Value = serde_json::from_str(&text)
                .map_err(|e| format!("probe config json: {e}"))?;
            if unit.is_none() {
                unit = std::path::Path::new(&path)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(str::to_owned);
            }
            if let Some(main) = cfg
                .get("sourcertsp")
                .and_then(|v| v.get("mainStream"))
                .and_then(serde_json::Value::as_str)
            {
                main_stream = main.to_owned();
                let url = url::Url::parse(main)
                    .map_err(|e| format!("probe config rtsp url: {e}"))?;
                if host.is_none() {
                    host = url.host_str().map(str::to_owned);
                }
                if pass.is_none() {
                    pass = url
                        .password()
                        .filter(|p| !p.is_empty())
                        .map(crate::decode_userinfo);
                }
                rtsp_user = crate::decode_userinfo(url.username());
                cfg_user = cfg
                    .get("audio")
                    .and_then(|a| a.get("v380User"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned);
                if channel.is_none() {
                    channel = Some(crate::v380::channel_from_path(url.path()));
                }
            }
            if device_id.is_none() {
                device_id = cfg
                    .get("audio")
                    .and_then(|a| a.get("v380DeviceId"))
                    .and_then(probe_json_id);
            }
            if let Some(addr) = cfg
                .get("ptz")
                .and_then(|v| v.get("onvifAddr"))
                .and_then(serde_json::Value::as_str)
            {
                onvif_addr = addr.to_owned();
            }
        }

        if main_stream.is_empty() {
            if let Some(h) = host.as_deref() {
                main_stream = format!("rtsp://{h}/");
            }
        }
        let missing = [
            host.is_none().then_some("host"),
            pass.is_none().then_some("password"),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
        if !missing.is_empty() {
            return Err(format!("missing probe input: {}", missing.join(",")));
        }
        let users = if let Some(u) = env_user {
            vec![u]
        } else {
            crate::v380::username_candidates(cfg_user.as_deref(), &rtsp_user)
        };
        if users.is_empty() {
            return Err("missing probe input: user candidate".to_owned());
        }
        Ok(LiveProbeInput {
            host: host.expect("checked"),
            device_id,
            users,
            rtsp_user,
            pass: pass.expect("checked"),
            channel: channel.unwrap_or(0),
            unit: unit.unwrap_or_else(|| "env".to_owned()),
            main_stream,
            onvif_addr,
        })
    }

    fn probe_evidence_base(input: &LiveProbeInput) -> serde_json::Value {
        serde_json::json!({
            "tsUnix": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
            "unit": input.unit,
            "host": input.host,
            "deviceId": input.device_id,
            "channel": input.channel,
            "outcome": "pass",
            "classification": "pass",
            "stages": {},
        })
    }

    fn probe_fail(
        mut ev: serde_json::Value,
        stage: &str,
        classification: &str,
        error: impl std::fmt::Display,
    ) -> serde_json::Value {
        ev["outcome"] = serde_json::json!("fail");
        ev["classification"] = serde_json::json!(classification);
        ev["errorStage"] = serde_json::json!(stage);
        ev["error"] = serde_json::json!(error.to_string());
        ev
    }

    fn append_probe_evidence(ev: &serde_json::Value) -> Result<(), String> {
        let path = std::env::var("V380_EVIDENCE_PATH")
            .unwrap_or_else(|_| "target/v380-probe-evidence.jsonl".to_owned());
        let path = std::path::PathBuf::from(path);
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| format!("evidence dir: {e}"))?;
            }
        }
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| format!("evidence open: {e}"))?;
        use std::io::Write as _;
        writeln!(f, "{ev}").map_err(|e| format!("evidence write: {e}"))
    }

    /// Full pre-31 duplex probe: login/caps, lazy listen claim plus
    /// media/keepalive evidence, lazy talk claim plus deterministic
    /// frame sends, release, and one re-claim. Evidence objects contain
    /// protocol facts only — never credentials.
    #[allow(clippy::too_many_lines)]
    async fn run_live_full_probe(input: LiveProbeInput) -> serde_json::Value {
        let mut ev = probe_evidence_base(&input);
        macro_rules! fail {
            ($stage:expr, $class:expr, $err:expr) => {
                return probe_fail(ev, $stage, $class, $err)
            };
        }

        let device_id = if let Some(id) = input.device_id {
            ev["stages"]["deriveDeviceId"] = serde_json::json!({
                "attempted": false,
                "source": "configured",
            });
            id
        } else {
            let Some(xaddr) = crate::v380::derive_xaddr(&input.main_stream, &input.onvif_addr)
            else {
                ev["stages"]["deriveDeviceId"] = serde_json::json!({
                    "attempted": true,
                    "derived": false,
                    "reason": "no xaddr",
                });
                fail!("derive-device-id", "unreachable", "no ONVIF endpoint");
            };
            let creds = (!input.rtsp_user.is_empty())
                .then_some((input.rtsp_user.as_str(), input.pass.as_str()));
            let soap = onvif::SoapClient::new();
            let derived = crate::v380::derive_device_id(
                &soap,
                &xaddr,
                creds,
                Duration::from_secs(3),
            )
            .await;
            ev["stages"]["deriveDeviceId"] = serde_json::json!({
                "attempted": true,
                "derived": derived.is_some(),
            });
            let Some(id) = derived else {
                fail!("derive-device-id", "unreachable", "ONVIF serial derivation failed");
            };
            id
        };
        ev["deviceId"] = serde_json::json!(device_id);
        ev["userCandidateCount"] = serde_json::json!(input.users.len());

        let (login_conn, user, login) = match crate::v380::V380Conn::login_viable(
            &input.host,
            device_id,
            &input.users,
            &input.pass,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                let class = if e.to_string().contains("non-1168") {
                    "protocol"
                } else {
                    "unreachable"
                };
                fail!("login", class, e);
            }
        };
        ev["stages"]["login"] = serde_json::json!({
            "result": login.result,
            "version": login.version,
            "nChannels": login.n_channels,
            "nAudioPri": login.n_audio_pri,
            "nVideoPri": login.n_video_pri,
            "nSpeaker": login.n_speaker,
            "recDevId": login.rec_dev_id,
            "domainPresent": !login.domain.is_empty(),
        });
        if login.result != crate::v380::login_result::OK {
            fail!("login", "auth", format!("login result {}", login.result));
        }
        if login.version >= 31 {
            fail!(
                "login",
                "protocol",
                format!("version {} outside pre-31 lane", login.version)
            );
        }
        drop(login_conn);

        let claim = V380Claim {
            host: input.host.clone(),
            device_id,
            user,
            pass: input.pass.clone(),
            channel: input.channel,
            version: login.version,
        };

        let (mut rd, mut wr) = match LazyV380Stream::claim(&claim).await {
            Ok(v) => v,
            Err(e) => fail!("listen-claim", probe_error_class(&e), e),
        };
        let mut listen = serde_json::json!({
            "claimed": true,
            "keepaliveSent": 0,
            "keepaliveErrors": 0,
            "fragmentTypes": {},
            "audioFrames": 0,
            "nonzeroFrames": 0,
            "nonzeroBytes": 0,
            "predictorChecked": 0,
            "predictorOk": 0,
        });
        if wr.keepalive_stream(input.channel, true).await.is_err() {
            listen["keepaliveErrors"] = serde_json::json!(1);
        } else {
            listen["keepaliveSent"] = serde_json::json!(1);
        }
        let deadline = tokio::time::sleep(Duration::from_secs(6));
        tokio::pin!(deadline);
        let mut keepalive_tick = tokio::time::interval(Duration::from_millis(2_500));
        keepalive_tick.tick().await;
        let mut pending = Vec::<u8>::new();
        let mut read_error: Option<String> = None;
        loop {
            tokio::select! {
                () = &mut deadline => break,
                _ = keepalive_tick.tick() => {
                    if wr.keepalive_stream(input.channel, true).await.is_err() {
                        listen["keepaliveErrors"] = serde_json::json!(
                            listen["keepaliveErrors"].as_u64().unwrap_or(0) + 1
                        );
                    } else {
                        listen["keepaliveSent"] = serde_json::json!(
                            listen["keepaliveSent"].as_u64().unwrap_or(0) + 1
                        );
                    }
                }
                frag = rd.next_fragment() => {
                    match frag {
                        Ok(frag) => {
                            let key = frag.type_.to_string();
                            let types = listen["fragmentTypes"].as_object_mut().expect("types object");
                            let n = types.get(&key).and_then(serde_json::Value::as_u64).unwrap_or(0) + 1;
                            types.insert(key, serde_json::json!(n));
                            if frag.type_ == crate::v380::AUDIO_TYPE_IMA {
                                if frag.index == 0 {
                                    pending.clear();
                                }
                                pending.extend_from_slice(&frag.payload);
                                if frag.index + 1 == frag.total {
                                    let frame = std::mem::take(&mut pending);
                                    let nz = frame
                                        .iter()
                                        .skip(crate::v380::AUDIO_FRAME_INNER_HDR)
                                        .filter(|&&b| b != 0)
                                        .count() as u64;
                                    listen["audioFrames"] = serde_json::json!(
                                        listen["audioFrames"].as_u64().unwrap_or(0) + 1
                                    );
                                    listen["nonzeroBytes"] = serde_json::json!(
                                        listen["nonzeroBytes"].as_u64().unwrap_or(0) + nz
                                    );
                                    if nz > 0 {
                                        listen["nonzeroFrames"] = serde_json::json!(
                                            listen["nonzeroFrames"].as_u64().unwrap_or(0) + 1
                                        );
                                    }
                                    if frame.len() >= crate::v380::AUDIO_FRAME_INNER_HDR + crate::v380::IMA_BLOCK_BYTES {
                                        let hdr = crate::v380::AUDIO_FRAME_INNER_HDR;
                                        let block: &[u8; crate::v380::IMA_BLOCK_BYTES] = frame[hdr..hdr + crate::v380::IMA_BLOCK_BYTES]
                                            .try_into()
                                            .expect("block-sized slice");
                                        let pcm = crate::v380::ima_decode_block(block);
                                        let peak = pcm.iter().map(|s| s.abs()).max().unwrap_or(0);
                                        listen["predictorChecked"] = serde_json::json!(
                                            listen["predictorChecked"].as_u64().unwrap_or(0) + 1
                                        );
                                        if block[2] <= 88 {
                                            listen["predictorOk"] = serde_json::json!(
                                                listen["predictorOk"].as_u64().unwrap_or(0) + 1
                                            );
                                        }
                                        listen["lastPeak"] = serde_json::json!(peak);
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            read_error = Some(e.to_string());
                            break;
                        }
                    }
                }
            }
        }
        if wr.keepalive_stream(input.channel, false).await.is_ok() {
            listen["keepaliveSent"] =
                serde_json::json!(listen["keepaliveSent"].as_u64().unwrap_or(0) + 1);
        }
        if let Some(e) = read_error {
            listen["readError"] = serde_json::json!(e);
        }
        drop(wr);
        drop(rd);
        ev["stages"]["listen"] = listen.clone();
        let audio_frames = listen["audioFrames"].as_u64().unwrap_or(0);
        if audio_frames == 0 {
            fail!(
                "listen-media",
                "media-absence",
                "no type-22 IMA frames decoded"
            );
        }
        let predictor_checked = listen["predictorChecked"].as_u64().unwrap_or(0);
        if predictor_checked > 0 && listen["predictorOk"].as_u64().unwrap_or(0) < predictor_checked
        {
            fail!("listen-decode", "protocol", "IMA predictor sanity failed");
        }

        let mut talk = serde_json::json!({
            "claimed": false,
            "framesSent": 0,
            "pacedMs": 63,
            "keepalive188Sent": false,
            "sendError": serde_json::Value::Null,
            "released": false,
            "reclaimOk": false,
        });
        let mut talk_conn = match LazyV380::claim(&claim).await {
            Ok(c) => c,
            Err(e) => {
                ev["stages"]["talk"] = talk;
                fail!("talk-claim", probe_error_class(&e), e);
            }
        };
        talk["claimed"] = serde_json::json!(true);
        let mut enc = crate::v380::ImaEncoder::new();
        let pcm: Vec<i16> = (0..crate::v380::IMA_BLOCK_SAMPLES)
            .map(|i| ((i % 41) as i16 - 20) * 20)
            .collect();
        let mut talk_send_error: Option<String> = None;
        for seq in 0..16_u8 {
            if let Err(e) = talk_conn
                .send_talk_block(&enc.encode_block(&pcm), seq)
                .await
            {
                talk_send_error = Some(e.to_string());
                break;
            }
            talk["framesSent"] = serde_json::json!(seq + 1);
            tokio::time::sleep(Duration::from_millis(63)).await;
        }
        if let Some(e) = talk_send_error {
            talk["sendError"] = serde_json::json!(e);
        }
        drop(talk_conn);
        talk["released"] = serde_json::json!(true);
        let reclaim = LazyV380::claim(&claim).await;
        talk["reclaimOk"] = serde_json::json!(reclaim.is_ok());
        drop(reclaim);
        ev["stages"]["talk"] = talk.clone();
        if talk["sendError"].is_string() {
            fail!(
                "talk-send",
                "protocol",
                talk["sendError"].as_str().unwrap_or("send error")
            );
        }
        if !talk["reclaimOk"].as_bool().unwrap_or(false) {
            fail!("teardown-reclaim", "protocol", "talk slot re-claim failed");
        }
        ev["stages"]["teardown"] = serde_json::json!({
            "listenClosed": true,
            "talkClosed": true,
            "reclaimProved": true,
        });
        ev
    }

    /// Unified committed live verification harness. Run one unit per
    /// invocation, either with `V380_PROBE_CONFIG=<monitor json>` or
    /// explicit `V380_LIVE_*` env. `V380_EVIDENCE_PATH` chooses the
    /// JSONL artifact. The test appends evidence before asserting.
    #[tokio::test]
    #[ignore = "needs a live V380 camera on :8800"]
    async fn v380_live_full_probe() {
        let input = resolve_live_probe_input().expect("probe input");
        let evidence = run_live_full_probe(input).await;
        append_probe_evidence(&evidence).expect("append evidence");
        assert_eq!(
            evidence["outcome"],
            serde_json::json!("pass"),
            "live V380 probe failed: {evidence}"
        );
    }

    /// Live listen probe (R77's inner-header `?`) — run against a
    /// real V380 unit:
    /// `V380_LIVE_HOST=<ip> V380_LIVE_USER=Admin V380_LIVE_PASS=<pw>
    ///  V380_LIVE_DEVID=<id> cargo test v380_live_listen -- --ignored --nocapture`
    /// Claims a stream conn via the real handshake, reassembles
    /// audio frames, and dumps the leading bytes + both candidate
    /// decode offsets so the 16-vs-20 B inner header can be judged.
    #[tokio::test]
    #[ignore = "needs a live V380 camera on :8800"]
    #[allow(
        clippy::too_many_lines,
        clippy::naive_bytecount,
        clippy::cast_precision_loss
    )]
    async fn v380_live_listen_probe() {
        let host = std::env::var("V380_LIVE_HOST").expect("V380_LIVE_HOST");
        let user = std::env::var("V380_LIVE_USER").unwrap_or_else(|_| "Admin".into());
        let pass = std::env::var("V380_LIVE_PASS").expect("V380_LIVE_PASS");
        let device_id: u32 = std::env::var("V380_LIVE_DEVID")
            .expect("V380_LIVE_DEVID")
            .parse()
            .unwrap();
        let channel: u32 = std::env::var("V380_LIVE_CH")
            .unwrap_or_else(|_| "0".into())
            .parse()
            .unwrap();
        let claim = V380Claim {
            host,
            device_id,
            user,
            pass,
            channel,
            version: 3,
        };
        // Variant A — the real claim (two-conn `1167`+`301`/`303`).
        let same_conn = LazyV380Stream::claim(&claim).await;
        eprintln!(
            "claim result: {}",
            same_conn
                .as_ref()
                .err()
                .map_or("OK".into(), ToString::to_string)
        );
        let (mut rd, mut wr) = match same_conn {
            Ok(halves) => halves,
            Err(e) => {
                // Variant B — refs' split-conn: `301` on a fresh conn
                // carrying the ticket of a separate `1167` conn.
                eprintln!("same-conn claim failed ({e}) — trying cross-conn ticket");
                let mut login_conn = crate::v380::V380Conn::connect(&claim.host)
                    .await
                    .expect("login conn");
                let resp = login_conn
                    .login(claim.device_id, &claim.user, &claim.pass)
                    .await
                    .expect("login");
                assert_eq!(resp.result, crate::v380::login_result::OK);
                let mut conn = crate::v380::V380Conn::connect(&claim.host)
                    .await
                    .expect("stream conn");
                let (r, _cv) = conn
                    .stream_open(claim.device_id, resp.ticket, claim.channel, claim.version)
                    .await
                    .expect("cross-conn 301");
                assert_eq!(r, crate::v380::login_result::OK, "cross-conn 301 result");
                conn.stream_start().await.expect("303");
                drop(login_conn);
                conn.into_split()
            }
        };

        let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
        let mut type_counts = std::collections::BTreeMap::<u8, u32>::new();
        let mut pending = Vec::<u8>::new();
        let mut frames = Vec::<Vec<u8>>::new();
        let mut nonzero_bytes = 0_u64;
        let mut nonzero_frames = 0_u64;
        let mut audio_frames = 0_u64;
        let mut tick = tokio::time::interval(Duration::from_millis(2_500));
        tick.tick().await;
        while tokio::time::Instant::now() < deadline {
            tokio::select! {
                frag = rd.next_fragment() => {
                    let frag = match frag {
                        Ok(f) => f,
                        Err(e) => {
                            eprintln!("fragment read error: {e}");
                            break;
                        }
                    };
                    *type_counts.entry(frag.type_).or_insert(0) += 1;
                    if frag.type_ == crate::v380::AUDIO_TYPE_IMA {
                        if frag.index == 0 {
                            pending.clear();
                        }
                        pending.extend_from_slice(&frag.payload);
                        if frag.index + 1 == frag.total {
                            let full = std::mem::take(&mut pending);
                            audio_frames += 1;
                            let nz = full
                                .iter()
                                .skip(crate::v380::AUDIO_FRAME_INNER_HDR)
                                .filter(|&&b| b != 0)
                                .count() as u64;
                            nonzero_bytes += nz;
                            if nz > 0 {
                                nonzero_frames += 1;
                            }
                            if frames.len() < 6 {
                                frames.push(full);
                            }
                        }
                    }
                }
                _ = tick.tick() => {
                    if let Err(e) = wr.keepalive_stream(channel, true).await {
                        eprintln!("keepalive error: {e}");
                        break;
                    }
                }
            }
        }
        let _ = wr.keepalive_stream(channel, false).await;
        eprintln!("fragment types seen: {type_counts:?}");
        eprintln!(
            "audio frames={audio_frames} nonzero_frames={nonzero_frames} \
             nonzero_payload_bytes={nonzero_bytes}"
        );
        assert!(!frames.is_empty(), "no IMA frames captured");
        for (i, f) in frames.iter().enumerate() {
            let n = f.len().min(48);
            eprintln!("frame {i} len={} head={:02x?}", f.len(), &f[..n]);
            for hdr in [16_usize, 20] {
                if f.len() > hdr + 4 {
                    let blk = &f[hdr..];
                    let pred = i16::from_le_bytes([blk[0], blk[1]]);
                    let step = blk[2];
                    eprintln!(
                        "  hdr={hdr}: predictor={pred} step_idx={step} \
                         (step>88 ⇒ wrong offset)"
                    );
                }
            }
            // Mic-presence analysis: a real mic produces varying IMA
            // bytes and non-zero decoded amplitude; a dead/absent mic
            // sends constant bytes (often 0x00) decoding to flat PCM.
            let blk = &f[crate::v380::AUDIO_FRAME_INNER_HDR..];
            if blk.len() >= crate::v380::IMA_BLOCK_BYTES {
                let arr: &[u8; crate::v380::IMA_BLOCK_BYTES] =
                    blk[..crate::v380::IMA_BLOCK_BYTES].try_into().unwrap();
                let zeros = arr.iter().filter(|&&b| b == 0).count();
                let distinct = arr.iter().collect::<std::collections::BTreeSet<_>>().len();
                let pcm = crate::v380::ima_decode_block(arr);
                let peak = pcm.iter().map(|s| s.abs()).max().unwrap_or(0);
                let rms = (pcm
                    .iter()
                    .map(|&s| f64::from(s) * f64::from(s))
                    .sum::<f64>()
                    / pcm.len() as f64)
                    .sqrt();
                eprintln!(
                    "  mic-sig: zeros={zeros}/{} distinct={distinct} \
                     peak={peak} rms={rms:.0}",
                    arr.len()
                );
            }
        }
    }

    /// `v380_live_talk_busy_probe` — env-gated, `#[ignore]`:
    /// `V380_LIVE_HOST=<ip> V380_LIVE_USER=Admin V380_LIVE_PASS=<pw>
    ///  V380_LIVE_DEVID=<id> cargo test v380_live_talk_busy -- --ignored --nocapture`
    /// Reproduces the "talk busy" report: (a) re-`377` right after a
    /// released talk conn — does the camera linger the slot? (b) `377`
    /// while a `301` listen-stream conn is open — shared media slot?
    #[tokio::test]
    #[ignore = "needs a live V380 camera on :8800"]
    #[allow(clippy::too_many_lines)]
    async fn v380_live_talk_busy_probe() {
        let host = std::env::var("V380_LIVE_HOST").expect("V380_LIVE_HOST");
        let user = std::env::var("V380_LIVE_USER").unwrap_or_else(|_| "Admin".into());
        let pass = std::env::var("V380_LIVE_PASS").expect("V380_LIVE_PASS");
        let device_id: u32 = std::env::var("V380_LIVE_DEVID")
            .expect("V380_LIVE_DEVID")
            .parse()
            .unwrap();
        let channel: u32 = std::env::var("V380_LIVE_CH")
            .unwrap_or_else(|_| "0".into())
            .parse()
            .unwrap();

        /// `1167` + `377` on a fresh conn → `477` result code.
        async fn talk_claim(
            host: &str,
            dev: u32,
            user: &str,
            pass: &str,
            ch: u32,
        ) -> Result<crate::v380::V380Conn, String> {
            let mut conn = crate::v380::V380Conn::connect(host)
                .await
                .map_err(|e| format!("connect {e}"))?;
            let resp = conn
                .login(dev, user, pass)
                .await
                .map_err(|e| format!("login {e}"))?;
            if resp.result != crate::v380::login_result::OK {
                return Err(format!("login result {}", resp.result));
            }
            // Raw `377` — dump the reply bytes so a refused/failed
            // open shows what the camera actually sent.
            let mut pkt = [0_u8; 85];
            pkt[0..4].copy_from_slice(&377_u32.to_le_bytes());
            pkt[4..8].copy_from_slice(&dev.to_le_bytes());
            pkt[8..12].copy_from_slice(&resp.ticket.to_le_bytes());
            pkt[12..16].copy_from_slice(&ch.to_le_bytes());
            conn.write_all(&pkt)
                .await
                .map_err(|e| format!("write {e}"))?;
            let mut raw = [0_u8; 128];
            let n = match tokio::time::timeout(Duration::from_secs(3), conn.read_some(&mut raw))
                .await
            {
                Ok(Ok(n)) => n,
                other => return Err(format!("read {other:?}")),
            };
            if n < 8 || u32::from_le_bytes(raw[0..4].try_into().unwrap()) != 477 {
                return Err(format!("raw n={n} {:02x?}", &raw[..n.min(48)]));
            }
            let r = i32::from_le_bytes(raw[4..8].try_into().unwrap());
            if r != crate::v380::login_result::OK {
                return Err(format!("477 result {r}"));
            }
            Ok(conn)
        }

        // (a) REAL `LazyV380::claim` (two-conn) — repeated cycles.
        let claim_cfg = V380Claim {
            host: host.clone(),
            device_id,
            user: user.clone(),
            pass: pass.clone(),
            channel,
            version: 3,
        };
        for i in 0..4 {
            let c = LazyV380::claim(&claim_cfg).await;
            eprintln!(
                "LazyV380::claim #{i}: {}",
                c.as_ref()
                    .map(|_| "1001".to_owned())
                    .unwrap_or_else(|e| format!("{e}"))
            );
            drop(c);
        }

        // (b) listen stream conn open ⇒ talk claim outcome.
        let mut login_conn = crate::v380::V380Conn::connect(&host).await.unwrap();
        let resp = login_conn.login(device_id, &user, &pass).await.unwrap();
        eprintln!(
            "1168: version={} n_channels={} n_audio_pri={} n_speaker={} rec_dev_id={} domain={:?}",
            resp.version,
            resp.n_channels,
            resp.n_audio_pri,
            resp.n_speaker,
            resp.rec_dev_id,
            resp.domain,
        );
        let mut stream = crate::v380::V380Conn::connect(&host).await.unwrap();
        let (r, ver) = stream
            .stream_open(device_id, resp.ticket, channel, resp.version)
            .await
            .unwrap();
        eprintln!("stream_open: result={r} comms_ver={ver}");
        stream.stream_start().await.unwrap();
        let (mut rd, mut wr) = stream.into_split();

        // Audio ON + 3 s of fragments — is the camera streaming?
        wr.keepalive_stream(channel, true).await.unwrap();
        let mut type_counts = std::collections::HashMap::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            tokio::select! {
                f = rd.next_fragment() => {
                    match f {
                        Ok(frag) => *type_counts.entry(frag.type_).or_insert(0) += 1,
                        Err(e) => { eprintln!("frag err: {e}"); break; }
                    }
                }
                _ = tokio::time::sleep_until(deadline) => break,
            }
        }
        eprintln!("fragment types seen: {type_counts:?}");

        let c = talk_claim(&host, device_id, &user, &pass, channel).await;
        eprintln!(
            "claim while 301-conn open: {}",
            c.as_ref()
                .map(|_| "1001".to_owned())
                .unwrap_or_else(|e| e.clone())
        );
        drop(c);

        // Cross-conn `377` — a THIRD conn riding the stream-login
        // conn's ticket (the `301` split-conn pattern).
        let mut conn3 = crate::v380::V380Conn::connect(&host).await.unwrap();
        let mut pkt = [0_u8; 85];
        pkt[0..4].copy_from_slice(&377_u32.to_le_bytes());
        pkt[4..8].copy_from_slice(&device_id.to_le_bytes());
        pkt[8..12].copy_from_slice(&resp.ticket.to_le_bytes());
        pkt[12..16].copy_from_slice(&channel.to_le_bytes());
        _ = conn3.write_all(&pkt).await;
        let mut raw = [0_u8; 128];
        match tokio::time::timeout(Duration::from_secs(3), conn3.read_some(&mut raw)).await {
            Ok(Ok(n)) => eprintln!("cross-conn 377: n={n} {:02x?}", &raw[..n.min(48)]),
            other => eprintln!("cross-conn 377: {other:?}"),
        }
        if u32::from_le_bytes(raw[0..4].try_into().unwrap()) != 477
            || i32::from_le_bytes(raw[4..8].try_into().unwrap()) != 1001
        {
            panic!("cross-conn 377 not accepted");
        }

        // Send `180` blocks ~3 s — first WITH the login conn held,
        // then after dropping it (claim shape the fix will use).
        let mut enc = crate::v380::ImaEncoder::new();
        let pcm = [0_i16; 505];
        for i in 0..12 {
            if conn3
                .send_talk_block(&enc.encode_block(&pcm), i)
                .await
                .is_err()
            {
                eprintln!("180 send #{i} failed (login conn held)");
                break;
            }
            tokio::time::sleep(Duration::from_millis(63)).await;
        }
        drop(login_conn);
        for i in 12..24 {
            if conn3
                .send_talk_block(&enc.encode_block(&pcm), i)
                .await
                .is_err()
            {
                eprintln!("180 send #{i} failed (login conn dropped)");
                break;
            }
            tokio::time::sleep(Duration::from_millis(63)).await;
        }
        eprintln!("180 sends done (login conn dropped at block 12)");
        drop(conn3);
        drop(wr);
        drop(rd);
    }
}
