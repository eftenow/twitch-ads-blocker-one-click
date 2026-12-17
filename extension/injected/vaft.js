(function() {
    // Skip injection in nested frames that aren't legitimate Twitch embed contexts.
    // Twitch's main channel page has 5+ hidden cross-origin iframes (auth, analytics,
    // ad SDK, etc.) and userscript managers / uBO inject into all matching ones. Each
    // becomes a racing vaft instance that fights for player control. Only the top frame
    // hosts the player on twitch.tv/CHANNEL; nested auxiliary frames are noise.
    // Allow-list for nested-frame injection: Twitch's three documented embed contexts
    // (https://dev.twitch.tv/docs/embed/video-and-clips/) — preserves Twitch streams
    // embedded on third-party sites where vaft runs in an iframe whose parent is on
    // a different origin.
    // Use window.frameElement to detect nested frames — null on top frame, the iframe
    // element on a same-origin nested frame, throws on a cross-origin nested frame.
    // More reliable than 'window !== window.top' because Tampermonkey wraps window in a
    // proxy where the strict comparison can return true even on the top frame.
    let _isNested = false;
    try { _isNested = window.frameElement !== null; } catch (_e) { _isNested = true; }
    if (_isNested) {
        const _host = document.location.hostname;
        const _isEmbedContext = _host === 'player.twitch.tv' || _host === 'embed.twitch.tv' || document.location.pathname.startsWith('/embed/');
        if (!_isEmbedContext) {
            console.log('[AD DEBUG] vaft skipped — nested frame on ' + _host + document.location.pathname + ' (not a Twitch embed). If you see this on twitch.tv/CHANNEL top frame, please report.');
            return;
        }
    }
    // Skip injection on the Twitch clip editor — clips.twitch.tv host or /<channel>/clip/<slug> path.
    // Our fetch/Worker hooks and buffer monitor are aimed at the live channel player; on the
    // clip editor's seekable preview they have no ads to act on and have caused the preview
    // to freeze when the user drags the trim range. (Sync'd with TTV-AB v6.4.9.)
    {
        const _clipHost = document.location.hostname;
        const _clipPath = document.location.pathname || '';
        if (_clipHost === 'clips.twitch.tv' || /^\/[^/]+\/clip\/[^/]+/.test(_clipPath)) {
            console.log('[AD DEBUG] vaft skipped — clip editor page (' + _clipHost + _clipPath + ').');
            return;
        }
    }
    'use strict';
    const ourTwitchAdSolutionsVersion = 134;// Used to prevent conflicts with outdated versions of the scripts
    const ourTwitchAdSolutionsVersionName = '68.22.0';// Fork (68.21.1): the release version, shown in the loading line (same as @version and vaft/version.json)
    console.log('[AD DEBUG] TwitchAdSolutions vaft v' + ourTwitchAdSolutionsVersionName + ' (' + ourTwitchAdSolutionsVersion + ') loading');
    if (typeof window.twitchAdSolutionsVersion !== 'undefined' && window.twitchAdSolutionsVersion >= ourTwitchAdSolutionsVersion) {
        console.log('[AD DEBUG] CONFLICT: vaft v' + ourTwitchAdSolutionsVersion + ' skipped — another script already active (v' + window.twitchAdSolutionsVersion + '). Remove duplicate scripts.');
        return;
    }
    window.twitchAdSolutionsVersion = ourTwitchAdSolutionsVersion;
    // Configuration and state shared between window and worker scopes
    function declareOptions(scope) {
        // 'twitch-stitched' catches the twitch-stitched-* DATERANGE class family
        // (-ad, -mid, -pod, etc.) without requiring an exact -ad suffix. Twitch-
        // prefixed so we don't re-introduce the PR #120 false-positive from bare
        // 'stitched' substring match. The specific twitch-stitched-ad DATERANGE
        // marker is a subset of this prefix.
        scope.AdSignifiers = ['stitched-ad', 'EXT-X-CUE-OUT', 'twitch-stitched', 'EXT-X-DATERANGE:CLASS="twitch-maf-ad"', 'EXT-X-DATERANGE:CLASS="twitch-trigger"'];
        // DATERANGE classes confirmed as session/source metadata over weeks of field
        // observation — surface as "candidates" otherwise. Filtered out by the candidate
        // logger so the diagnostic stays focused on genuinely new markers.
        scope.KnownNonAdSignifiers = ['twitch-session', 'twitch-stream-source', 'twitch-ad-quartile', 'twitch-assignment'];
        scope.AdSegmentURLPatterns = ['/adsquared/', '/_404/', '/processing'];
        // Precompiled regexes shared across the stripAdSegments hot path. Declared
        // here (serialized into the worker blob with declareOptions) so literals
        // inside the per-line strip loop don't recompile on every iteration — for
        // a 100-line m3u8 at ~2 polls/sec during an ad break, hoisting the URL
        // rewrite alone saves ~200 regex compilations per second.
        scope.TwitchAdUrlRewriteRegex = /(X-TV-TWITCH-AD(?:-[A-Z]+)*-URLS?=")[^"]*(")/g;
        scope.UriAttributeRegex = /URI="([^"]+)"/;
        scope.ClientID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
        scope.BackupPlayerTypes = [
            // Order matters: first clean type wins. 'embed' moved to end — field-observed
            // Twitch returns GQL 'server error' for streamPlaybackAccessToken on embed when
            // requested from twitch.tv origin, wasting ~200-400ms per break as first-try.
            // Kept in case it ever succeeds on some channel/user combo.
            'site',//Source
            'popout',//Source
            'mobile_web',//Mobile
            'embed',//Source (unreliable — see note above)
            // 'autoplay' (360p) removed: when committed as cycle backup, the player gets stuck
            // in an endless loading circle after the CSAI-only path releases the backup —
            // autoplay variants don't transition cleanly back to main stream variants.
        ];
        scope.FallbackPlayerType = 'site';// was 'embed' — site is more reliable when all Source types end up ad-laden
        scope.ForceAccessTokenPlayerType = 'popout';
        scope.PreferLowQualityBackup = true;// Hybrid safety net for SSAI-heavy breaks: sticky escape hatch (fires after ~8s stuck in all-stripped state) + autoplay (360p) as last-resort backup when all Source types are ad-laden. Default on; set twitchAdSolutions_preferLowQualityBackup=false to disable.
        scope.FastAutoplayFirstTry = true;// When the prior break committed autoplay-via-escape-hatch, prepend autoplay (360p) to position 0 of playerTypesToTry on the next break — autoplay wins on first probe (~340ms) instead of cycling through 4 Source types (~1.5-2s). Auto-resets when a Source-tier type wins (channel recovered), so quality returns to full automatically if Twitch ever brings back non-ad-laden Source backups. Default on as of v67.1.0 — field data (project_all_channels_csai_only_marked) confirms every observed channel exhausts Source-tier on every break. Opt-out via localStorage twitchAdSolutions_fastAutoplayFirstTry=false.
        scope.LowQualityFirst = true;// Fork default: on ad detect probe autoplay (360p) before every Source type, so ad breaks play at 360p with sound instead of a freeze while ad-laden Source backups are probed one by one. Falls through to Source types if autoplay itself is ad-laden. Opt-out: twitchAdSolutions_lowQualityFirst=false
        scope.AlignBackupSequence = true;// Fork default: renumber the committed backup playlist's #EXT-X-MEDIA-SEQUENCE onto the native numbering (matched by PROGRAM-DATE-TIME). A backup numbered below native is treated by the player as already played, so nothing is appended until its numbers pass native: 10-30s freeze at ad start. Opt-out: twitchAdSolutions_alignBackupSequence=false
        scope.BackupSwapFirst = true;// On ad detect, immediately swap to a backup player-type m3u8 (TTV-AB-style). Avoids MediaSource mixing from strip activity — fewer loading circles in field. Cost: extra fetches on every ad break. Default on; set twitchAdSolutions_backupSwapFirst=false to disable.
        scope.DisableAdSpoofing = true;// Default OFF (was ON through v68.2.0). The always-100%-watched + audible + visible spoof beacon pattern may itself fingerprint as anomalous and trigger detection escalation (CSAI reaching the committed backup) — observed correlation in field + TTV-AB maintainer hypothesis. Spoof-accepted (no GQL rejection) does NOT prove not-fingerprinted; Twitch can 200-OK while using the beacon pattern as silent detection input. Opt in by setting twitchAdSolutions_disableAdSpoofing=false to re-enable the GQL ad-tracking beacons (video_ad_impression, video_ad_quartile_complete x 4, video_ad_pod_complete).
        scope.RecoverFromSilentMute = true;// On hard reload, if the element is already muted but vaft has successfully unmuted at any point earlier this session, treat it as a silent Twitch re-mute and recover via the backstop. Default on; set twitchAdSolutions_recoverFromSilentMute=false to disable (useful for users who deliberately mute mid-session).
        scope.SoftReloadNoStrip = true;// Issue #129 (mode D): post-ad reload uses SOFT reload when the break stripped no segments (BackupSwapFirst CSAI swap). Hard reload's MediaSource flush is only needed after strip injection (BLANK_MP4/recovery) — on a no-strip break it just pays the desktop black-screen + play-icon teardown for nothing. Default on; set twitchAdSolutions_softReloadNoStrip=false to force the old always-hard behavior.
        scope.DisablePostBreakWedge = false;// Post-break video-wedge recovery (mirrors GosuDRM/TTV-AB _checkPostBreakWedge, v12.0.0). Detects "audio running, video frozen" after an ad break — playhead advancing while the decoder emits no new frames — via getVideoPlaybackQuality().totalVideoFrames, which the currentTime-based freeze checks can't see. Default on. Set twitchAdSolutions_disablePostBreakWedge=true to turn it OFF.
        scope.SkipPlayerReloadOnHevc = false;// If true this will skip player reload on streams which have 2k/4k quality (if you enable this and you use the 2k/4k quality setting you'll get error #4000 / #3000 / spinning wheel on chrome based browsers). Despite the name, gates BOTH enhanced families (HEVC and AV1) since v68.5.3.
        scope.AlwaysReloadPlayerOnAd = false;// Always pause/play when entering/leaving ads
        scope.ReloadPlayerAfterAd = true;// After the ad finishes do a player reload instead of pause/play
        scope.ReloadCooldownSeconds = 30;// Minimum seconds between reloads — breaks CSAI cascades triggered by reload
        scope.DisableReloadCap = false;// If true, buffer monitor reloads unlimited times (pre-v47 behavior, risk of cascade)
        scope.DriftCorrectionRate = 1.1;// Playback rate for catching up to live edge after reload (0 = disable drift correction)
        scope.EarlyReloadPollThreshold = 3;// Number of consecutive all-stripped polls before triggering early reload (each poll ~2s, so 3 = ~6s, 5 = ~10s, 10 = ~20s; 0 = disable). Lowered from 5 to 3 to match the testing variant — field reports indicate faster early-reload recovers heavier SSAI breaks more cleanly. Override via localStorage twitchAdSolutions_earlyReloadPollThreshold.
        scope.PinBackupPlayerType = true;// Remember which backup player type worked and try it first on next ad break
        scope.PlayerReloadMinimalRequestsTime = 1500;
        scope.PlayerReloadMinimalRequestsPlayerIndex = 2;//autoplay
        scope.HasTriggeredPlayerReload = false;
        scope.StreamInfos = Object.create(null);
        scope.StreamInfosByUrl = Object.create(null);
        scope.GQLDeviceID = null;
        scope.ClientVersion = null;
        scope.ClientSession = null;
        scope.ClientIntegrityHeader = null;
        scope.AuthorizationHeader = undefined;
        scope.SimulatedAdsDepth = 0;
        scope.PlayerBufferingFix = true;// If true this will pause/play the player when it gets stuck buffering
        scope.PlayerBufferingDelay = 600;// How often should we check the player state (in milliseconds)
        scope.PostReloadLiveEdgePollMs = 250;// Fork (68.20.3): how often the new <video> is checked for the live-edge seek right after a hard reload
        scope.PlayerBufferingSameStateCount = 3;// How many times of seeing the same player state until we trigger pause/play (it will only trigger it one time until the player state changes again)
        scope.PlayerBufferingDangerZone = 0.5;// Lowered 1 → 0.5: at the live edge with thin-but-functional buffer (~0.7-0.95s), the AND check (positionFrozen + bufferDuration < DangerZone) was firing on real momentary stalls — but the pause/play "fix" interacts badly with Twitch's playback-monitor (snaps to "buffered region 0.04xxx"), creating a self-sustaining cascade where each fix degrades currentTime. Lower threshold confines firing to truly-drained buffer states (<0.5s) where intervention is unambiguously needed.
        scope.PlayerBufferingDoPlayerReload = false;// If true this will do a player reload instead of pause/play (player reloading is better at fixing the playback issues but it takes slightly longer)
        scope.PlayerBufferingMinRepeatDelay = 8000;// Minimum delay (in milliseconds) between each pause/play (this is to avoid over pressing pause/play when there are genuine buffering problems)
        scope.PlayerBufferingPrerollCheckEnabled = false;// Enable this if you're getting an immediate pause/play/reload as you open a stream (which is causing the stream to take longer to load). One problem with this being true is that it can cause the player to get stuck in some instances requiring the user to press pause/play
        scope.PlayerBufferingPrerollCheckOffset = 5;// How far the stream need to move before doing the buffering mitigation (depends on PlayerBufferingPrerollCheckEnabled being true)
        scope.V2API = false;
        scope.IsAdStrippingEnabled = true;
        scope.AdSegmentCache = new Map();
        scope.UntrackedReload = true;// Fork default: reload the player (max 2 per 10 min) when an untracked live playlist carries ad markers. Opt-out: twitchAdSolutions_untrackedReload=false
        scope.PictureByPictureBackup = true;// Fork default: when every other backup type (autoplay included) carries ads, also try the 'picture-by-picture' player type (Twitch's mini player, 360p) as the very last one. Only together with PreferLowQualityBackup or LowQualityFirst. Opt-out: twitchAdSolutions_pictureByPictureBackup=false
        scope.KeepBackupSessions = true;// Fork default: keep an ad-laden backup session (its access token) instead of requesting a new one on every poll. Since Nov 2026 every new session starts with its own preroll, so a new token per poll kept every backup inside a preroll. A session is replaced only after BackupSessionMaxAdAgeMs. Opt-out: twitchAdSolutions_keepBackupSessions=false
        scope.BackupSessionMaxAdAgeMs = 60000;// Fork: an ad-laden backup session younger than this is kept (its preroll can still run out); an older one is replaced by a new access token
        scope.FreshProbeIntervalMs = 15000;// Fork (68.18.0, StaggeredBackupSessions): past BackupSessionMaxAdAgeMs of ads, one ad-laden session per this interval gets a new token instead of all at once every 60s
        scope.WarmBackup = false;// Fork, opt-in test: keep one 360p (autoplay) backup session alive in the background so its own preroll is over when a midroll starts. Enable: twitchAdSolutions_warmBackup=true
        scope.WarmBackupPollMs = 30000;// Fork: how often the warm backup session's playlist is fetched (text only)
        scope.SitePs4Backup = true;// Fork default (from ryanbr v68.5.23): on a preroll or an ad within ColdStartWindowMs of the stream session's start, probe 'site' on platform ps4 first (full quality). Measured clean on prerolls (twizen 41/41, ryanbr 2/2); dirty on midrolls, so it is not probed there. Opt-out: twitchAdSolutions_sitePs4Backup=false
        scope.ColdStartWindowMs = 90000;// Fork: an ad this soon after the stream session started counts as the stream-start ad even when Twitch labels it MIDROLL (field logs: 'midroll' 2-5s after opening a channel)
        scope.StaggeredBackupSessions = true;// Fork (68.16.0): on a midroll, WholeBreakSessionTypes keep an ad-laden session for the whole break instead of replacing it after BackupSessionMaxAdAgeMs. Opt-out: twitchAdSolutions_staggeredBackupSessions=false
        scope.WholeBreakSessionTypes = ['autoplay', 'picture-by-picture'];
        scope.AndroidBackups = true;// Fork (68.17.0, test; idea and measurement: Purple AdBlock 2.8.1, F-35, arthurbolsoni/Purple-adblock): also request 'site' and 'picture-by-picture' as Twitch's Android app ('site-android' right after autoplay, 'picture-by-picture-android' last). Opt-out: twitchAdSolutions_androidBackups=false
        scope.LiveMarkerBreakEnd = true;// Fork (68.19.0, from ryanbr 68.5.76): a poll counts as clean once Twitch's live marker follows the last ad and 4 live segments follow the held ad block, so a break ends ~20-30s sooner (its markers stay in the window that long). Opt-out: twitchAdSolutions_liveMarkerBreakEnd=false
        scope.BackupTokensSignedOut = true;// Fork (68.20.0, from ryanbr 68.5.124/68.5.126, ryanbr#370): backup tokens without the login, integrity token and session id, with their own device id; the page's own stream stays signed in. Opt-out: twitchAdSolutions_backupTokensSignedOut=false
        scope.SwitchBackupLogin = true;// Fork (68.21.0, idea: TTV-AB 35.0.0, GosuDRM/TTV-AB): when every backup of the stream's current kind (signed out / signed in) carries ads, the same search tries the other kind; a clean one becomes the stream's first choice. Field log 13.12. (v128): on one account every signed-out backup got its own ad while signed-in ones were clean. Opt-out: twitchAdSolutions_switchBackupLogin=false
        scope.SignedOutDeviceID = null;// Fork (68.20.0): random device id for signed-out backup tokens, made on first use, kept for the worker's lifetime
        scope.SignedOutFailureLimit = 3;// Fork (68.20.0): signed-out backups without a usable playlist in a row before a stream goes back to signed-in backup tokens
        scope.BackupSearchMaxWaitMs = 3000;// Fork (68.21.4): how long a poll waits for the stream's running backup search (from its own arrival and from that search's start) before it searches alongside it, without switching the login kind
        scope.BackupSearchStaleMs = 30000;// Fork (68.21.4): a backup search running this long is taken as lost (a fetch that never answered); the next one takes over
        scope.BackupLiveMarkerMinLive = 2;// Fork (68.20.1, as ryanbr 68.5.118): live segments behind a backup's held ad block before LiveMarkerBreakEnd counts the backup as ad-free
        scope.CodecSwapSettleMs = 3000;// Fork (68.19.2): no early reload for this long after the codec-swap reload
        scope.RecoverySegmentsMaxAgeMs = 30000;// Fork: recovery segments older than this are not replayed (field log v110: segments cached 4.7 h earlier failed with HTTP 403 and the player showed Error #2000)
        scope.UntrackedAdReloads = [];// planUntrackedAdReload: timestamps of the reloads it asked for in the last 10 minutes
        scope.UntrackedAdReloadGaveUpAt = 0;// planUntrackedAdReload: last "giving up" log
        scope.UntrackedPlaylists = Object.create(null);// Untracked-playlist diagnostic: described URL -> { firstAt, lastAdLogAt }
        scope.RecentWorkerRequests = [];// Ad watchdog: last 100 worker fetches as { t, u } (host + truncated path, no query)
        scope.AllSegmentsAreAdSegments = false;
        scope.StreamInfoMaxAgeMs = 30 * 60 * 1000;
    }
    // Drops streams the player has left: not polled for StreamInfoMaxAgeMs while another stream in this
    // worker was. Age alone is not enough. A paused player polls nothing but keeps its variant URLs and
    // resumes with them; pruning that stream left the URLs unknown to processM3U8, which then passed the
    // playlist through unfiltered (field log v107: player paused in a background tab, ad on resume with
    // "Untracked media playlist ... ADS NOT BLOCKED | tracked variant URLs: 0"). Worker-serialized.
    function pruneStreamInfos() {
        const now = Date.now();
        let newestSeenAt = 0;
        for (const channelName in StreamInfos) {
            const seenAt = StreamInfos[channelName] && StreamInfos[channelName].LastSeenAt;
            if (seenAt > newestSeenAt) {
                newestSeenAt = seenAt;
            }
        }
        // A stale stream can only be older than a stream seen within the window, so this means "another stream is in use"
        const anotherStreamActive = newestSeenAt > 0 && (now - newestSeenAt) <= StreamInfoMaxAgeMs;
        for (const channelName in StreamInfos) {
            const streamInfo = StreamInfos[channelName];
            const malformed = !streamInfo || !streamInfo.LastSeenAt;
            if (malformed || ((now - streamInfo.LastSeenAt) > StreamInfoMaxAgeMs && anotherStreamActive)) {
                if (streamInfo && streamInfo.Urls) {
                    for (const url in streamInfo.Urls) {
                        delete StreamInfosByUrl[url];
                    }
                }
                delete StreamInfos[channelName];
            }
        }
    }
    // Creates a new StreamInfo with the full field shape declared up-front.
    // When adding a new streamInfo field, declare it here with an appropriate
    // zero value so the complete shape is visible in one place.
    function createStreamInfo(channelName, encodingsM3u8, usherParams) {
        return {
            // Identity / lifecycle
            ChannelName: channelName,
            LastSeenAt: Date.now(),
            CreatedAt: Date.now(),// Fork: stream session start, for the cold-start window of the site-PS4 backup
            EncodingsM3U8: encodingsM3u8,
            UsherParams: usherParams,
            // Resolutions / URL map
            Urls: Object.create(null),// xxx.m3u8 -> { Resolution: "284x160", FrameRate: 30.0 }
            ResolutionList: [],
            RequestedAds: new Set(),
            SpoofedAdIds: new Set(),// notifyAdComplete: stitched-ad IDs already spoofed this break (multi-poll dedup). Cleared at break end.
            // Modified m3u8 state
            ModifiedM3U8: null,
            IsUsingModifiedM3U8: false,
            // Ad-break state
            IsShowingAd: false,
            IsMidroll: false,
            AdBreakStartedAt: 0,
            PodLength: 1,
            HasConfirmedAdAttrs: false,
            CleanPlaylistCount: 0,
            PendingAdEndAt: 0,// Timestamp of first clean poll seen this break — drives the bounce-tolerant max-wait escalation gate (TTV-AB v6.6.7 #1/#4)
            AdEndBounceCount: 0,// Count of ad-marker bounces while PendingAdEndAt is alive — telemetry only
            ConsecutiveZeroStripBreaks: 0,
            CsaiOnlyThisBreak: false,
            // Strip state
            IsStrippingAdSegments: false,
            NumStrippedAdSegments: 0,
            RecoverySegments: [],
            RecoveryStartSeq: undefined,// LOAD-BEARING: explicitly checked with `!== undefined`
            RecoverySegmentsAt: 0,// Fork: when RecoverySegments was last filled; older segments are not replayed (RecoverySegmentsMaxAgeMs)
            FreezeStartedAt: 0,
            ConsecutiveAllStrippedPolls: 0,
            TotalAllStrippedPolls: 0,
            // Clean playlist snapshot for all-stripped recovery (mirrors TTV-AB)
            LastCleanNativeM3U8: null,
            LastCleanNativePlaylistAt: 0,
            // Backup player type cycling
            BackupEncodingsM3U8Cache: [],
            BackupSessionStartedAt: Object.create(null),// Fork: per player type, when its cached backup session (access token) was requested
            AllBackupsAdLaden: false,// Fork: the last backup search found no clean type (every probed type carried ads); no early reload while true
            LoggedEarlyReloadSkipThisBreak: false,
            BackupSessionReplacedAt: Object.create(null),// Fork (diagnostic): per player type, when its ad-laden session was replaced; the next session's first playlist is logged
            BackupSessionAdSince: Object.create(null),// Fork: per player type, since when its kept session has carried ads (cleared when clean)
            ActiveBackupWasClean: false,// Fork: the active backup's last committed playlist was clean; it is probed first on the next poll
            WarmBackupState: null,// Fork (WarmBackup): { busy, lastPollAt, clean } of the background autoplay session
            LoggedWarmAdsThisBreak: false,
            LoggedWarmCleanThisBreak: false,
            LoggedSitePs4ThisBreak: false,
            LoggedWholeBreakKeepThisBreak: false,
            LastFreshProbeAt: 0,// Fork (68.18.0): when an ad-laden backup session was last replaced (one per FreshProbeIntervalMs)
            LoggedNoRecoveryReplayThisBreak: false,
            LoggedBackupAdOverThisBreak: false,// Fork (68.20.1): a backup was counted as past its ad by the live marker (logged once per break)
            CodecSwapAt: 0,// Fork (68.19.2): when the HEVC/AV1 -> AVC codec-swap reload was requested; the early reload stays off for CodecSwapSettleMs after it
            LoggedEarlyReloadAfterCodecSwapThisBreak: false,
            SignedInBackupFallback: false,// Fork (68.20.0): signed-out backups gave nothing usable; this stream's backup tokens are signed in
            SignedOutBackupFailures: 0,// Fork (68.20.0): signed-out backups in a row without a usable playlist
            SignedInBackupMode: false,// Fork (68.21.0, SwitchBackupLogin): signed-in backups were clean where signed-out ones had ads; this stream's backups start signed in
            ParkedBackupSessions: null,// Fork (68.21.0): the other kind's backup sessions ({ encodings, startedAt, adSince, replacedAt }) while this kind is probed; dropped at break end
            ActiveBackupSignedOut: null,// Fork (68.21.0): whether the active backup's token was signed out (a switch of kind under the same type name is a new session)
            LoggedSignedInBackupAdsByType: null,// Fork (68.21.0): 'also has ads' dedup for signed-in backups after a switch of kind
            LoggedBackupLoginSwitchThisBreak: false,
            LoggedBackupLoginKeptThisBreak: false,
            LoggedBackupLoginWonThisBreak: false,
            BackupSearch: null,// Fork (68.21.4): the stream's running backup search ({ startedAt, waiters }), see beginBackupSearch
            BackupLoginModeAtBreakStart: false,// Fork (68.21.1): SignedInBackupMode when the break started
            BackupLoginWonAtOnce: false,// Fork (68.21.1): set at every win of the other kind: the winning session never had ads; only then is the kind kept after the break
            LiveMarkerCleanPolls: 0,// Fork (68.19.0): consecutive marker-carrying polls counted as clean by LiveMarkerBreakEnd
            LastBreakPictureByPictureWon: false,// Fork (68.16.2): picture-by-picture was the clean backup of the last break with a clean commit; it is probed right after autoplay
            LoggedFastPictureByPictureThisBreak: false,
            LoggedAndroidBackupsThisBreak: false,
            ActiveBackupPlayerType: null,
            PinnedBackupPlayerType: null,
            LastCommittedBackupPlayerType: null,
            FailedBackupPlayerTypes: new Map(),// Map<playerType, timestamp> — failures expire after 15s for retry
            LoggedBackupAdsByType: null,// lazy-init to Set on first "backup has ads" log
            CycleRescuedThisBreak: false,
            // Early reload
            EarlyReloadCount: 0,
            EarlyReloadAtPoll: 0,
            EarlyReloadTriggered: false,
            EarlyReloadAwaitingResult: false,
            // Hybrid-mode state (PreferLowQualityBackup)
            EscapeHatchFired: false,
            LastBreakUsedEscapeHatch: false,// FastAutoplayFirstTry: set when a break commits autoplay via PreferLowQualityBackup escape hatch (= all 4 Source types contaminated this break). Read at next break's backup-search entry to prepend autoplay first. Reset when a Source-tier type wins (channel recovered).
            BackupSequenceOffset: null,// AlignBackupSequence: media-sequence offset (native - backup) fixed at the backup switch, applied to every backup poll of the break; null = not computed
            LastServedBackupM3U8: null,// Fork (68.20.3): the last backup playlist the player got (renumbered); alignReturnFromBackup matches the next main playlist to it
            LastServedBackupType: null,// Fork (68.20.3): its player type, for the return log
            ReturnSequenceOffset: 0,// Fork (68.20.3): offset applied to every main playlist after a return from a backup, until the player is reloaded
            LastUnmatchedAdDiagAt: 0,// Diagnostic: last time a native playlist without known ad signifiers carried non-live segment titles (rate limit)
            FastAutoplayConsecutive: 0,// Count of consecutive breaks won by fast-autoplay without testing Source-tier. Triggers periodic re-probe to detect channel recovery (Twitch reversing CSAI delivery). Reset when full Source-tier probe runs or Source-tier wins.
            // Reload cooldown
            LastPlayerReload: 0,
            ReloadTimestamps: [],
            // Diagnostic flags (once-per-session)
            HasCheckedUnknownTags: false,
            HasLoggedAdAttributes: false,
            HasLoggedUnknownSignifiers: false,
            LoggedOfflineTransition: false,// Detection diagnostic: set when m3u8 transitions to offline-shape mid-session.
            ConsecutiveTokenFetchFailures: 0,// Detection diagnostic: counter for consecutive failed access-token fetches across player types. Logged at threshold, reset on success.
            LoggedTokenFailureStreak: false,// Once-per-streak guard for the threshold log.
        };
    }
    function maskAsNative(fn, name) {
        fn.toString = () => 'function ' + name + '() { [native code] }';
        return fn;
    }
    // CSAI ad-request counters, keyed by type and split on whether a detected ad break was in
    // progress. The no-break tally is the point: an ad served while the m3u8 carried no markers
    // is one vaft never sees — nothing stripped, no backup searched, nothing else in the log.
    // The previous once-per-session latch could not surface that at all.
    const csaiRequestCounts = Object.create(null);
    function countCsaiRequest(csaiType, transport) {
        const inBreak = playerBufferState.inAdBreak === true;
        const c = csaiRequestCounts[csaiType] || (csaiRequestCounts[csaiType] = { inBreak: 0, noBreak: 0 });
        const n = inBreak ? ++c.inBreak : ++c.noBreak;
        // Every request is logged (a request arrives once per ad decision, so the volume is low). Both totals
        // and the channel ride on every line so a dump spanning several channels reads as a ratio, and the
        // timestamp of an unseen request can be matched against an ad that played without "Ad detected".
        const chan = playerBufferState.channelName ? ' on ' + playerBufferState.channelName : '';
        console.log('[AD DEBUG] CSAI ad request (' + transport + ') — type: ' + csaiType + chan
            + (inBreak ? ' during a detected break' : ' with NO break detected — vaft never saw this ad')
            + ' | this type so far: ' + c.noBreak + ' unseen, ' + c.inBreak + ' during breaks'
            + (n === 1 ? ' (client-side insertion, not blockable via m3u8)' : ''));
    }
    // Fork (68.22.0, ported from ryanbr 68.5.20 and 68.5.141, ryanbr/TwitchAdSolutions#265 by qrospars; field report #65):
    // replays (VODs) bypass every ad mechanism here. Their playlist comes from usher /vod/, not /channel/hls/, so
    // processM3U8 never tracks it. Replay ads are client-side: the page requests them from the hosts below. On a replay
    // page (/videos/<id>, /<channel>/v/<id>, or the embedded player.twitch.tv/?video=v<id>) the fetch and XHR hooks fail
    // those requests like a network block, and the player continues with the video. Live pages are never touched: the
    // page test runs first. Twitch is a single-page app, so the page is checked per request. Opt-out:
    // twitchAdSolutions_disableVodAdBlock=true. Main thread only.
    const VodAdRequestHosts = [/(^|\.)edge\.ads\.twitch\.tv$/, /(^|\.)amazon-adsystem\.com$/];
    const vodAdBlockState = { enabled: true, count: 0 };
    function isReplayPage(loc) {
        return /^\/(videos\/\d+|[^/]+\/v\/\d+)/.test(loc.pathname)
            || (loc.hostname === 'player.twitch.tv' && /[?&]video=v?\d+/.test(loc.search));
    }
    function shouldBlockVodAdRequest(url, transport) {
        if (!vodAdBlockState.enabled || !isReplayPage(document.location)) return false;
        let host = '';
        try {
            const raw = url && typeof url === 'object' && typeof url.url === 'string' ? url.url : String(url);
            host = new URL(raw, document.location.href).hostname.toLowerCase();
        } catch {
            return false;
        }
        if (!VodAdRequestHosts.some((re) => re.test(host))) return false;
        const n = ++vodAdBlockState.count;
        if (n === 1 || n % 10 === 0) {
            console.log('[AD DEBUG] Blocked replay (VOD) ad request (' + transport + ') #' + n + ' — ' + host);
        }
        return true;
    }
    let isActivelyStrippingAds = false;
    let localStorageHookFailed = false;
    const twitchWorkers = [];
    // Every Worker instance that went through hookWindowWorker. Twitch keeps the instance it
    // constructed on player.core.worker, so membership tells whether the active player's worker
    // runs hookWorkerFetch. WeakSet so nothing is added to the instance Twitch can see.
    const hookedTwitchWorkers = new WeakSet();
    let cachedRootNode = null;// Cached #root DOM element (never changes in React SPAs)
    let cachedPlayerRootDiv = null;// Cached .video-player element
    // One-shot flags for overlay-hide logs. Twitch's React tree re-mounts SDA
    // wrappers and ad-break cards constantly during an ad break, so the
    // hide-and-log fires hundreds of times. Log the first occurrence of each
    // hide type per page load, then stay silent — the hide itself still runs
    // on every tick via dataset-based dedup.
    let loggedSdaHide = false;
    // Strings used to detect and handle conflicting Twitch worker overrides (e.g. TwitchNoSub)
    const workerStringConflicts = [
        'twitch',
        'isVariantA'// TwitchNoSub
    ];
    const workerStringReinsert = [
        'isVariantA',// TwitchNoSub (prior to (0.9))
        'besuper/',// TwitchNoSub (0.9)
        '${patch_url}'// TwitchNoSub (0.9.1)
    ];
    // Walk the Worker prototype chain and remove conflicting overrides
    function getCleanWorker(worker) {
        let root = null;
        let parent = null;
        let proto = worker;
        while (proto) {
            const workerString = proto.toString();
            if (workerStringConflicts.some((x) => workerString.includes(x))) {
                if (parent !== null) {
                    // Another extension may have frozen Worker.prototype or set non-configurable
                    // [[Prototype]]; setPrototypeOf throws TypeError in that case. Catch per-link
                    // so a single foreign-frozen ring doesn't abort the whole chain walk.
                    try { Object.setPrototypeOf(parent, Object.getPrototypeOf(proto)); } catch {}
                }
            } else {
                if (root === null) {
                    root = proto;
                }
                parent = proto;
            }
            proto = Object.getPrototypeOf(proto);
        }
        return root;
    }
    function getWorkersForReinsert(worker) {
        const result = [];
        let proto = worker;
        while (proto) {
            const workerString = proto.toString();
            if (workerStringReinsert.some((x) => workerString.includes(x))) {
                result.push(proto);
            }
            proto = Object.getPrototypeOf(proto);
        }
        return result;
    }
    function reinsertWorkers(worker, reinsert) {
        let parent = worker;
        for (let i = 0; i < reinsert.length; i++) {
            // Per-link try-catch: a foreign extension that froze a single proto entry
            // shouldn't break the whole reinsertion chain. Skip the failing link, keep going.
            try { Object.setPrototypeOf(reinsert[i], parent); } catch {}
            parent = reinsert[i];
        }
        return parent;
    }
    function isValidWorker(worker) {
        const workerString = worker.toString();
        const hasConflict = workerStringConflicts.some((x) => workerString.includes(x));
        const hasReinsert = workerStringReinsert.some((x) => workerString.includes(x));
        if (hasConflict && !hasReinsert) {
            console.log('[AD DEBUG] Worker rejected — conflict string found: ' + workerStringConflicts.filter((x) => workerString.includes(x)).join(', '));
        }
        return !hasConflict || hasReinsert;
    }
    // Replace window.Worker to intercept Twitch's video worker and inject ad-blocking logic
    let injectedBlobUrl = null;
    let originalRevokeObjectURL = null;
    function hookWindowWorker() {
        // Prevent Twitch from revoking our injected worker blob URL
        if (!URL.revokeObjectURL.__tasMasked) {
            originalRevokeObjectURL = URL.revokeObjectURL;
            URL.revokeObjectURL = maskAsNative(function(url) {
                if (url === injectedBlobUrl) return;
                return originalRevokeObjectURL.call(this, url);
            }, 'revokeObjectURL');
            URL.revokeObjectURL.__tasMasked = true;
        }
        const reinsert = getWorkersForReinsert(window.Worker);
        const cleanWorker = getCleanWorker(window.Worker) || window.Worker;
        const newWorker = class Worker extends cleanWorker {
            constructor(twitchBlobUrl, options) {
                let isTwitchWorker = false;
                try {
                    isTwitchWorker = new URL(twitchBlobUrl).origin.endsWith('.twitch.tv');
                } catch {}
                if (!isTwitchWorker) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Non-Twitch worker skipped: ' + twitchBlobUrl);
                    return;
                }
                // Pre-check: verify we can fetch the worker JS before injecting
                let prefetchedWorkerJs = null;
                try { prefetchedWorkerJs = getWasmWorkerJs(twitchBlobUrl); } catch {}
                if (!prefetchedWorkerJs) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Failed to fetch worker JS — falling back to unmodified worker');
                    return;
                }
                // Blob already carries our hooks: re-injecting would install
                // hookWorkerFetch twice and double-process every m3u8 response.
                // Reuse it as-is, but still register below so its messages are heard.
                const alreadyHooked = prefetchedWorkerJs.includes('hookWorkerFetch');
                const newBlobStr = `
                    const pendingFetchRequests = new Map();
                    ${hasAdTags.toString()}
                    ${getMatchedAdSignifiers.toString()}
                    ${notifyAdComplete.toString()}
                    ${stripAdSegments.toString()}
                    ${videoCodecFamily.toString()}
                    ${getBackupSequenceOffset.toString()}
                    ${shiftMediaSequence.toString()}
                    ${alignReturnFromBackup.toString()}
                    ${describeRequestUrl.toString()}
                    ${isReplayPlaylist.toString()}
                    ${noteUntrackedPlaylist.toString()}
                    ${planUntrackedAdReload.toString()}
                    ${warmBackupSession.toString()}
                    ${parseBackupCandidate.toString()}
                    ${shouldKeepAdLadenSession.toString()}
                    ${isCodecSwapSettling.toString()}
                    ${getLiveResumeMs.toString()}
                    ${getLiveMarkerAdOver.toString()}
                    ${getHeldAdSegmentUrls.toString()}
                    ${backupPlaylistHasAds.toString()}
                    ${useSignedOutBackupToken.toString()}
                    ${mayTryOtherBackupLogin.toString()}
                    ${switchBackupLogin.toString()}
                    ${beginBackupSearch.toString()}
                    ${endBackupSearch.toString()}
                    ${applyBackupPlaySession.toString()}
                    ${noteSignedOutBackupResult.toString()}
                    ${getStreamUrlForResolution.toString()}
                    ${processM3U8.toString()}
                    ${hookWorkerFetch.toString()}
                    ${declareOptions.toString()}
                    ${getAccessToken.toString()}
                    ${gqlRequest.toString()}
                    ${parseAttributes.toString()}
                    ${getWasmWorkerJs.toString()}
                    ${getServerTimeFromM3u8.toString()}
                    ${replaceServerTimeInM3u8.toString()}
                    ${pruneStreamInfos.toString()}
                    ${createStreamInfo.toString()}
                    const workerString = getWasmWorkerJs('${twitchBlobUrl.replaceAll("'", "%27")}');
                    declareOptions(self);
                    if (!self.__tasPruneInterval) {
                        self.__tasPruneInterval = setInterval(pruneStreamInfos, 5 * 60 * 1000);
                    }
                    ReloadPlayerAfterAd = ${ReloadPlayerAfterAd};
                    ReloadCooldownSeconds = ${ReloadCooldownSeconds};
                    DisableReloadCap = ${DisableReloadCap};
                    EarlyReloadPollThreshold = ${EarlyReloadPollThreshold};
                    PinBackupPlayerType = ${PinBackupPlayerType};
                    PreferLowQualityBackup = ${PreferLowQualityBackup};
                    FastAutoplayFirstTry = ${FastAutoplayFirstTry};
                    LowQualityFirst = ${LowQualityFirst};
                    AlignBackupSequence = ${AlignBackupSequence};
                    UntrackedReload = ${UntrackedReload};
                    PictureByPictureBackup = ${PictureByPictureBackup};
                    AndroidBackups = ${AndroidBackups};
                    LiveMarkerBreakEnd = ${LiveMarkerBreakEnd};
                    BackupTokensSignedOut = ${BackupTokensSignedOut};
                    SwitchBackupLogin = ${SwitchBackupLogin};
                    KeepBackupSessions = ${KeepBackupSessions};
                    WarmBackup = ${WarmBackup};
                    SitePs4Backup = ${SitePs4Backup};
                    StaggeredBackupSessions = ${StaggeredBackupSessions};
                    BackupSwapFirst = ${BackupSwapFirst};
                    DisableAdSpoofing = ${DisableAdSpoofing};
                    SoftReloadNoStrip = ${SoftReloadNoStrip};
                    ForceAccessTokenPlayerType = '${ForceAccessTokenPlayerType}';
                    GQLDeviceID = ${GQLDeviceID ? "'" + GQLDeviceID + "'" : null};
                    AuthorizationHeader = ${AuthorizationHeader ? "'" + AuthorizationHeader + "'" : undefined};
                    ClientIntegrityHeader = ${ClientIntegrityHeader ? "'" + ClientIntegrityHeader + "'" : null};
                    ClientVersion = ${ClientVersion ? "'" + ClientVersion + "'" : null};
                    ClientSession = ${ClientSession ? "'" + ClientSession + "'" : null};
                    self.addEventListener('message', function(e) {
                        if (e.data.key == 'UpdateClientVersion') {
                            ClientVersion = e.data.value;
                        } else if (e.data.key == 'UpdateClientSession') {
                            ClientSession = e.data.value;
                        } else if (e.data.key == 'UpdateClientId') {
                            ClientID = e.data.value;
                        } else if (e.data.key == 'UpdateDeviceId') {
                            GQLDeviceID = e.data.value;
                        } else if (e.data.key == 'UpdateClientIntegrityHeader') {
                            ClientIntegrityHeader = e.data.value;
                        } else if (e.data.key == 'UpdateAuthorizationHeader') {
                            AuthorizationHeader = e.data.value;
                        } else if (e.data.key == 'FetchResponse') {
                            const responseData = e.data.value;
                            if (pendingFetchRequests.has(responseData.id)) {
                                const { resolve, reject, timeoutId } = pendingFetchRequests.get(responseData.id);
                                clearTimeout(timeoutId);
                                pendingFetchRequests.delete(responseData.id);
                                if (responseData.error) {
                                    reject(new Error(responseData.error));
                                } else {
                                    // Create a Response object from the response data.
                                    // Response constructor only takes status/statusText/headers — url/redirected/type
                                    // must be defined on the instance. IVS WASM validates these (Spade/tracking
                                    // requests) and throws NetworkError if they're missing — TTV-AB v6.3.5 fix.
                                    const response = new Response(responseData.body, {
                                        status: responseData.status,
                                        statusText: responseData.statusText,
                                        headers: responseData.headers
                                    });
                                    try {
                                        Object.defineProperty(response, 'url', { value: responseData.url || '', configurable: true });
                                        Object.defineProperty(response, 'redirected', { value: !!responseData.redirected, configurable: true });
                                        Object.defineProperty(response, 'type', { value: responseData.type || 'basic', configurable: true });
                                    } catch {}
                                    resolve(response);
                                }
                            }
                        } else if (e.data.key == 'TriggeredPlayerReload') {
                            HasTriggeredPlayerReload = true;
                        } else if (e.data.key == 'GetRecentRequests') {
                            postMessage({ key: 'RecentRequests', value: RecentWorkerRequests.slice() });
                        } else if (e.data.key == 'ReloadSkipped') {
                            // Main thread refused the reload (player healthy) — clear the
                            // early-reload flags so we can re-fire if the player later stalls.
                            // Without this clear, the worker's EarlyReloadTriggered /
                            // EarlyReloadAwaitingResult flags stay set after a healthy-skip,
                            // blocking subsequent early-reload firings in the same break even
                            // if a later poll legitimately calls for one.
                            let cleared = false;
                            for (const channel in StreamInfos) {
                                const si = StreamInfos[channel];
                                if (si && si.EarlyReloadTriggered) {
                                    si.EarlyReloadTriggered = false;
                                    si.EarlyReloadAwaitingResult = false;
                                    si.EarlyReloadCount = Math.max(0, (si.EarlyReloadCount || 0) - 1);
                                    cleared = true;
                                }
                            }
                            if (cleared) {
                                console.log('[AD DEBUG] Reload skipped by main thread (player healthy) — early reload state cleared, can retry');
                            }
                        } else if (e.data.key == 'SimulateAds') {
                            SimulatedAdsDepth = e.data.value;
                            console.log('SimulatedAdsDepth: ' + SimulatedAdsDepth);
                        } else if (e.data.key == 'AllSegmentsAreAdSegments') {
                            AllSegmentsAreAdSegments = !AllSegmentsAreAdSegments;
                            console.log('AllSegmentsAreAdSegments: ' + AllSegmentsAreAdSegments);
                        }
                    });
                    hookWorkerFetch();
                    // Guard the eval — malformed workerString shouldn't silently break
                    // Twitch's player logic without a diagnostic. Worker stays alive on
                    // throw (vaft hooks installed above), but Twitch's logic wouldn't run.
                    try { eval(workerString); } catch (e) { console.error('[AD DEBUG] Worker eval failed — Twitch player logic not loaded:', e); }
                `;
                if (alreadyHooked) {
                    super(twitchBlobUrl, options);
                    console.log('[AD DEBUG] Worker already hooked — reusing without re-injection');
                } else {
                    console.log('[AD DEBUG] Worker intercepted — injecting ad-block hooks');
                    // Revoke previous blob URL to prevent memory accumulation across worker replacements
                    if (injectedBlobUrl && originalRevokeObjectURL) {
                        try { originalRevokeObjectURL.call(URL, injectedBlobUrl); } catch {}
                    }
                    injectedBlobUrl = URL.createObjectURL(new Blob([newBlobStr]));
                    super(injectedBlobUrl, options);
                }
                twitchWorkers.length = 0;
                twitchWorkers.push(this);
                hookedTwitchWorkers.add(this);
                this.addEventListener('message', (e) => {
                    if (e.data.key == 'UpdateAdBlockBanner') {
                        updateAdblockBanner(e.data);
                        // Track backup stream switches (start and end of ad break)
                        if (e.data.hasAds !== !!playerBufferState.inAdBreak) {
                            startSwitchPlaybackDiag(e.data.hasAds ? 'ad start' : 'ad end');
                            playerBufferState.lastBackupSwitchAt = Date.now();
                            // Reset position tracking on ad-end so the stream switch gap isn't detected as a jump
                            if (!e.data.hasAds) {
                                playerBufferState.position = 0;
                            }
                        }
                        playerBufferState.inAdBreak = !!e.data.hasAds;
                        playerBufferState.allBackupsAdLaden = !!e.data.hasAds && e.data.allBackupsAdLaden === true;
                        // Clear drift catch-up when ads start — don't run 1.1x during ad handling
                        if (e.data.hasAds && (driftCatchUpInterval || driftCatchUpTimeout)) {
                            if (driftCatchUpInterval) { clearInterval(driftCatchUpInterval); driftCatchUpInterval = null; }
                            if (driftCatchUpTimeout) { clearTimeout(driftCatchUpTimeout); driftCatchUpTimeout = null; }
                            try { getPlayerVideoElement().playbackRate = 1.0; } catch {}
                        }
                    } else if (e.data.key == 'RecentRequests') {
                        logAdWatchdogWorkerRequests(e.data.value);
                    } else if (e.data.key == 'PauseResumePlayer') {
                        doTwitchPlayerTask(true, false);
                    } else if (e.data.key == 'ReloadPlayer') {
                        if (e.data.endOfBreak && deferEndOfBreakReload(e.data.kind, isDocumentHidden(), !!document.pictureInPictureElement, Date.now())) {
                            return;
                        }
                        doTwitchPlayerTask(false, true, e.data.kind);
                    }
                });
                this.addEventListener('message', async event => {
                    if (event.data.key == 'FetchRequest') {
                        const fetchRequest = event.data.value;
                        const responseData = await handleWorkerFetchRequest(fetchRequest);
                        this.postMessage({
                            key: 'FetchResponse',
                            value: responseData
                        });
                    }
                });
                // Worker crash recovery — IVS WASM worker can fire RuntimeError
                // (e.g. "index out of bounds") and die. A single crash fires multiple
                // error events; dedupe via a local flag. On first error, trigger a
                // hard reload via the main reload path — Twitch re-spawns the worker
                // as part of the new player instance, and existing reload cooldown
                // prevents runaway restart loops.
                let crashed = false;
                this.addEventListener('error', (e) => {
                    if (crashed) return;
                    crashed = true;
                    console.log('[AD DEBUG] IVS WASM worker crashed: ' + ((e && e.message) || 'unknown error') + ' — triggering hard reload to recover');
                    try { doTwitchPlayerTask(false, true, 'early'); } catch (err) {
                        console.log('[AD DEBUG] Worker crash recovery failed: ' + err.message);
                    }
                });
            }
        };
        let workerInstance = reinsertWorkers(newWorker, reinsert);
        Object.defineProperty(window, 'Worker', {
            get: function() {
                return workerInstance;
            },
            set: function(value) {
                if (isValidWorker(value)) {
                    workerInstance = value;
                } else {
                    console.log('Attempt to set twitch worker denied');
                }
            }
        });
    }
    function getWasmWorkerJs(twitchBlobUrl) {
        if (!getWasmWorkerJs.cache) {
            getWasmWorkerJs.cache = Object.create(null);
        }
        if (getWasmWorkerJs.cache[twitchBlobUrl]) {
            return getWasmWorkerJs.cache[twitchBlobUrl];
        }
        const req = new XMLHttpRequest();
        req.open('GET', twitchBlobUrl, false);
        req.overrideMimeType("text/javascript");
        req.send();
        const text = req.responseText;
        getWasmWorkerJs.cache[twitchBlobUrl] = text;
        return text;
    }
    // Hook fetch() in the worker scope to intercept m3u8 playlist requests and ad segments
    function hookWorkerFetch() {
        console.log('[AD DEBUG] hookWorkerFetch (vaft)');
        const BLANK_MP4 = new Blob([Uint8Array.from(atob('AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA'), c => c.charCodeAt(0))], {type: 'video/mp4'});
        const realFetch = fetch;
        fetch = async function(url, options) {
            try {
                const described = describeRequestUrl(typeof url === 'string' ? url : url && url.url);
                if (described) {
                    RecentWorkerRequests.push({ t: Date.now(), u: described });
                    if (RecentWorkerRequests.length > 100) RecentWorkerRequests.shift();
                }
            } catch {}
            if (typeof url === 'string') {
                if (AdSegmentCache.has(url)) {
                    return new Response(BLANK_MP4);
                }
                url = url.trimEnd();
                const path = url.split(/[?#]/, 1)[0];
                if (path.endsWith('.m3u8') && !path.includes('/channel/hls/')) {
                    return new Promise(function(resolve, reject) {
                        const processAfter = async function(response) {
                            if (response.status === 200) {
                                resolve(new Response(await processM3U8(url, await response.text(), realFetch)));
                            } else {
                                resolve(response);
                            }
                        };
                        realFetch(url, options).then(function(response) {
                            return processAfter(response);
                        })['catch'](function(err) {
                            reject(err);
                        });
                    });
                } else if (url.includes('/channel/hls/') && !url.includes('picture-by-picture')) {
                    V2API = url.includes('/api/v2/');
                    const parsedUrl = new URL(url);
                    const channelName = parsedUrl.pathname.match(/([^\/]+)(?=\.\w+$)/)?.[0];
                    if (ForceAccessTokenPlayerType) {
                        // parent_domains is used to determine if the player is embeded and stripping it gets rid of fake ads
                        parsedUrl.searchParams.delete('parent_domains');
                        url = parsedUrl.toString();
                    }
                    return new Promise(function(resolve, reject) {
                        const processAfter = async function(response) {
                            if (response.status == 200) {
                                const encodingsM3u8 = await response.text();
                                const serverTime = getServerTimeFromM3u8(encodingsM3u8);
                                let streamInfo = StreamInfos[channelName];
                                if (streamInfo != null && streamInfo.EncodingsM3U8 != null && (await realFetch(streamInfo.EncodingsM3U8.match(/^https:.*\.m3u8(?:[?#].*)?$/m)?.[0])).status !== 200) {
                                    // The cached encodings are dead (the stream probably restarted)
                                    streamInfo = null;
                                }
                                if (streamInfo == null || streamInfo.EncodingsM3U8 == null) {
                                    // Clear reload-pending flag from a prior stream session — without this,
                                    // a reload triggered on the previous channel bleeds into the new channel's
                                    // cooldown calculation, blocking legitimate end-of-break reloads.
                                    HasTriggeredPlayerReload = false;
                                    console.log('[AD DEBUG] New stream session — channel: ' + channelName + ', API: ' + (V2API ? 'v2' : 'v1'));
                                    StreamInfos[channelName] = streamInfo = createStreamInfo(channelName, encodingsM3u8, parsedUrl.search);
                                    const lines = encodingsM3u8.split(/\r?\n/);
                                    for (let i = 0; i < lines.length - 1; i++) {
                                        if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1].includes('.m3u8')) {
                                            const attributes = parseAttributes(lines[i]);
                                            const resolution = attributes['RESOLUTION'];
                                            if (resolution) {
                                                const resolutionInfo = {
                                                    Resolution: resolution,
                                                    FrameRate: attributes['FRAME-RATE'],
                                                    // || '' like the three below: CODECS is optional on a STREAM-INF line,
                                                    // and this entry is pushed whenever RESOLUTION is present. Leaving it
                                                    // undefined is what let a direct .startsWith() reader throw and hang the
                                                    // master-playlist fetch. Keep every field in this object string-valued.
                                                    Codecs: attributes['CODECS'] || '',
                                                    // AUDIO/VIDEO/SUBTITLES groups are copied onto the rewritten STREAM-INF
                                                    // line during HEVC→AVC fallback so the variant references matching media
                                                    // groups (mirrors TTV-AB v6.7.5 parser fix). Without these, the rewritten
                                                    // line keeps the original HEVC variant's group ids, which point at audio
                                                    // tracks the AVC backup may not carry — black screen / audio desync.
                                                    Audio: attributes['AUDIO'] || '',
                                                    Video: attributes['VIDEO'] || '',
                                                    Subtitles: attributes['SUBTITLES'] || '',
                                                    Url: lines[i + 1]
                                                };
                                                streamInfo.Urls[lines[i + 1]] = resolutionInfo;
                                                streamInfo.ResolutionList.push(resolutionInfo);
                                            }
                                            StreamInfosByUrl[lines[i + 1]] = streamInfo;
                                        }
                                    }
                                    if (streamInfo.ResolutionList.length === 0) {
                                        console.log('[AD DEBUG] No resolutions parsed from encodings m3u8 — Twitch may have changed the format');
                                    }
                                    // Codec-safe swap-target pool = AVC (H.264) only. Mirrors TTV-AB v12.0.9 /
                                    // parser.ts _isEnhancedCodecString: AV1 ('av0*') is an "enhanced" codec that can go
                                    // BLACK for the whole ad break on some browsers/hardware (GosuDRM/TTV-AB #47), exactly
                                    // like HEVC — so AV1 must NOT be a swap target. If a stream has no AVC at all
                                    // (enhanced-only), this list is empty and the swap below simply doesn't fire — we leave
                                    // the stream untouched, matching TTV-AB's all-enhanced short-circuit.
                                    const decodableResolutionList = streamInfo.ResolutionList.filter((element) => videoCodecFamily(element.Codecs) === 'avc');
                                    // Fire when ANY enhanced variant (HEVC or AV1) is present and we have a decodable (AVC)
                                    // target. Adding av0 here fixes native-AV1 streams that previously never triggered a
                                    // swap and played AV1 straight into the ad-break black screen.
                                    if (AlwaysReloadPlayerOnAd || (decodableResolutionList.length > 0 && streamInfo.ResolutionList.some((element) => { const f = videoCodecFamily(element.Codecs); return f === 'hevc' || f === 'av1'; }) && !SkipPlayerReloadOnHevc)) {
                                        // Replace OR append a STREAM-INF attribute (replace if present, append after a comma if absent).
                                        // Used below to copy AUDIO/VIDEO/SUBTITLES groups from the closest non-HEVC variant onto the
                                        // rewritten HEVC line, matching TTV-AB v6.7.5's parser fix.
                                        const replaceOrAppendStreamInfAttr = (line, key, value) => {
                                            if (typeof value !== 'string' || !value) return line;
                                            const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                                            const next = key + '="' + escaped + '"';
                                            const pattern = new RegExp('(^|,)' + key + '=("[^"]*"|[^,]*)');
                                            return pattern.test(line) ? line.replace(pattern, '$1' + next) : line + ',' + next;
                                        };
                                        if (decodableResolutionList.length > 0) {
                                            for (let i = 0; i < lines.length - 1; i++) {
                                                if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                                                    const resSettings = parseAttributes(lines[i].substring(lines[i].indexOf(':') + 1));
                                                    const codecsKey = 'CODECS';
                                                    const lineFamily = videoCodecFamily(resSettings[codecsKey]);
                                                    if (lineFamily === 'hevc' || lineFamily === 'av1') {
                                                        const oldResolution = resSettings['RESOLUTION'];
                                                        const [targetWidth, targetHeight] = oldResolution.split('x').map(Number);
                                                        const targetArea = targetWidth * targetHeight;
                                                        let newResolutionInfo = null;
                                                        let closestDiff = Infinity;
                                                        for (let j = 0; j < decodableResolutionList.length; j++) {
                                                            const candidate = decodableResolutionList[j];
                                                            const [streamWidth, streamHeight] = candidate.Resolution.split('x').map(Number);
                                                            const diff = Math.abs((streamWidth * streamHeight) - targetArea);
                                                            if (diff < closestDiff) {
                                                                closestDiff = diff;
                                                                newResolutionInfo = candidate;
                                                            }
                                                        }
                                                        console.log('ModifiedM3U8 swap ' + resSettings[codecsKey] + ' to ' + newResolutionInfo.Codecs + ' oldRes:' + oldResolution + ' newRes:' + newResolutionInfo.Resolution);
                                                        lines[i] = lines[i].replace(/CODECS="[^"]+"/, `CODECS="${newResolutionInfo.Codecs}"`);
                                                        // Copy media-group attributes from the closest non-HEVC variant so the
                                                        // rewritten line references audio/video/subtitle tracks the AVC backup
                                                        // actually carries. TTV-AB v6.7.5 parser fix.
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'AUDIO', newResolutionInfo.Audio);
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'VIDEO', newResolutionInfo.Video);
                                                        lines[i] = replaceOrAppendStreamInfAttr(lines[i], 'SUBTITLES', newResolutionInfo.Subtitles);
                                                        lines[i + 1] = newResolutionInfo.Url + ' '.repeat(i + 1);// The stream doesn't load unless each url line is unique
                                                    }
                                                }
                                            }
                                        }
                                        if (decodableResolutionList.length > 0 || AlwaysReloadPlayerOnAd) {
                                            streamInfo.ModifiedM3U8 = lines.join('\n');
                                        }
                                    }
                                }
                                streamInfo.LastSeenAt = Date.now();
                                // Note: do NOT set streamInfo.LastPlayerReload here. It was previously
                                // set unconditionally on new stream session creation, which caused the
                                // first end-of-break reload of every new channel to be blocked by
                                // cooldown — the cooldown check treated the session-creation timestamp
                                // as a recent reload, even though no reload had actually occurred.
                                resolve(new Response(replaceServerTimeInM3u8(streamInfo.IsUsingModifiedM3U8 ? streamInfo.ModifiedM3U8 : streamInfo.EncodingsM3U8, serverTime)));
                            } else {
                                resolve(response);
                            }
                        };
                        realFetch(url, options).then(function(response) {
                            return processAfter(response);
                        })['catch'](function(err) {
                            reject(err);
                        });
                    });
                }
            }
            return realFetch.apply(this, arguments);
        };
    }
    function getServerTimeFromM3u8(encodingsM3u8) {
        if (V2API) {
            const matches = encodingsM3u8.match(/#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="([^"]+)"/);
            return matches && matches.length > 1 ? matches[1] : null;
        }
        const matches = encodingsM3u8.match(/SERVER-TIME="([0-9.]+)"/);
        return matches && matches.length > 1 ? matches[1] : null;
    }
    function replaceServerTimeInM3u8(encodingsM3u8, newServerTime) {
        if (V2API) {
            return newServerTime ? encodingsM3u8.replace(/(#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE=")[^"]+(")/, `$1${newServerTime}$2`) : encodingsM3u8;
        }
        return newServerTime ? encodingsM3u8.replace(/(SERVER-TIME=")[0-9.]+"/, `SERVER-TIME="${newServerTime}"`) : encodingsM3u8;
    }
    // Fork (68.19.2): whether the codec-swap reload was requested less than CodecSwapSettleMs ago (logged once per
    // break). Worker-serialized.
    function isCodecSwapSettling(streamInfo, now) {
        if (!streamInfo.CodecSwapAt || now - streamInfo.CodecSwapAt >= CodecSwapSettleMs) {
            return false;
        }
        if (!streamInfo.LoggedEarlyReloadAfterCodecSwapThisBreak) {
            streamInfo.LoggedEarlyReloadAfterCodecSwapThisBreak = true;
            console.log('[AD DEBUG] Early reload skipped — the player is being reloaded onto the AVC variant list (codec swap ' + ((now - streamInfo.CodecSwapAt) / 1000).toFixed(1) + 's ago); this all-stripped poll is that reload settling, not a freeze');
        }
        return true;
    }
    // Fork (68.19.0, LiveMarkerBreakEnd; ported from ryanbr/TwitchAdSolutions 68.5.76, getDeclaredAdWindow's
    // liveResumeMs and getLiveMarkerAdOver): the playlist's return to live. Twitch marks every content switch
    // with a twitch-stream-source DATERANGE: STREAM-SOURCE="live" starts at the moment the last ad ends. Returns
    // the earliest such start strictly after the last stitched ad's START-DATE (a later ad supersedes an earlier
    // return), or 0. Worker-serialized.
    function getLiveResumeMs(textStr) {
        if (typeof textStr !== 'string') {
            return 0;
        }
        let lastAdStartMs = 0;
        const liveStarts = [];
        for (const line of textStr.split('\n')) {
            if (!line.startsWith('#EXT-X-DATERANGE')) {
                continue;
            }
            const sm = line.match(/START-DATE="([^"]+)"/);
            const startMs = sm ? Date.parse(sm[1]) : NaN;
            if (!Number.isFinite(startMs)) {
                continue;
            }
            if (line.indexOf('CLASS="twitch-stream-source"') !== -1) {
                if (line.indexOf('STREAM-SOURCE="live"') !== -1) {
                    liveStarts.push(startMs);
                }
            } else if (line.indexOf('CLASS="twitch-stitched-ad"') !== -1 && /[,:]DURATION=[0-9.]+/.test(line)) {
                lastAdStartMs = Math.max(lastAdStartMs, startMs);
            }
        }
        let liveResumeMs = 0;
        for (const ls of liveStarts) {
            if (lastAdStartMs > 0 && ls > lastAdStartMs && (liveResumeMs === 0 || ls < liveResumeMs)) {
                liveResumeMs = ls;
            }
        }
        return liveResumeMs;
    }
    // Whether the playlist itself proves its stitched ads are over: marked live after the last ad, with at
    // least minTrailingLive live segments behind the held ad block, so a player handed it starts in live
    // content. Twitch keeps the held block's markers in the window for ~15 polls (20-30s) after that.
    function getLiveMarkerAdOver(textStr, minTrailingLive) {
        const liveResumeMs = getLiveResumeMs(textStr);
        let trailingLive = 0;
        if (liveResumeMs > 0) {
            const lines = textStr.split('\n');
            for (let i = lines.length - 1; i >= 0; i--) {
                if (!lines[i].startsWith('#EXTINF')) {
                    continue;
                }
                if (!lines[i].includes(',live')) {
                    break;
                }
                trailingLive++;
            }
        }
        return { over: liveResumeMs > 0 && trailingLive >= minTrailingLive, trailingLive: trailingLive };
    }
    // URLs of every segment not titled live (the held ad block), so the fetch hook answers them with a blank segment
    function getHeldAdSegmentUrls(textStr) {
        const lines = textStr.split('\n');
        const urls = [];
        for (let i = 0; i < lines.length - 1; i++) {
            if (lines[i].startsWith('#EXTINF') && !lines[i].includes(',live')) {
                urls.push(lines[i + 1].trim());
            }
        }
        return urls;
    }
    // Fork (68.20.1, from ryanbr 68.5.118): a backup playlist counts as ad-free once Twitch's live marker follows its last
    // ad and BackupLiveMarkerMinLive live segments follow the held ad block; the leftover ad segments get a blank segment when it is served
    function backupPlaylistHasAds(textStr) {
        if (!hasAdTags(textStr)) {
            return false;
        }
        return !(LiveMarkerBreakEnd && SimulatedAdsDepth === 0 && getLiveMarkerAdOver(textStr, BackupLiveMarkerMinLive).over);
    }
    function hasAdTags(textStr) {
        return AdSignifiers.some((s) => s && textStr.includes(s));
    }
    // Spoof ad completion to Twitch's GQL endpoint when an ad break is detected.
    // Twitch's player would normally fire video_ad_impression / video_ad_quartile_complete
    // / video_ad_pod_complete beacons as the ad plays. With ad-blocking, those beacons
    // never fire. Spoofing them mimics the "ad played normally" signal, potentially
    // reducing detection escalation. RADS-token extracted from the stitched-ad DATERANGE
    // line. Failures swallowed — never block normal ad-block flow.
    function notifyAdComplete(textStr, streamInfo) {
        try {
            // Each ad in a pod has its OWN #EXT-X-DATERANGE:ID="stitched-ad-..." line
            // with its own RADS-token, ad-id, creative-id, line-item-id, position, etc.
            // Twitch reveals each ad's DATERANGE only when that ad starts playing, so a
            // 6-ad pod surfaces ONE ad per m3u8 poll across the break. This function is
            // called on every ad-laden poll; streamInfo.SpoofedAdIds dedups across polls
            // so each ad is spoofed exactly once as it appears (full N/N pod coverage).
            const matches = [...textStr.matchAll(/#EXT-X-DATERANGE:(ID="stitched-ad-[^\n]+)\n/g)];
            if (matches.length === 0) {
                if (!notifyAdComplete.loggedNoMatch) {
                    notifyAdComplete.loggedNoMatch = true;
                    const dateRangeLine = textStr.match(/#EXT-X-DATERANGE:[^\n]{0,200}/);
                    console.log('[AD DEBUG] notifyAdComplete: no stitched-ad DATERANGE match. Sample DATERANGE: ' + (dateRangeLine ? dateRangeLine[0] : 'none found'));
                }
                return;
            }
            const spoofedSet = (streamInfo && streamInfo.SpoofedAdIds) || null;
            // True pod size from the m3u8 attribute (present on each DATERANGE); fall
            // back to visible-match count if absent. Keeps total_ads consistent across
            // all ads in the pod even though they surface one poll at a time.
            const podLenMatch = textStr.match(/X-TV-TWITCH-AD-POD-LENGTH="(\d+)"/);
            const podLength = podLenMatch ? parseInt(podLenMatch[1], 10) : matches.length;
            // Hot-path early-out: notifyAdComplete now runs every ad-laden poll, and a
            // long multi-ad break has hundreds of polls AFTER the whole pod is already
            // spoofed. Once the dedup set covers the pod, every remaining poll is pure
            // waste — bail before the per-match parseAttributes loop. (size at entry is
            // before this poll's additions, so the poll that completes the pod still
            // runs and attaches pod_complete; only subsequent polls short-circuit.)
            if (spoofedSet && spoofedSet.size >= podLength) {
                return;
            }
            let newSpoofed = 0;
            let firstRollType = '';
            let podCompleteSent = false;
            for (let i = 0; i < matches.length; i++) {
                // Cheap ID pre-extract for the dedup check — the DATERANGE capture
                // always starts with ID="stitched-ad-<UUID>". Checking the dedup set
                // before the full parseAttributes() avoids re-parsing every already-
                // spoofed ad's attribute string on each poll during the spoofing phase.
                const idMatch = matches[i][1].match(/^ID="([^"]+)"/);
                const stitchedAdId = idMatch ? idMatch[1] : '';
                // Multi-poll dedup: skip ads already spoofed earlier this break.
                if (spoofedSet && stitchedAdId && spoofedSet.has(stitchedAdId)) {
                    continue;
                }
                const attr = parseAttributes(matches[i][1]);
                const radToken = attr['X-TV-TWITCH-AD-RADS-TOKEN'];
                if (!radToken) {
                    if (i === 0 && !notifyAdComplete.loggedNoToken) {
                        notifyAdComplete.loggedNoToken = true;
                        console.log('[AD DEBUG] notifyAdComplete: matched DATERANGE but no RADS token. Attributes: ' + Object.keys(attr).join(', '));
                    }
                    continue;
                }
                const rollType = (attr['X-TV-TWITCH-AD-ROLL-TYPE'] || '').toLowerCase();
                if (!firstRollType) firstRollType = rollType;
                // Prefer m3u8's explicit pod-position when present (e.g. X-TV-TWITCH-AD-POD-POSITION="2");
                // fall back to iteration index for older formats.
                const adPosition = parseInt(attr['X-TV-TWITCH-AD-POD-POSITION'] || String(i), 10);
                // Payload internally consistent with the events we claim happened. Sending
                // quartile_complete{4} + pod_complete = "watched 100% of the ad to completion."
                // Pairing that with mute=true / volume=0 / visible=false / duration=0 is the
                // obvious cross-validation flag if Twitch ever audits. Mirror a normal-viewer
                // state: audio on, visible, full duration. Duration comes from the m3u8
                // attribute when present (fallback 0 keeps the previous behavior if missing).
                const adDuration = parseInt(attr['X-TV-TWITCH-AD-DURATION'] || '0', 10) || 0;
                const payload = {
                    stitched: true,
                    ad_id: stitchedAdId,
                    roll_type: rollType,
                    creative_id: attr['X-TV-TWITCH-AD-CREATIVE-ID'] || '',
                    order_id: attr['X-TV-TWITCH-AD-ORDER-ID'] || '',
                    line_item_id: attr['X-TV-TWITCH-AD-LINE-ITEM-ID'] || '',
                    player_mute: false,
                    player_volume: 1.0,
                    visible: true,
                    duration: adDuration,
                    ad_position: adPosition,
                    total_ads: podLength
                };
                // Batch all 6 events for this ad into one GQL POST. Twitch's endpoint
                // supports JSON-array batched operations natively. Reduces request count
                // 6× and avoids the bot-like fingerprint of firing 6 separate requests
                // in rapid succession.
                const makePacket = (event, extra) => ({
                    operationName: 'ClientSideAdEventHandling_RecordAdEvent',
                    variables: { input: { eventName: event, eventPayload: JSON.stringify({ ...payload, ...extra }), radToken } },
                    extensions: { persistedQuery: { version: 1, sha256Hash: '7e6c69e6eb59f8ccb97ab73686f3d8b7d85a72a0298745ccd8bfc68e4054ca5b' } }
                });
                // Mark this ad spoofed BEFORE building the batch so the pod-complete
                // size check below reflects it.
                if (spoofedSet && stitchedAdId) spoofedSet.add(stitchedAdId);
                const batch = [
                    makePacket('video_ad_impression'),
                    makePacket('video_ad_quartile_complete', { quartile: 1 }),
                    makePacket('video_ad_quartile_complete', { quartile: 2 }),
                    makePacket('video_ad_quartile_complete', { quartile: 3 }),
                    makePacket('video_ad_quartile_complete', { quartile: 4 }),
                ];
                // pod_complete fires ONCE per pod — not per ad. A real player sends a
                // single pod_complete after the whole pod finishes; emitting it on every
                // ad (6× for a 6-ad pod) is itself a fingerprint. Attach it to the ad
                // that brings the dedup set up to the true pod size (the last ad). If
                // the pod never fully surfaces (some DATERANGEs missed / break ended
                // early) pod_complete is correctly never sent — a real player wouldn't
                // claim pod completion it didn't reach either. Defensive fallback (no
                // dedup set): keep per-ad pod_complete so the signal isn't lost.
                if (!spoofedSet || spoofedSet.size === podLength) {
                    batch.push(makePacket('video_ad_pod_complete'));
                    podCompleteSent = true;
                }
                // Surveil GQL response status — distinguishes "spoof fired, accepted" from
                // "spoof fired, Twitch rejected" (400/403/429/5xx). The .catch only fires for
                // network errors / timeouts; non-200 status resolves normally. Without this,
                // detection escalation (Twitch starts rejecting spoof beacons) would be a
                // silent failure mode invisible in field logs. Once-per-session guard prevents
                // spam if rate-limit kicks in across consecutive breaks.
                gqlRequest(batch).then(response => {
                    if (response && response.status !== 200 && !notifyAdComplete.loggedBadStatus) {
                        notifyAdComplete.loggedBadStatus = true;
                        console.log('[AD DEBUG] notifyAdComplete: GQL response status ' + response.status + ' — spoof may be rejected/rate-limited');
                    }
                }).catch(() => {});
                newSpoofed++;
            }
            if (newSpoofed > 0) {
                const total = spoofedSet ? spoofedSet.size : newSpoofed;
                // src= which stream the spoofed DATERANGEs came from (primary vs a
                // committed backup player-type) — surfaces the stream-swap ad-ID
                // mixing limitation: a pod that spoofs across primary+backup shows
                // src changing mid-pod. pod-complete= whether this poll attached the
                // single video_ad_pod_complete (lets you confirm pod completion
                // explicitly instead of inferring it from the total/POD ratio).
                const src = (streamInfo && streamInfo.ActiveBackupPlayerType) || 'primary';
                console.log('[AD DEBUG] Spoofed ad completion for ' + newSpoofed + ' new ad(s) (' + total + '/' + podLength + ' pod) — roll: ' + firstRollType + ', src: ' + src + ', pod-complete: ' + (podCompleteSent ? 'yes' : 'no'));
            }
        } catch (err) {
            console.log('[AD DEBUG] Ad completion spoof failed: ' + err.message);
        }
    }
    function getMatchedAdSignifiers(textStr) {
        return AdSignifiers.filter((s) => textStr.includes(s));
    }
    // Remove ad segments from an m3u8 playlist and cache their URLs for replacement
    function stripAdSegments(textStr, stripAllSegments, streamInfo) {
        let hasStrippedAdSegments = false;
        let inCueOut = false;
        const liveSegments = [];
        const lines = textStr.split(/\r?\n/);
        const newAdUrl = 'https://twitch.tv';
        // Log ad tracking attribute names once per stream (helps identify new beacons)
        if (!streamInfo.HasLoggedAdAttributes) {
            const adAttrs = textStr.match(/X-TV-TWITCH-AD[A-Z-]*(?==")/g);
            if (adAttrs && adAttrs.length > 0) {
                streamInfo.HasLoggedAdAttributes = true;
                console.log('[AD DEBUG] Ad tracking attributes seen: ' + [...new Set(adAttrs)].join(', '));
            }
        }
        // Log potential ad markers that aren't in AdSignifiers (candidates for future inclusion)
        if (!streamInfo.HasLoggedUnknownSignifiers) {
            const candidates = new Set();
            let sm;
            const classRe = /EXT-X-DATERANGE:[^\n]*CLASS="(twitch-[^"]+)"/g;
            while ((sm = classRe.exec(textStr)) !== null) {
                candidates.add('EXT-X-DATERANGE:CLASS="' + sm[1] + '"');
            }
            const tagRe = /(SCTE35-[A-Z-]+|EXT-X-CUE-[A-Z-]+)/g;
            while ((sm = tagRe.exec(textStr)) !== null) {
                candidates.add(sm[1]);
            }
            // Substring check (not exact): a candidate is "known" if any AdSignifier
            // appears within it. This handles prefix signifiers like 'twitch-stitched'
            // covering 'EXT-X-DATERANGE:CLASS="twitch-stitched-ad"' etc.
            const unknown = [...candidates].filter(c =>
                !AdSignifiers.some(s => s && c.includes(s)) &&
                !KnownNonAdSignifiers.some(s => s && c.includes(s))
            );
            if (unknown.length > 0) {
                streamInfo.HasLoggedUnknownSignifiers = true;
                console.log('[AD DEBUG] Potential ad markers seen but not in AdSignifiers: ' + unknown.join(', ') + ' (candidates for future inclusion)');
            }
        }
        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            // Track SCTE-35 CUE-OUT/CUE-IN ad boundaries
            if (line.includes('EXT-X-CUE-OUT')) {
                if (!inCueOut) {
                    console.log('[AD DEBUG] SCTE-35 CUE-OUT — ad boundary entered');
                }
                inCueOut = true;
            } else if (line.includes('EXT-X-CUE-IN')) {
                if (inCueOut) {
                    console.log('[AD DEBUG] SCTE-35 CUE-IN — ad boundary exited');
                }
                inCueOut = false;
            }
            // Remove tracking urls which appear in the overlay UI
            lines[i] = line.replaceAll(TwitchAdUrlRewriteRegex, `$1${newAdUrl}$2`);
            const isLiveSegment = line.includes(',live');
            if (i < lines.length - 1 && line.startsWith('#EXTINF') && (!isLiveSegment || stripAllSegments || AllSegmentsAreAdSegments || inCueOut)) {
                const segmentUrl = lines[i + 1];
                if (!AdSegmentCache.has(segmentUrl)) {
                    streamInfo.NumStrippedAdSegments++;
                }
                AdSegmentCache.set(segmentUrl, Date.now());
                hasStrippedAdSegments = true;
            } else if (i < lines.length - 1 && line.startsWith('#EXTINF') && AdSegmentURLPatterns.some((p) => lines[i + 1].includes(p))) {
                console.log('[AD DEBUG] Ad segment detected via URL pattern: ' + lines[i + 1]);
                AdSegmentCache.set(lines[i + 1], Date.now());
                hasStrippedAdSegments = true;
                streamInfo.NumStrippedAdSegments++;
            } else if (i < lines.length - 1 && line.startsWith('#EXTINF') && isLiveSegment) {
                liveSegments.push({ extinf: line, url: lines[i + 1] });
            } else if (line.startsWith('#EXT-X-PART:')) {
                // LL-HLS part: URI is inline as an attribute. Strip if it matches a known
                // ad URL (already in cache from a parallel EXTINF strip, or matches a URL pattern).
                // Without this, the player may use the parts path to fetch ad media via low-latency.
                const partUriMatch = line.match(UriAttributeRegex);
                const partUri = partUriMatch ? partUriMatch[1] : '';
                if (partUri && (AdSegmentCache.has(partUri) || AdSegmentURLPatterns.some((p) => partUri.includes(p)))) {
                    AdSegmentCache.set(partUri, Date.now());
                    lines[i] = '';
                    hasStrippedAdSegments = true;
                }
            } else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:') || line.startsWith('#EXT-X-PRELOAD-HINT:')) {
                // LL-HLS prefetch/preload hints can point at upcoming ad segments before any
                // EXTINF line or ad signifier has materialized in the playlist. If we only
                // strip prefetch hints AFTER hasStrippedAdSegments is set, the first poll of
                // an ad break can leak a prefetch hint pointing at an ad URL — the player
                // then pre-fetches ad media via the LL-HLS path before our usual strip catches
                // up, producing an ad flash. Detect the ad URL here so hasStrippedAdSegments
                // flips on the first poll and the post-loop unconditional prefetch strip fires.
                // Ported from TTV-AB 52b41b4.
                // Format: '#EXT-X-TWITCH-PREFETCH:https://url/here.ts' (raw URL after the colon)
                //     or: '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="url"' (URI attribute)
                let hintUrl = '';
                if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                    hintUrl = line.substring('#EXT-X-TWITCH-PREFETCH:'.length).trim();
                } else {
                    const hintMatch = line.match(/URI="([^"]+)"/);
                    hintUrl = hintMatch ? hintMatch[1] : '';
                }
                if (hintUrl && (AdSegmentCache.has(hintUrl) || AdSegmentURLPatterns.some((p) => hintUrl.includes(p)))) {
                    AdSegmentCache.set(hintUrl, Date.now());
                    hasStrippedAdSegments = true;
                }
            }
        }
        // Moved out of the per-line loop: a per-line scan for any signifier is
        // semantically equivalent to a single full-text scan, since the check has
        // no line-level state — it just flips hasStrippedAdSegments = true on first
        // match. One scan instead of N_lines * N_signifiers scans (~100x fewer
        // includes() calls on a typical 100-line m3u8).
        if (!hasStrippedAdSegments && hasAdTags(textStr)) {
            hasStrippedAdSegments = true;
        }
        if (hasStrippedAdSegments) {
            for (let i = 0; i < lines.length; i++) {
                // No low latency during ads (otherwise it's possible for the player to prefetch and display ad segments)
                if (lines[i].startsWith('#EXT-X-TWITCH-PREFETCH:') || lines[i].startsWith('#EXT-X-PRELOAD-HINT:')) {
                    lines[i] = '';
                }
            }
        } else {
            streamInfo.NumStrippedAdSegments = 0;
        }
        // Cache live segments for recovery (plus the MEDIA-SEQUENCE of the oldest cached segment,
        // so the player accepts injected recovery segments as the correct position in the stream)
        if (liveSegments.length > 0) {
            streamInfo.RecoverySegments = liveSegments.slice(-6);
            streamInfo.RecoverySegmentsAt = Date.now();
            const seq = parseInt((textStr.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
            if (!isNaN(seq)) {
                streamInfo.RecoveryStartSeq = seq + Math.max(0, liveSegments.length - streamInfo.RecoverySegments.length);
            }
        }
        // If all segments were stripped, try to prevent black screen via recovery content.
        // Prefer the full-playlist snapshot from a recent non-ad poll (mirrors TTV-AB
        // LastCleanNativeM3U8 approach) — gives the player 4-6 live segments worth of
        // content vs the thin per-segment recovery cache. Falls back to the per-segment
        // cache if the snapshot is stale or missing.
        if (hasStrippedAdSegments && liveSegments.length === 0) {
            streamInfo.ConsecutiveAllStrippedPolls = (streamInfo.ConsecutiveAllStrippedPolls || 0) + 1;
            streamInfo.TotalAllStrippedPolls = (streamInfo.TotalAllStrippedPolls || 0) + 1;
            if (!streamInfo.FreezeStartedAt) streamInfo.FreezeStartedAt = Date.now();
            // Primary: fresh full-playlist snapshot (< 1.5s old, must not itself contain ad markers)
            const snapshotAge = streamInfo.LastCleanNativePlaylistAt ? (Date.now() - streamInfo.LastCleanNativePlaylistAt) : Infinity;
            // Post-ad re-entry guard (mirrors TTV-AB v9.1.3): on a consecutive break that re-enters
            // within the 8s post-ad reload window, the snapshot can straddle the end-of-break reload
            // boundary and replay stale content from the previous cycle. Skip it and fall through to
            // the per-segment recovery cache, which is rebuilt from the current break's polls.
            const recentReloadReentry = streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < 8000;
            if (streamInfo.LastCleanNativeM3U8 && snapshotAge <= 1500 && !recentReloadReentry && !hasAdTags(streamInfo.LastCleanNativeM3U8)) {
                console.log('[AD DEBUG] All segments stripped — reusing last clean native playlist (' + snapshotAge + 'ms old)');
                streamInfo.IsStrippingAdSegments = hasStrippedAdSegments;
                return streamInfo.LastCleanNativeM3U8;
            }
            // Fork: never replay stale recovery segments. The cache is only refilled while a break still has live
            // segments. Field log (v110): in a break where every source carried ads, the segments replayed here had
            // been cached 4.7 h earlier in a previous break; the player got HTTP 403 for each of them, showed Error
            // #2000, and the error-recovery reloads got the same dead segments again.
            const recoveryAgeMs = Date.now() - (streamInfo.RecoverySegmentsAt || 0);
            if (streamInfo.RecoverySegments && streamInfo.RecoverySegments.length > 0 && recoveryAgeMs > RecoverySegmentsMaxAgeMs) {
                console.log('[AD DEBUG] Recovery segments are ' + Math.round(recoveryAgeMs / 1000) + 's old — not replaying them (segments that old fail to load)');
                streamInfo.RecoverySegments = [];
                streamInfo.RecoveryStartSeq = undefined;
            }
            // Fork (68.18.0): while every backup type carries ads, the next live segment is minutes away, so the
            // cached seconds would loop with sound for up to RecoverySegmentsMaxAgeMs (field logs, v120: 3 segments
            // replayed 19 times). The picture holds instead, and the banner says why.
            if (streamInfo.AllBackupsAdLaden && streamInfo.RecoverySegments && streamInfo.RecoverySegments.length > 0) {
                if (!streamInfo.LoggedNoRecoveryReplayThisBreak) {
                    streamInfo.LoggedNoRecoveryReplayThisBreak = true;
                    console.log('[AD DEBUG] Not replaying recovery segments — every backup type carries ads, the same seconds would loop; the picture holds until a clean backup or the end of the break');
                }
                streamInfo.RecoverySegments = [];
                streamInfo.RecoveryStartSeq = undefined;
            }
            // Fallback: per-segment recovery cache (existing behavior)
            if (streamInfo.RecoverySegments && streamInfo.RecoverySegments.length > 0) {
                console.log('[AD DEBUG] All segments stripped — restoring ' + streamInfo.RecoverySegments.length + ' recovery segments');
                if (streamInfo.RecoveryStartSeq !== undefined) {
                    for (let j = 0; j < lines.length; j++) {
                        if (lines[j].startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                            lines[j] = '#EXT-X-MEDIA-SEQUENCE:' + streamInfo.RecoveryStartSeq;
                            break;
                        }
                    }
                }
                for (let j = 0; j < streamInfo.RecoverySegments.length; j++) {
                    lines.push(streamInfo.RecoverySegments[j].extinf);
                    lines.push(streamInfo.RecoverySegments[j].url);
                }
            }
        } else if (liveSegments.length > 0) {
            // Reset freeze counter when live segments are available
            streamInfo.ConsecutiveAllStrippedPolls = 0;
        }
        streamInfo.IsStrippingAdSegments = hasStrippedAdSegments;
        const now = Date.now();
        // Throttle cache prune to once per 60s. The 120s TTL gives plenty of headroom
        // and scanning the full cache on every m3u8 poll adds up during heavy ad break
        // sequences (LL-HLS can poll multiple times per second). Ported from TTV-AB.
        if (!streamInfo.LastAdCachePruneAt || now - streamInfo.LastAdCachePruneAt > 60000) {
            streamInfo.LastAdCachePruneAt = now;
            AdSegmentCache.forEach((value, key, map) => {
                if (value < now - 120000) {
                    map.delete(key);
                }
            });
            // Bound the cache to prevent unbounded growth on long sessions. Each entry is
            // a URL string + Date.now() timestamp (~200-300 bytes); over a multi-hour session
            // with frequent ad breaks, the Map can reach MB-scale. When size > 1000, evict
            // the oldest 200 entries (Map iteration order is insertion order, so FIFO).
            // Old ad URLs are unlikely to be requested again; if they are, they'll be
            // re-cached via the strip path normally.
            if (AdSegmentCache.size > 1000) {
                let evicted = 0;
                for (const url of AdSegmentCache.keys()) {
                    AdSegmentCache.delete(url);
                    if (++evicted >= 200) break;
                }
                if (!streamInfo.LoggedAdCacheSize1k) {
                    streamInfo.LoggedAdCacheSize1k = true;
                    console.log('[AD DEBUG] AdSegmentCache exceeded 1000 entries — evicted oldest ' + evicted + ' (now ' + AdSegmentCache.size + ')');
                }
            }
        }
        return lines.join('\n');
    }
    // AlignBackupSequence helpers (worker-serialized; no outer-scope references). The offset maps the
    // backup playlist's media-sequence numbers onto the native numbering: (native last seq - backup
    // last seq) minus the PROGRAM-DATE-TIME difference of the newest segments in whole segments,
    // rounded down so the first new backup segment overlaps the native buffer instead of leaving a gap.
    // Returns 0 when either playlist lacks a sequence or a PDT. Fork (68.20.3): nearest = true rounds to the
    // nearest segment instead (the return from a backup, alignReturnFromBackup), and the segment length is the
    // longest #EXTINF: every ad ends on a short segment (0.2-1.2s), which at the front of a playlist was taken
    // as the length of every segment.
    function getBackupSequenceOffset(nativeM3u8, backupM3u8, nearest) {
        const seqInfo = (m3u8) => {
            const first = parseInt((m3u8.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
            const count = (m3u8.match(/#EXTINF/g) || []).length;
            const pdts = m3u8.match(/#EXT-X-PROGRAM-DATE-TIME:[^\n]+/g);
            const segDur = Math.max(0, ...(m3u8.match(/#EXTINF:[\d.]+/g) || []).map((tag) => parseFloat(tag.substring(8)) || 0));
            return {
                first: first,
                last: first + count - 1,
                newest: pdts ? Date.parse(pdts[pdts.length - 1].substring(25)) : NaN,
                segDur: segDur > 0 ? segDur : 2
            };
        };
        const nativeInfo = seqInfo(nativeM3u8);
        const backupInfo = seqInfo(backupM3u8);
        if (isNaN(nativeInfo.last) || isNaN(backupInfo.last) || isNaN(nativeInfo.newest) || isNaN(backupInfo.newest)) {
            return { offset: 0, nativeInfo: nativeInfo, backupInfo: backupInfo };
        }
        const steps = (nativeInfo.newest - backupInfo.newest) / 1000 / backupInfo.segDur;
        const offset = (nativeInfo.last - backupInfo.last) - (nearest ? Math.round(steps) : Math.floor(steps));
        return { offset: offset, nativeInfo: nativeInfo, backupInfo: backupInfo };
    }
    // Fork (68.20.3, AlignBackupSequence): the return from a backup to the main stream (worker-serialized).
    // The backup was renumbered onto the main stream's numbering at the switch, matched by PROGRAM-DATE-TIME.
    // The main stream numbers its ad segments too, and every ad ends on a short segment, so after the ad its
    // live video is numbered ceil(ad segments - ad seconds / 2) higher than the same video on the backup
    // (rule: ryanbr/TwitchAdSolutions CLAUDE.md; fixture midroll-pageopen2: 32 segments for 60.5s, live at 32
    // where the backup has it at about 30). The player takes the numbers after the last backup segment it got
    // as new video and plays those seconds again (field log v127: 1-3s twice at the end of a preroll). So the
    // first main playlist after a backup is renumbered onto the numbering the player got last, matched by
    // PROGRAM-DATE-TIME to the nearest segment, and processM3U8 applies the sum (ReturnSequenceOffset) to every
    // main playlist until the player is reloaded.
    function alignReturnFromBackup(textStr, streamInfo) {
        const served = streamInfo.LastServedBackupM3U8;
        if (!served) {
            return textStr;
        }
        streamInfo.LastServedBackupM3U8 = null;
        if (!AlignBackupSequence) {
            return textStr;
        }
        const alignment = getBackupSequenceOffset(served, textStr, true);
        const offset = alignment.offset;
        const servedInfo = alignment.nativeInfo;
        const mainInfo = alignment.backupInfo;
        if (isNaN(servedInfo.newest) || isNaN(mainInfo.newest) || isNaN(servedInfo.last) || isNaN(mainInfo.last)) {
            return textStr;
        }
        streamInfo.ReturnSequenceOffset += offset;
        const fmt = (ms) => new Date(ms).toISOString().substring(11, 23);
        console.log('[AD DEBUG] Back on the main stream after the ' + streamInfo.LastServedBackupType + ' backup — player got up to segment ' + servedInfo.last + ' (' + fmt(servedInfo.newest) + '), main has ' +
            mainInfo.last + ' (' + fmt(mainInfo.newest) + ')' + (offset !== 0 ? ': renumbering main by ' + (offset > 0 ? '+' : '') + offset + ' so the player does not replay or skip video' : ': numbering lines up'));
        return shiftMediaSequence(textStr, offset);
    }
    // Shifts #EXT-X-MEDIA-SEQUENCE and Twitch's #EXT-X-TWITCH-LIVE-SEQUENCE by offset (worker-serialized).
    // Sequence numbers must not go below 0 (HLS: decimal-integer). At a preroll the native playlist is
    // numbered from 0 with 3 segments while the backup carries 14 (field: backup 13..26 vs native 0..2,
    // offset -24), so a plain shift numbered the backup -11..2. The oldest segments that would land
    // below 0 are dropped instead, which leaves exactly the segments that line up with native (0..2).
    // At least one segment is always kept; a dropped #EXT-X-DISCONTINUITY is counted into
    // #EXT-X-DISCONTINUITY-SEQUENCE as the spec requires.
    function shiftMediaSequence(m3u8, offset) {
        if (!offset) {
            return m3u8;
        }
        const first = parseInt((m3u8.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
        let drop = 0;
        if (!isNaN(first) && first + offset < 0) {
            const segCount = (m3u8.match(/#EXTINF/g) || []).length;
            drop = Math.min(-(first + offset), Math.max(segCount - 1, 0));
        }
        let droppedDiscontinuities = 0;
        if (drop > 0) {
            let remaining = drop;
            const kept = [];
            for (const line of m3u8.split('\n')) {
                if (remaining > 0) {
                    const tag = line.trim();
                    if (tag.startsWith('#EXTINF') || tag.startsWith('#EXT-X-PROGRAM-DATE-TIME') || tag.startsWith('#EXT-X-BYTERANGE')) {
                        continue;
                    }
                    if (tag === '#EXT-X-DISCONTINUITY') {
                        droppedDiscontinuities++;
                        continue;
                    }
                    if (tag && !tag.startsWith('#')) {
                        remaining--;
                        continue;
                    }
                }
                kept.push(line);
            }
            m3u8 = kept.join('\n');
        }
        const renumber = (seq) => Math.max(parseInt(seq) + offset + drop, 0);
        m3u8 = m3u8.replace(/#EXT-X-MEDIA-SEQUENCE:(\d+)/, (match, seq) => '#EXT-X-MEDIA-SEQUENCE:' + renumber(seq))
            .replace(/#EXT-X-TWITCH-LIVE-SEQUENCE:(\d+)/, (match, seq) => '#EXT-X-TWITCH-LIVE-SEQUENCE:' + renumber(seq));
        if (droppedDiscontinuities > 0) {
            if (/#EXT-X-DISCONTINUITY-SEQUENCE:\d+/.test(m3u8)) {
                m3u8 = m3u8.replace(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/, (match, seq) => '#EXT-X-DISCONTINUITY-SEQUENCE:' + (parseInt(seq) + droppedDiscontinuities));
            } else {
                m3u8 = m3u8.replace(/(#EXT-X-MEDIA-SEQUENCE:\d+)/, '$1\n#EXT-X-DISCONTINUITY-SEQUENCE:' + droppedDiscontinuities);
            }
        }
        return m3u8;
    }
    // Diagnostic for the one silent path in processM3U8: a live media playlist whose URL is not in
    // StreamInfosByUrl passes through untouched, ad segments included. That happens when the player
    // got its variant URLs from a master playlist vaft never parsed (usher URL not matched, or the
    // master fetched outside the hooked worker). Returns a log line or null: the first sighting of
    // each URL (max 5 URLs per worker), then at most every 30s per URL while it carries ad markers.
    // Replay (VOD) playlists are ignored (isReplayPlaylist). Worker-serialized.
    function noteUntrackedPlaylist(url, textStr, now) {
        if (!textStr || !textStr.includes('#EXTINF')) return null;
        if (isReplayPlaylist(url, textStr)) return null;
        const described = describeRequestUrl(url) || 'unparsable URL';
        const signifiers = AdSignifiers.filter((s) => s && textStr.includes(s));
        let entry = UntrackedPlaylists[described];
        if (!entry) {
            if (Object.keys(UntrackedPlaylists).length >= 5) {
                if (signifiers.length === 0) return null;
                // Over the URL cap, still report ads, but only once per 30s across all URLs
                entry = UntrackedPlaylists['*'] || (UntrackedPlaylists['*'] = { firstAt: now, lastAdLogAt: 0 });
            } else {
                UntrackedPlaylists[described] = { firstAt: now, lastAdLogAt: signifiers.length ? now : 0 };
                return '[AD DEBUG] Untracked media playlist — ' + described + ' is not from a master playlist vaft parsed, passed through unfiltered | ad markers: ' +
                    (signifiers.length ? signifiers.join(', ') + ' (ADS NOT BLOCKED)' : 'none') + ' | tracked variant URLs: ' + Object.keys(StreamInfosByUrl).length;
            }
        }
        if (signifiers.length === 0 || now - entry.lastAdLogAt < 30000) return null;
        entry.lastAdLogAt = now;
        return '[AD DEBUG] Untracked media playlist carries ads (NOT BLOCKED) — ' + described + ' | ad markers: ' + signifiers.join(', ');
    }
    // Safety net for an untracked live playlist that carries ad markers (processM3U8 passes it through
    // unfiltered, so the ad plays): ask for one player reload. The reload requests the master playlist
    // again through hookWorkerFetch, which registers the stream, and ad blocking applies from then on.
    // Limits: one reload per 30s and two per 10 minutes; after that one "giving up" line per 10 minutes.
    // Returns null (nothing to do) or { reload, log }. Opt-out: twitchAdSolutions_untrackedReload=false.
    // Worker-serialized.
    function planUntrackedAdReload(url, textStr, now) {
        if (!UntrackedReload || !textStr || !textStr.includes('#EXTINF')) return null;
        if (isReplayPlaylist(url, textStr)) return null;
        if (!AdSignifiers.some((s) => s && textStr.includes(s))) return null;
        while (UntrackedAdReloads.length > 0 && now - UntrackedAdReloads[0] > 600000) {
            UntrackedAdReloads.shift();
        }
        if (UntrackedAdReloads.length > 0 && now - UntrackedAdReloads[UntrackedAdReloads.length - 1] < 30000) return null;
        if (UntrackedAdReloads.length >= 2) {
            if (now - UntrackedAdReloadGaveUpAt < 600000) return null;
            UntrackedAdReloadGaveUpAt = now;
            return { reload: false, log: '[AD DEBUG] Untracked playlist still carries ads after 2 player reloads in 10 minutes — giving up for now, ads are NOT blocked. Refresh the tab (F5) and report this log' };
        }
        UntrackedAdReloads.push(now);
        return { reload: true, log: '[AD DEBUG] Untracked playlist carries ads — reloading the player so the stream is registered again (' + UntrackedAdReloads.length + '/2 in 10 minutes). Opt-out: twitchAdSolutions_untrackedReload=false' };
    }
    // A replay (VOD) media playlist: an ended or VOD-typed playlist, or (68.22.0, field report #65) one under a /vod/ path.
    // Replay playlists of a stream that is still live carry neither tag, and the field logs of #65 show stitched-ad markers in
    // one (signed in); vaft never tracks a replay (hookWorkerFetch only parses /channel/hls/ masters), so the
    // untracked-playlist reload restarted the replay without blocking anything. Replay ads are client-side
    // (shouldBlockVodAdRequest). Worker-serialized.
    function isReplayPlaylist(url, textStr) {
        if (textStr.includes('#EXT-X-ENDLIST') || textStr.includes('#EXT-X-PLAYLIST-TYPE:VOD')) return true;
        try {
            return /\/vod\//.test(new URL(url).pathname);
        } catch {
            return false;
        }
    }
    // Ad watchdog: host + path of a request URL, without query/fragment (tokens live there), path cut to
    // 60 chars (segment paths are long opaque tokens). null for anything that is not an absolute URL.
    // Worker-serialized; also used on the main thread.
    function describeRequestUrl(url) {
        try {
            const parsed = new URL(url);
            if (!/^https?:$/.test(parsed.protocol)) return null;
            const p = parsed.pathname.length > 60 ? parsed.pathname.slice(0, 60) + '…' : parsed.pathname;
            return parsed.host + p;
        } catch {
            return null;
        }
    }
    // Find the closest matching stream URL for a given resolution from a master m3u8
    // Video codec family from an m3u8 CODECS attribute. Returns 'unknown' for a missing or
    // unrecognised attribute rather than throwing — a variant without CODECS used to blow up
    // the raw .startsWith() checks below and hang the master-playlist fetch. Ported from
    // testing v674. Serialized into the worker blob — must not reference outer-scope variables.
    function videoCodecFamily(codecs) {
        if (!codecs) return 'unknown';
        // Scan every comma-separated entry rather than assuming the video codec is listed
        // first — an audio-first CODECS value would otherwise silently classify 'unknown'.
        const parts = String(codecs).toLowerCase().split(',');
        for (let i = 0; i < parts.length; i++) {
            const c = parts[i].trim();
            if (c.startsWith('avc')) return 'avc';
            if (c.startsWith('hev') || c.startsWith('hvc')) return 'hevc';
            if (c.startsWith('av0')) return 'av1';
        }
        return 'unknown';
    }
    // Fork: sameCodecOnly (platform-suffixed backups such as site-PS4, whose master comes from another platform):
    // skip variants of a known different codec family (an HEVC rendition fed to an AVC player is Error #4000) and
    // match the VIDEO group name ("chunked" = Source, however it is labelled) before the closest area. Falls back
    // to the unfiltered choice when nothing of the same family exists. Other callers are unchanged.
    function getStreamUrlForResolution(encodingsM3u8, resolutionInfo, sameCodecOnly) {
        const targetFamily = sameCodecOnly ? videoCodecFamily(resolutionInfo.Codecs) : 'unknown';
        let videoNameUrl = null;
        const encodingsLines = encodingsM3u8.split(/\r?\n/);
        const [targetWidth, targetHeight] = resolutionInfo.Resolution.split('x').map(Number);
        let matchedResolutionUrl = null;
        let matchedFrameRate = false;
        let closestResolutionUrl = null;
        let closestResolutionDifference = Infinity;
        for (let i = 0; i < encodingsLines.length - 1; i++) {
            // Accept v2 API variant URLs which are raw CDN URLs without '.m3u8' in the path.
            // v1 API: next line is '...index-<resolution>.m3u8?...'
            // v2 API: next line is a raw CDN URL like 'https://video-edge-...net/v1/.../chunked/...'
            // without '.m3u8'. Matching only on '.m3u8' would skip v2 variants entirely,
            // causing getStreamUrlForResolution to return null and backup selection to fail.
            const nextLine = encodingsLines[i + 1]?.trim();
            if (encodingsLines[i].startsWith('#EXT-X-STREAM-INF') && nextLine && !nextLine.startsWith('#') && (nextLine.includes('.m3u8') || nextLine.includes('://'))) {
                const attributes = parseAttributes(encodingsLines[i]);
                const resolution = attributes['RESOLUTION'];
                const frameRate = attributes['FRAME-RATE'];
                if (resolution && targetFamily !== 'unknown') {
                    const family = videoCodecFamily(attributes['CODECS']);
                    if (family !== 'unknown' && family !== targetFamily) {
                        continue;
                    }
                }
                if (resolution && sameCodecOnly && !videoNameUrl && resolutionInfo.Video && attributes['VIDEO'] === resolutionInfo.Video) {
                    videoNameUrl = encodingsLines[i + 1];
                }
                if (resolution) {
                    if (resolution == resolutionInfo.Resolution && (!matchedResolutionUrl || (!matchedFrameRate && frameRate == resolutionInfo.FrameRate))) {
                        matchedResolutionUrl = encodingsLines[i + 1];
                        matchedFrameRate = frameRate == resolutionInfo.FrameRate;
                        if (matchedFrameRate) {
                            return matchedResolutionUrl;
                        }
                    }
                    const [width, height] = resolution.split('x').map(Number);
                    const difference = Math.abs((width * height) - (targetWidth * targetHeight));
                    if (difference < closestResolutionDifference) {
                        closestResolutionUrl = encodingsLines[i + 1];
                        closestResolutionDifference = difference;
                    }
                }
            }
        }
        if (sameCodecOnly && videoNameUrl && !matchedResolutionUrl) {
            return videoNameUrl;
        }
        if (sameCodecOnly && !closestResolutionUrl) {
            return getStreamUrlForResolution(encodingsM3u8, resolutionInfo, false);
        }
        return closestResolutionUrl;
    }
    // Fork (WarmBackup, opt-in test): keep one 360p (autoplay) backup session alive in the background while the
    // stream plays without ads. Since Nov 2026 every new session starts with its own preroll, so a backup requested
    // at ad start is in its preroll for about as long as the ad break; a session started minutes earlier is past it.
    // Polled every WarmBackupPollMs (playlist text only, no video). The probe loop finds it in
    // BackupEncodingsM3U8Cache['autoplay'] at the next ad break. Worker-serialized.
    async function warmBackupSession(streamInfo, url, realFetch) {
        const state = streamInfo.WarmBackupState || (streamInfo.WarmBackupState = { busy: false, lastPollAt: 0, clean: null });
        const resolution = streamInfo.Urls[url];
        if (state.busy || !resolution || Date.now() - state.lastPollAt < WarmBackupPollMs) {
            return;
        }
        state.busy = true;
        state.lastPollAt = Date.now();
        const type = 'autoplay';
        try {
            let encodings = streamInfo.BackupEncodingsM3U8Cache[type];
            if (!encodings) {
                const warmSignedOut = useSignedOutBackupToken(streamInfo);
                const tokenResponse = await getAccessToken(streamInfo.ChannelName, type, warmSignedOut);
                if (tokenResponse.status !== 200) {
                    console.log('[AD DEBUG] Warm backup: access token HTTP ' + tokenResponse.status);
                    return;
                }
                const token = await tokenResponse.json();
                const spat = token?.data?.streamPlaybackAccessToken || token?.streamPlaybackAccessToken;
                if (!spat) {
                    console.log('[AD DEBUG] Warm backup: no access token in the response');
                    return;
                }
                const usherUrl = new URL('https://usher.ttvnw.net/api/' + (V2API ? 'v2/' : '') + 'channel/hls/' + streamInfo.ChannelName + '.m3u8' + streamInfo.UsherParams);
                usherUrl.searchParams.set('sig', spat.signature);
                usherUrl.searchParams.set('token', spat.value);
                applyBackupPlaySession(usherUrl, warmSignedOut);
                const usherResponse = await realFetch(usherUrl.href);
                if (usherResponse.status !== 200) {
                    console.log('[AD DEBUG] Warm backup: usher HTTP ' + usherResponse.status);
                    return;
                }
                encodings = streamInfo.BackupEncodingsM3U8Cache[type] = await usherResponse.text();
                streamInfo.BackupSessionStartedAt[type] = Date.now();
                delete streamInfo.BackupSessionAdSince[type];
                state.clean = null;
                console.log('[AD DEBUG] Warm backup: started a 360p (autoplay) session in the background, polled every ' + Math.round(WarmBackupPollMs / 1000) + 's so its own preroll is over before the next ad break');
            }
            const mediaResponse = await realFetch(getStreamUrlForResolution(encodings, resolution));
            if (mediaResponse.status !== 200) {
                console.log('[AD DEBUG] Warm backup: playlist HTTP ' + mediaResponse.status + ' — the session ended, a new one starts on the next poll');
                streamInfo.BackupEncodingsM3U8Cache[type] = null;
                return;
            }
            const clean = !hasAdTags(await mediaResponse.text());
            if (clean) {
                delete streamInfo.BackupSessionAdSince[type];
            } else if (!streamInfo.BackupSessionAdSince[type]) {
                streamInfo.BackupSessionAdSince[type] = Date.now();
            }
            if (clean !== state.clean) {
                state.clean = clean;
                console.log('[AD DEBUG] Warm backup: the autoplay session ' + (clean ? 'is clean' : 'is in an ad (its own preroll)') + ', started ' + Math.round((Date.now() - (streamInfo.BackupSessionStartedAt[type] || Date.now())) / 1000) + 's ago');
            }
        } catch (err) {
            console.log('[AD DEBUG] Warm backup failed: ' + err.message);
        } finally {
            state.busy = false;
        }
    }
    // Core ad-blocking logic: detect ads in m3u8, fetch backup streams, strip ad segments
    async function processM3U8(url, textStr, realFetch) {
        const streamInfo = StreamInfosByUrl[url];
        if (!streamInfo) {
            const untrackedLog = noteUntrackedPlaylist(url, textStr, Date.now());
            if (untrackedLog) {
                console.log(untrackedLog);
            }
            const untrackedReload = planUntrackedAdReload(url, textStr, Date.now());
            if (untrackedReload) {
                console.log(untrackedReload.log);
                if (untrackedReload.reload) {
                    postMessage({ key: 'ReloadPlayer', kind: 'untracked-ads' });
                }
            }
            return textStr;
        }
        streamInfo.LastSeenAt = Date.now();
        if (HasTriggeredPlayerReload) {
            HasTriggeredPlayerReload = false;
            streamInfo.LastPlayerReload = Date.now();
            // Fork (68.20.3): a reloaded player starts a new numbering; the return alignment belongs to the old one
            streamInfo.ReturnSequenceOffset = 0;
            streamInfo.LastServedBackupM3U8 = null;
        }
        if (streamInfo.ReturnSequenceOffset) {
            textStr = shiftMediaSequence(textStr, streamInfo.ReturnSequenceOffset);
        }
        let servedBackupType = null;// Fork (68.20.3): set when this poll hands the player a backup playlist
        // Detection diagnostic: if Twitch shuts a stream down (anti-ad-block detection
        // response observed in field reports), the m3u8 transitions to a stream-end shape
        // — `EXT-X-ENDLIST` present and no `#EXTINF:` segment lines. Log once per stream
        // session so users / bug reporters can include the transition timestamp in repros.
        if (!streamInfo.LoggedOfflineTransition && textStr.includes('#EXT-X-ENDLIST') && !textStr.includes('#EXTINF:')) {
            streamInfo.LoggedOfflineTransition = true;
            console.log('[AD DEBUG] Stream ended / offline shape detected — m3u8 has #EXT-X-ENDLIST with no segments. Possible Twitch detection response, broadcaster ended stream, or natural end-of-broadcast');
        }
        if (!streamInfo.HasCheckedUnknownTags) {
            streamInfo.HasCheckedUnknownTags = true;
            const unknownAdTags = textStr.match(/#EXT[^:\n]*(?:ad|cue|scte|sponsor)[^:\n]*/gi);
            if (unknownAdTags) {
                const unknown = unknownAdTags.filter(t => !AdSignifiers.some(s => s && t.includes(s)));
                if (unknown.length > 0) {
                    console.log('[AD DEBUG] Unknown ad-related tags found: ' + [...new Set(unknown)].join(', '));
                }
            }
        }
        const rawAdTags = hasAdTags(textStr) || SimulatedAdsDepth > 0;
        let haveAdTags = rawAdTags;
        // Fork (68.19.0, LiveMarkerBreakEnd, from ryanbr 68.5.76): once Twitch marks the playlist live again after
        // the last ad and 4 live segments follow the held ad block, the markers left are leftovers: the poll
        // counts as clean, so the usual 3-clean-poll rule ends the break ~20-30s sooner (field logs: picture
        // frozen or black until the leftover markers aged out). The same test keeps the leftovers from opening a
        // second break; a new ad supersedes the live marker (getLiveResumeMs) and is detected as usual.
        if (rawAdTags && LiveMarkerBreakEnd && SimulatedAdsDepth === 0) {
            const adOver = getLiveMarkerAdOver(textStr, 4);
            if (adOver.over) {
                haveAdTags = false;
                // Fork (68.20.3): a session opened during a preroll carries #EXT-X-START:TIME-OFFSET=0 until Twitch
                // releases the held ad block, so a player reloaded at the end of the break started at the front of
                // the playlist, behind live (field log v127: 13.2s), and replayed video the backup had shown. ryanbr
                // drops it the same way (earlyReleasePlaylist, ryanbr/TwitchAdSolutions 68.5.81).
                const hadStartOffset = /^#EXT-X-START:/m.test(textStr);
                if (hadStartOffset) {
                    textStr = textStr.replace(/^#EXT-X-START:[^\n]*\n?/gm, '');
                }
                const heldAt = Date.now();
                for (const heldUrl of getHeldAdSegmentUrls(textStr)) {
                    AdSegmentCache.set(heldUrl, heldAt);
                }
                streamInfo.LiveMarkerCleanPolls++;
                if (streamInfo.LiveMarkerCleanPolls === 1) {
                    console.log('[AD DEBUG] Playlist marked live after the last ad, ' + adOver.trailingLive + ' live segments behind the held ad block — counting its leftover ad markers as clean (LiveMarkerBreakEnd)' + (hadStartOffset ? '; dropping its #EXT-X-START so a reloaded player starts at the live edge' : ''));
                }
            }
        }
        if (haveAdTags === rawAdTags) {
            streamInfo.LiveMarkerCleanPolls = 0;// a real ad poll, or the leftover markers are gone
        }
        // Missed-ad diagnostic: Twitch titles live segments "live" (#EXTINF:2.000,live) and ad segments
        // after the ad source ("Amazon|<id>", "DCM|<id>"). A playlist with non-live titles that hasAdTags()
        // did not flag is an ad vaft cannot see. Log the titles, DATERANGE classes and discontinuities so the
        // missing marker can be identified. Rate-limited to once per 30s per stream; logging only.
        if (!rawAdTags && textStr.indexOf('#EXTINF') !== -1 && Date.now() - (streamInfo.LastUnmatchedAdDiagAt || 0) > 30000) {
            const titles = new Set();
            let tm;
            const titleRe = /#EXTINF:[\d.]+,([^\n]*)/g;
            while ((tm = titleRe.exec(textStr)) !== null) {
                const title = tm[1].trim();
                if (title && title !== 'live') titles.add(title);
            }
            if (titles.size > 0) {
                streamInfo.LastUnmatchedAdDiagAt = Date.now();
                const classes = new Set();
                const classRe = /EXT-X-DATERANGE:[^\n]*CLASS="([^"]+)"/g;
                while ((tm = classRe.exec(textStr)) !== null) classes.add(tm[1]);
                const discontinuities = (textStr.match(/#EXT-X-DISCONTINUITY\n/g) || []).length;
                console.log('[AD DEBUG] Possible missed ad — non-live segments without a known ad signifier, channel: ' + streamInfo.ChannelName +
                    ' | titles: ' + [...titles].slice(0, 5).join(', ') + ' | DATERANGE classes: ' + ([...classes].join(', ') || 'none') +
                    ' | discontinuities: ' + discontinuities);
            }
        }
        // Cache the clean main stream m3u8 for all-stripped recovery fallback.
        // Updated during non-ad polls (outside of any ad break), so by the time an ad
        // break starts, streamInfo.LastCleanNativeM3U8 holds a snapshot ~1-2 seconds old
        // with several live segments. When heavy SSAI breaks leave the main playlist
        // entirely stripped, stripAdSegments replays this snapshot instead of the thin
        // RecoverySegments array — typically gives the player 4-6 live segments of
        // content to chew on vs the 1-2 cached individual segments.
        // Mirrors TTV-AB src/modules/processor.ts:733-736.
        if (!rawAdTags && !streamInfo.IsShowingAd && textStr.indexOf('#EXTINF') !== -1) {
            streamInfo.LastCleanNativeM3U8 = textStr;
            streamInfo.LastCleanNativePlaylistAt = Date.now();
            if (WarmBackup) {
                warmBackupSession(streamInfo, url, realFetch);// not awaited: never delays the player's playlist
            }
        }
        if (haveAdTags) {
            // Bounce-tolerant reset: keep PendingAdEndAt alive across short flips back to ad-marked
            // so the slow-path max-wait gate can still fire when bouncing markers prevent
            // CleanPlaylistCount from reaching threshold. Mirrors TTV-AB v6.6.7 #1.
            const adEndStalenessMs = 12000;
            if (streamInfo.PendingAdEndAt && (Date.now() - streamInfo.PendingAdEndAt) < adEndStalenessMs) {
                streamInfo.AdEndBounceCount = (streamInfo.AdEndBounceCount || 0) + 1;
            } else {
                streamInfo.PendingAdEndAt = 0;
                streamInfo.AdEndBounceCount = 0;
            }
            streamInfo.CleanPlaylistCount = 0;
            streamInfo.IsMidroll = textStr.includes('"MIDROLL"') || textStr.includes('"midroll"');
            if (!streamInfo.IsShowingAd) {
                streamInfo.IsShowingAd = true;
                streamInfo.AdBreakStartedAt = Date.now();
                streamInfo.BackupLoginModeAtBreakStart = streamInfo.SignedInBackupMode;// Fork (68.21.1)
                streamInfo.BackupLoginWonAtOnce = false;// Fork (68.21.4): a win of an earlier break must not keep a kind this break did not win with
                const podLengthMatch = textStr.match(/X-TV-TWITCH-AD-POD-LENGTH="(\d+)"/);
                const podLength = podLengthMatch ? parseInt(podLengthMatch[1], 10) : 1;
                // Reset early-reload state for new ad break; allow up to one early reload per ad in pod
                streamInfo.PodLength = podLength;
                streamInfo.EarlyReloadTriggered = false;
                streamInfo.EarlyReloadCount = 0;
                streamInfo.EarlyReloadAtPoll = 0;
                // Track high-confidence ad markers to distinguish real ads from false-positive signifier matches
                streamInfo.HasConfirmedAdAttrs = textStr.includes('X-TV-TWITCH-AD-AD-SESSION-ID') || textStr.includes('X-TV-TWITCH-AD-RADS-TOKEN');
                streamInfo.CycleRescuedThisBreak = false;
                streamInfo.LastCommittedBackupPlayerType = null;
                streamInfo.FreezeStartedAt = 0;
                streamInfo.CsaiOnlyThisBreak = false;// Reset sticky CSAI flag for new break
                streamInfo.AllBackupsAdLaden = false;// Fork: a search still in flight from the previous break must not carry this over
                console.log('[AD DEBUG] Ad detected — type: ' + (streamInfo.IsMidroll ? 'midroll' : 'preroll') + ', channel: ' + streamInfo.ChannelName + ', pod: ' + podLength + ' ad(s) (~' + (podLength * 30) + 's expected), signifiers: ' + getMatchedAdSignifiers(textStr).join(', '));
                postMessage({
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: false
                });
            }
            // Spoof ad-completion every ad-laden poll (not just break-start). Twitch
            // discloses each ad's DATERANGE only as that ad starts, so multi-ad pods
            // surface one ad per poll — notifyAdComplete dedups via SpoofedAdIds so
            // each ad is spoofed once across the break (full N/N coverage).
            if (!DisableAdSpoofing) {
                // Defer off the playlist critical path — synchronous matchAll + parse +
                // JSON.stringify here delays the modified-m3u8 return to the player
                // (ad-break stutter). Next tick is fine; spoof beacons aren't time-critical.
                // (GosuDRM TTV-AB v8.0.0 field finding on this same spoof code.)
                setTimeout(() => notifyAdComplete(textStr, streamInfo), 0);
            }
            if (!streamInfo.IsMidroll) {
                const lines = textStr.split(/\r?\n/);
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    if (line.startsWith('#EXTINF') && lines.length > i + 1) {
                        if (!line.includes(',live') && !streamInfo.RequestedAds.has(lines[i + 1])) {
                            // Only request one .ts file per .m3u8 request to avoid making too many requests
                            streamInfo.RequestedAds.add(lines[i + 1]);
                            fetch(lines[i + 1]).then((response) => response.blob()).catch(() => {});
                            break;
                        }
                    }
                }
            }
            const currentResolution = streamInfo.Urls[url];
            if (!currentResolution) {
                console.log('Ads will leak due to missing resolution info for ' + url);
                return stripAdSegments(textStr, false, streamInfo);
            }
            // AV1 parity: v68.5.0 added AV1 ('av0*') to the ModifiedM3U8 build on the master
            // side, but this media-playlist trigger still only matched hev/hvc — so a
            // native-AV1 stream built the AVC swap and then never reloaded onto it, playing
            // AV1 straight into the strip path. Ported from testing v674.
            const currentCodecFamily = videoCodecFamily(currentResolution.Codecs);
            const isEnhanced = currentCodecFamily === 'hevc' || currentCodecFamily === 'av1';
            // Post-ad reload-loop guard: at end of break, IsUsingModifiedM3U8 is reset to false.
            // If post-ad continuation markers arrive within ~8s, the next ad-detect fires the
            // HEVC reload AGAIN because the !IsUsingModifiedM3U8 condition is satisfied — causing
            // a redundant player teardown/rebuild cycle ~seconds after the previous reload
            // already settled. Skip the reload if we just reloaded recently; the backup-stream
            // path will handle this break instead.
            const postAdReentryGuardMs = 8000;
            const recentlyReloaded = streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < postAdReentryGuardMs;
            if (((isEnhanced && !SkipPlayerReloadOnHevc) || AlwaysReloadPlayerOnAd) && streamInfo.ModifiedM3U8 && !streamInfo.IsUsingModifiedM3U8 && !recentlyReloaded) {
                streamInfo.IsUsingModifiedM3U8 = true;
                streamInfo.LastPlayerReload = Date.now();
                streamInfo.CodecSwapAt = Date.now();
                // Fork: 'codec-swap' is a hard reload since 68.19.2 (isRecoveryReloadKind): the soft one failed on
                // HEVC streams with Error #4000 (field logs v108 and v123).
                console.log('[AD DEBUG] Current variant uses an enhanced codec (' + currentCodecFamily + ', ' + (currentResolution.Resolution || 'unknown resolution') + ') — reloading the player onto the AVC variant list');
                postMessage({
                    key: 'ReloadPlayer',
                    kind: 'codec-swap'
                });
            }
            // Sticky CSAI fast path: if a prior poll in THIS break already confirmed the break
            // is CSAI-only (all segments live on poll 1), stay on the fast path for the rest
            // of the break. stripAdSegments still handles any real EXTINF ad segments that
            // show up on later polls (they get cached and the fetch hook returns BLANK_MP4),
            // so ads are blocked even without the backup switch. Skipping backup search for
            // the whole CSAI break saves ~20 wasted fetches per break — the backup wouldn't
            // help anyway since every player type has the same CSAI ads. Flag is cleared
            // only at break end (IsShowingAd=false path).
            // Sticky CSAI escape hatch (PreferLowQualityBackup): if the sticky path has
            // been stuck in all-stripped state for too long (~8s), fall through to backup
            // search. Gives heavy-SSAI channels a way out of the sticky freeze by trying
            // Source backups + autoplay fallback instead of sitting in recovery loop.
            if (PreferLowQualityBackup && streamInfo.CsaiOnlyThisBreak && (streamInfo.ConsecutiveAllStrippedPolls || 0) >= 4) {
                const stuckPolls = streamInfo.ConsecutiveAllStrippedPolls;
                const recoveryCacheSize = streamInfo.RecoverySegments?.length || 0;
                const earlyReloadInfo = (streamInfo.EarlyReloadCount || 0) + '/' + Math.max(1, streamInfo.PodLength || 1);
                console.log('[AD DEBUG] Sticky CSAI escape hatch — stuck ' + stuckPolls + ' polls (~' + (stuckPolls * 2) + 's), EarlyReloadCount=' + earlyReloadInfo + ', recovery cache=' + recoveryCacheSize + ' segments, falling through to backup search');
                streamInfo.CsaiOnlyThisBreak = false;
                streamInfo.EscapeHatchFired = true;
            }
            if (streamInfo.CsaiOnlyThisBreak && !streamInfo.IsUsingModifiedM3U8) {
                if (IsAdStrippingEnabled) {
                    textStr = stripAdSegments(textStr, false, streamInfo);
                }
                // Early reload during prolonged freeze — mirrors the check in the normal
                // backup-search path (line ~952) which we'd otherwise skip entirely by
                // returning early from the sticky path. Without this, heavy SSAI breaks
                // on CSAI-confirmed streams leave the player replaying the thin recovery
                // cache for the full break duration (observed: 35.9s freeze on pod-1
                // break, 3 all-stripped polls, 1-segment recovery cache).
                // Bounded to maxEarlyReloads per ad in pod so reload loops are impossible.
                // Check early reload result from previous poll (sticky path returns before the normal-path check)
                if (streamInfo.EarlyReloadAwaitingResult) {
                    streamInfo.EarlyReloadAwaitingResult = false;
                    console.log('[AD DEBUG] Early reload result (sticky path): still ads — continuing recovery loop');
                    streamInfo.EarlyReloadTriggered = false;
                }
                const stickyRecoveryThin = (streamInfo.RecoverySegments?.length || 0) < 3;
                const stickyMaxEarlyReloads = stickyRecoveryThin ? Math.max(2, streamInfo.PodLength || 1) : Math.max(1, streamInfo.PodLength || 1);
                const stickyEffectiveThreshold = stickyRecoveryThin ? 1 : EarlyReloadPollThreshold;
                if (EarlyReloadPollThreshold > 0 && (streamInfo.ConsecutiveAllStrippedPolls || 0) >= stickyEffectiveThreshold && !streamInfo.EarlyReloadTriggered && (streamInfo.EarlyReloadCount || 0) < stickyMaxEarlyReloads) {
                    streamInfo.EarlyReloadTriggered = true;
                    streamInfo.EarlyReloadAwaitingResult = true;
                    streamInfo.EarlyReloadCount = (streamInfo.EarlyReloadCount || 0) + 1;
                    streamInfo.EarlyReloadAtPoll = streamInfo.TotalAllStrippedPolls || streamInfo.ConsecutiveAllStrippedPolls;
                    const stickyReason = stickyRecoveryThin ? ' (thin recovery cache: ' + (streamInfo.RecoverySegments?.length || 0) + ' segments)' : '';
                    console.log('[AD DEBUG] Early reload triggered (sticky path) — ' + streamInfo.ConsecutiveAllStrippedPolls + ' consecutive all-stripped polls' + stickyReason + ' [' + streamInfo.EarlyReloadCount + '/' + stickyMaxEarlyReloads + ']');
                    postMessage({ key: 'ReloadPlayer', kind: 'early' });
                }
                postMessage({
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
                    numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
                    activeBackupPlayerType: null
                });
                return textStr;
            }
            // CSAI fast path: if all segments in the main stream are live, skip backup search.
            // CSAI ads are delivered outside the m3u8 — the main stream segments are clean.
            // Just strip tracking URLs and return the main stream directly, avoiding the
            // backup stream switch that causes a 20-40s rebuffer gap.
            const mainStreamLines = textStr.split(/\r?\n/);
            let hasNonLiveSegment = false;
            for (let i = 0; i < mainStreamLines.length; i++) {
                if (mainStreamLines[i].startsWith('#EXTINF') && !mainStreamLines[i].includes(',live')) {
                    hasNonLiveSegment = true;
                    break;
                }
            }
            // BackupSwapFirst (opt-in): skip sticky CSAI path entirely, always fall through to
            // backup search on ad detect. Mimics TTV-AB's backup-swap-first flow — avoids
            // MediaSource mixing from strip activity (no BLANK_MP4 injection, no recovery
            // segment replay), which users report produces fewer loading circles. Cost: extra
            // fetches on every ad break (token requests for each backup type tried).
            if (!hasNonLiveSegment && !streamInfo.IsUsingModifiedM3U8 && !BackupSwapFirst) {
                streamInfo.CsaiOnlyThisBreak = true;// Mark break as confirmed CSAI so subsequent polls stay on the fast path
                console.log('[AD DEBUG] CSAI fast path — all segments live, skipping backup search');
                if (IsAdStrippingEnabled) {
                    textStr = stripAdSegments(textStr, false, streamInfo);
                }
                postMessage({
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
                    numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
                    activeBackupPlayerType: null
                });
                return textStr;
            }
            // Fork (68.21.4): wait for this stream's running backup search (see beginBackupSearch)
            const backupSearchWaitStart = Date.now();
            const backupSearch = await beginBackupSearch(streamInfo, BackupSearchMaxWaitMs);
            const backupSearchWaitMs = Date.now() - backupSearchWaitStart;
            let backupM3u8 = null;
            try {
                const backupSearchStart = Date.now();
                let backupColdTokenFetches = 0;// diag: cold-cache token round-trips this backup search (0 = warm — encodings cache hit)
                let backupPlayerType = null;
                let fallbackM3u8 = null;
                let startIndex = 0;
                let isDoingMinimalRequests = false;
                if (streamInfo.LastPlayerReload > Date.now() - PlayerReloadMinimalRequestsTime) {
                    // When doing player reload there are a lot of requests which causes the backup stream to load in slow. Briefly prefer using a single version to prevent long delays
                    startIndex = PlayerReloadMinimalRequestsPlayerIndex;
                    isDoingMinimalRequests = true;
                }
                // Try pinned backup player type first if available
                // When PreferLowQualityBackup is enabled, append 'autoplay' (360p) as a last-resort
                // fallback — mirrors pixeltris's original behavior. Source backups are tried first;
                // autoplay only kicks in when they're all ad-laden. Keeps Source quality when
                // available while guaranteeing a clean backup for heavy SSAI breaks.
                // Fork (PictureByPictureBackup): 'picture-by-picture' (Twitch's mini player, 360p) goes after autoplay, so it is
                // only requested when every other type carries ads (field log v110: all five did for a whole midroll). The
                // reorders below only move autoplay or the pinned type to the front, and picture-by-picture is never pinned.
                // An ad-laden picture-by-picture is never the last-resort commit: that stays the last other ad-laden type.
                const playerTypesToTry = (PreferLowQualityBackup || LowQualityFirst) ? [...BackupPlayerTypes, 'autoplay', ...(PictureByPictureBackup ? ['picture-by-picture'] : [])] : [...BackupPlayerTypes];
                let lastResortPlayerType = null;
                let lastResortM3u8 = null;
                let activeResortM3u8 = null;// the active backup type's own ad-laden playlist, preferred as last resort
                if (streamInfo.PinnedBackupPlayerType) {
                    const pinnedIndex = playerTypesToTry.indexOf(streamInfo.PinnedBackupPlayerType);
                    if (pinnedIndex > 0) {
                        playerTypesToTry.splice(pinnedIndex, 1);
                        playerTypesToTry.unshift(streamInfo.PinnedBackupPlayerType);
                    }
                }
                // FastAutoplayFirstTry: when the immediately prior break committed autoplay via
                // PreferLowQualityBackup escape hatch (all 4 Source types contaminated), this
                // channel is currently SSAI-uniform — Source-tier probes are wasted ~1.5s of
                // buffering. Try autoplay first instead. If autoplay is contaminated this time,
                // iteration falls through to the rest of playerTypesToTry as normal. If a
                // Source-tier type wins (channel recovered), the "Source committed" branch
                // below resets LastBreakUsedEscapeHatch so the next break does normal iteration.
                // Default on as of v67.1.0. Opt-out via twitchAdSolutions_fastAutoplayFirstTry=false.
                //
                // Periodic re-probe: every Nth consecutive fast-autoplay win, force a full
                // Source-tier probe to catch channel recovery (e.g., Twitch reverses universal
                // CSAI delivery). Without this, once a channel hits fast-autoplay it stays on
                // 360p for the entire session — Source-tier is never re-tested so we'd miss
                // a Source-clean break. Costs ~1.5-2s of probe-loop once every N breaks; N=5
                // means ~25-50min between re-probes at typical break density.
                if (FastAutoplayFirstTry && streamInfo.LastBreakUsedEscapeHatch && PreferLowQualityBackup) {
                    const FastAutoplayReprobeInterval = 5;
                    const consecutive = streamInfo.FastAutoplayConsecutive || 0;
                    if (consecutive >= FastAutoplayReprobeInterval) {
                        // Re-probe: skip the autoplay reorder this break — let Source-tier be
                        // tested. Reset counter; if Source-tier still all ad-laden, the autoplay
                        // commit path below will set LastBreakUsedEscapeHatch=true again and the
                        // cycle resumes. If Source-tier wins, LastBreakUsedEscapeHatch clears.
                        streamInfo.FastAutoplayConsecutive = 0;
                        if (!streamInfo.LoggedFastAutoplayReprobeThisBreak) {
                            streamInfo.LoggedFastAutoplayReprobeThisBreak = true;
                            console.log('[AD DEBUG] Fast-autoplay re-probe — testing Source-tier after ' + consecutive + ' consecutive fast-autoplay breaks (channel-recovery check)');
                        }
                    } else {
                        const autoplayIdx = playerTypesToTry.indexOf('autoplay');
                        if (autoplayIdx > 0) {
                            playerTypesToTry.splice(autoplayIdx, 1);
                            playerTypesToTry.unshift('autoplay');
                            if (!streamInfo.LoggedFastAutoplayThisBreak) {
                                streamInfo.LoggedFastAutoplayThisBreak = true;
                                console.log('[AD DEBUG] Fast-autoplay first-try — prior break exhausted Source-tier; probing autoplay first');
                            }
                        }
                    }
                }
                // LowQualityFirst: autoplay (360p) is probed first on every break, not only after a break
                // that exhausted the Source tier (FastAutoplayFirstTry). Skips the ~6s-per-type freeze while
                // ad-laden Source backups are probed; trade-off is 360p for the whole break even when a
                // Source backup would have been clean. No periodic Source re-probe in this mode.
                if (LowQualityFirst) {
                    const autoplayIdx = playerTypesToTry.indexOf('autoplay');
                    if (autoplayIdx > 0) {
                        playerTypesToTry.splice(autoplayIdx, 1);
                        playerTypesToTry.unshift('autoplay');
                    }
                    // The post-reload minimal-requests window starts at a fixed index into the default
                    // order (autoplay); after the reorder autoplay is at 0, so start there instead.
                    if (isDoingMinimalRequests) {
                        startIndex = 0;
                    }
                    if (!streamInfo.LoggedLowQualityFirstThisBreak) {
                        streamInfo.LoggedLowQualityFirstThisBreak = true;
                        console.log('[AD DEBUG] LowQualityFirst — probing autoplay (360p) before Source types');
                    }
                }
                // Fork (68.16.2): when picture-by-picture was the only clean backup in the last break, probe it right
                // after autoplay instead of last. Field log #36 (v117): every other type carried ads, picture-by-picture
                // was clean, but finding it took 6.6s (7 token requests) and the picture froze for 5s. Same opt-out as
                // the autoplay fast path (FastAutoplayFirstTry).
                if (FastAutoplayFirstTry && PictureByPictureBackup && streamInfo.LastBreakPictureByPictureWon) {
                    const pbpIdx = playerTypesToTry.indexOf('picture-by-picture');
                    const autoplayPos = playerTypesToTry.indexOf('autoplay');
                    const targetIdx = autoplayPos >= 0 ? autoplayPos + 1 : 0;
                    if (pbpIdx > targetIdx) {
                        playerTypesToTry.splice(pbpIdx, 1);
                        playerTypesToTry.splice(targetIdx, 0, 'picture-by-picture');
                        if (!streamInfo.LoggedFastPictureByPictureThisBreak) {
                            streamInfo.LoggedFastPictureByPictureThisBreak = true;
                            console.log('[AD DEBUG] Picture-by-picture probed right after autoplay — it was the clean backup in the previous break');
                        }
                    }
                }
                // Fork (68.17.0, AndroidBackups, test): Purple AdBlock 2.8.1 (F-35, arthurbolsoni/Purple-adblock) requests
                // 'site' and 'picture-by-picture' with platform android. In its maintainer's logged-in measurements the
                // android-platform types had no ad segments at any break measured while every web type had them at prerolls
                // (site@android clean in 8 of 10 breaks). 'site-android' (full quality) goes right after autoplay (after
                // picture-by-picture when that one is moved up), 'picture-by-picture-android' (360p) last. Not in the
                // post-reload minimal-requests window, where the first probe may be committed unchecked.
                if (AndroidBackups && (PreferLowQualityBackup || LowQualityFirst) && !isDoingMinimalRequests && !playerTypesToTry.includes('site-android')) {
                    const autoplayAt = playerTypesToTry.indexOf('autoplay');
                    let androidAt = autoplayAt >= 0 ? autoplayAt + 1 : 0;
                    if (playerTypesToTry[androidAt] === 'picture-by-picture') {
                        androidAt++;
                    }
                    playerTypesToTry.splice(androidAt, 0, 'site-android');
                    if (PictureByPictureBackup) {
                        playerTypesToTry.push('picture-by-picture-android');
                    }
                    if (!streamInfo.LoggedAndroidBackupsThisBreak) {
                        streamInfo.LoggedAndroidBackupsThisBreak = true;
                        console.log('[AD DEBUG] Android backups probed (test) — site-android after autoplay' + (PictureByPictureBackup ? ', picture-by-picture-android last' : '') + ' (idea: Purple AdBlock 2.8.1)');
                    }
                }
                // Fork (SitePs4Backup): on a preroll, or an ad within ColdStartWindowMs of the stream session's start
                // (Twitch often labels that one MIDROLL), probe 'site-PS4' first: full quality if Twitch serves it
                // without the break. Not on other midrolls, where it was dirty (ryanbr 3/3, twizen), and not in the
                // post-reload minimal-requests window, where the first probe may be committed unchecked.
                const sitePs4ColdStart = !streamInfo.IsMidroll || (Date.now() - (streamInfo.CreatedAt || 0)) < ColdStartWindowMs;
                if (SitePs4Backup && sitePs4ColdStart && !isDoingMinimalRequests && !playerTypesToTry.includes('site-PS4')) {
                    playerTypesToTry.unshift('site-PS4');
                    if (!streamInfo.LoggedSitePs4ThisBreak) {
                        streamInfo.LoggedSitePs4ThisBreak = true;
                        console.log('[AD DEBUG] site-PS4 probed first — ' + (streamInfo.IsMidroll ? 'ad within ' + Math.round(ColdStartWindowMs / 1000) + 's of the stream start' : 'preroll'));
                    }
                }
                // Real-time contamination reorder: on poll 2+ of a break, move types that were
                // already logged as ad-laden earlier in the same break to the end of iteration.
                // Lets untried/clean types (typically autoplay on SSAI-heavy channels like warn)
                // get tried first instead of re-checking types we already know are contaminated.
                // LoggedBackupAdsByType is populated below at the "also has ads" log site and
                // cleared at end-of-break, so this is per-break adaptive.
                if (streamInfo.LoggedBackupAdsByType && streamInfo.LoggedBackupAdsByType.size > 0) {
                    const clean = [];
                    const contam = [];
                    for (const t of playerTypesToTry) {
                        if (streamInfo.LoggedBackupAdsByType.has(t)) contam.push(t);
                        else clean.push(t);
                    }
                    if (contam.length > 0 && clean.length > 0) {
                        playerTypesToTry.length = 0;
                        playerTypesToTry.push(...clean, ...contam);
                        if (!streamInfo.LoggedContamReorderThisBreak) {
                            streamInfo.LoggedContamReorderThisBreak = true;
                            console.log('[AD DEBUG] Contamination-aware reorder — trying [' + clean.join(', ') + '] before known-contaminated [' + contam.join(', ') + ']');
                        }
                    }
                }
                // Fork: a clean active backup is probed first, so a clean Source backup is not replaced by autoplay
                // (field log: clean site committed, then autoplay 2s later because autoplay is probed first)
                if (streamInfo.ActiveBackupPlayerType && streamInfo.ActiveBackupWasClean) {
                    const activeIdx = playerTypesToTry.indexOf(streamInfo.ActiveBackupPlayerType);
                    if (activeIdx > 0) {
                        playerTypesToTry.splice(activeIdx, 1);
                        playerTypesToTry.unshift(streamInfo.ActiveBackupPlayerType);
                    }
                    if (activeIdx >= 0) {
                        startIndex = 0;
                    }
                }
                let loginSwitched = false;// Fork (68.21.0, SwitchBackupLogin): the other kind of token was tried in this search
                let homeResort = null;// the current kind's last-resort playlists, restored when the other kind has ads too
                let committedAfterOwnAds = null;// Fork (68.21.1): how long (ms) the committed clean session had carried ads before it turned clean; null = never
                for (let playerTypeIndex = startIndex; !backupM3u8; playerTypeIndex++) {
                    if (playerTypeIndex >= playerTypesToTry.length) {
                        // Fork (68.21.0): no type of this kind was clean. Try the other kind once in this search (not right
                        // after a reload, which wants few requests). Field log 13.12. (v128): signed-out autoplay was clean on the
                        // first poll and had its own ad on the next, every signed-out type too, while signed-in ones were clean.
                        if (loginSwitched || isDoingMinimalRequests || !backupSearch || !mayTryOtherBackupLogin(streamInfo)) {
                            break;
                        }
                        homeResort = { type: lastResortPlayerType, m3u8: lastResortM3u8, active: activeResortM3u8 };
                        const nowSignedIn = switchBackupLogin(streamInfo);
                        loginSwitched = true;
                        if (!streamInfo.LoggedBackupLoginSwitchThisBreak) {
                            streamInfo.LoggedBackupLoginSwitchThisBreak = true;
                            console.log('[AD DEBUG] No clean ' + (nowSignedIn ? 'signed-out' : 'signed-in') + ' backup — trying ' + (nowSignedIn ? 'signed-in' : 'signed-out') + ' backups in the same search (SwitchBackupLogin)');
                        }
                        playerTypeIndex = startIndex;
                    }
                    const playerType = playerTypesToTry[playerTypeIndex];
                    const realPlayerType = playerType.replace('-CACHED', '');
                    const failedAt = streamInfo.FailedBackupPlayerTypes.get(realPlayerType);
                    // 5s (was 15s): in the CSAI-flip world a contaminated backup type can
                    // recover within seconds; the 15s lockout kept us off a now-clean type far
                    // too long (TTV-AB/GosuDRM v8.0.0 "reduced ad-induced stalling"). Tradeoff:
                    // ~3x more retry fetches — watched via the cold/warm token-fetch log (#228).
                    if (failedAt && (Date.now() - failedAt) < 5000) {
                        continue;
                    }
                    const isFullyCachedPlayerType = playerType != realPlayerType;
                    let keepAdLadenSession = false;
                    for (let i = 0; i < 2; i++) {
                        // This caches the m3u8 if it doesn't have ads. If the already existing cache has ads it fetches a new version (second loop)
                        let isFreshM3u8 = false;
                        let encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[playerType];
                        if (!encodingsM3u8) {
                            isFreshM3u8 = true;
                            backupColdTokenFetches++;
                            try {
                                const backupSignedOut = useSignedOutBackupToken(streamInfo);
                                const accessTokenResponse = await getAccessToken(streamInfo.ChannelName, realPlayerType, backupSignedOut);
                                if (accessTokenResponse.status === 200) {
                                    const accessToken = await accessTokenResponse.json();
                                    // Twitch returns streamPlaybackAccessToken in two observed shapes:
                                    //   { data: { streamPlaybackAccessToken: {...} } } (most player types)
                                    //   { streamPlaybackAccessToken: {...} } (flatter, observed for 'embed')
                                    // Accept either. Field-observed silently dropping embed backup otherwise.
                                    const spat = accessToken?.data?.streamPlaybackAccessToken || accessToken?.streamPlaybackAccessToken;
                                    if (!spat) {
                                        const errInfo = accessToken?.errors ? ' errors: ' + JSON.stringify(accessToken.errors).substring(0, 300) : '';
                                        console.log('[AD DEBUG] GQL response missing streamPlaybackAccessToken for ' + realPlayerType + '. Response keys: ' + JSON.stringify(Object.keys(accessToken || {})) + errInfo);
                                        streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                                        streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                                        if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                            streamInfo.LoggedTokenFailureStreak = true;
                                            console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                                        }
                                        if (backupSignedOut && noteSignedOutBackupResult(streamInfo, false, 'no token for ' + realPlayerType)) {
                                            streamInfo.FailedBackupPlayerTypes.delete(realPlayerType);
                                        }
                                        continue;
                                    }
                                    const urlInfo = new URL('https://usher.ttvnw.net/api/' + (V2API ? 'v2/' : '') + 'channel/hls/' + streamInfo.ChannelName + '.m3u8' + streamInfo.UsherParams);
                                    urlInfo.searchParams.set('sig', spat.signature);
                                    urlInfo.searchParams.set('token', spat.value);
                                    applyBackupPlaySession(urlInfo, backupSignedOut);
                                    // A platform-suffixed candidate also sets the usher player_type (twizen measured the pair)
                                    if (parseBackupCandidate(realPlayerType).hasPlatformSuffix) {
                                        urlInfo.searchParams.set('player_type', parseBackupCandidate(realPlayerType).playerType);
                                    }
                                    const encodingsM3u8Response = await realFetch(urlInfo.href);
                                    if (encodingsM3u8Response.status === 200) {
                                        encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[playerType] = await encodingsM3u8Response.text();
                                        streamInfo.BackupSessionStartedAt[playerType] = Date.now();
                                        delete streamInfo.BackupSessionAdSince[playerType];
                                        // Reset detection diagnostic counter on success — token fetched, m3u8 fetched.
                                        streamInfo.ConsecutiveTokenFetchFailures = 0;
                                        streamInfo.LoggedTokenFailureStreak = false;
                                    } else {
                                        console.log('[AD DEBUG] Usher HTTP ' + encodingsM3u8Response.status + ' for ' + realPlayerType + (backupSignedOut ? ' (signed-out token)' : ''));
                                        if (backupSignedOut && encodingsM3u8Response.status >= 400 && encodingsM3u8Response.status < 500) {
                                            noteSignedOutBackupResult(streamInfo, false, 'usher HTTP ' + encodingsM3u8Response.status + ' for ' + realPlayerType);
                                        }
                                    }
                                } else {
                                    let errorBody = '';
                                    try { errorBody = ' — ' + (await accessTokenResponse.text()).substring(0, 200); } catch {}
                                    console.log('[AD DEBUG] Access token HTTP ' + accessTokenResponse.status + ' for ' + realPlayerType + (accessTokenResponse.status === 403 ? ' (integrity: ' + (ClientIntegrityHeader ? 'present' : 'missing') + ')' : '') + errorBody);
                                    streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                                    streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                                    if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                        streamInfo.LoggedTokenFailureStreak = true;
                                        console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                                    }
                                }
                            } catch (err) {
                                console.log('[AD DEBUG] Access token failed for ' + realPlayerType + ': ' + err.message);
                                streamInfo.FailedBackupPlayerTypes.set(realPlayerType, Date.now());
                                streamInfo.ConsecutiveTokenFetchFailures = (streamInfo.ConsecutiveTokenFetchFailures || 0) + 1;
                                if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
                                    streamInfo.LoggedTokenFailureStreak = true;
                                    console.log('[AD DEBUG] Token fetch failed ' + streamInfo.ConsecutiveTokenFetchFailures + ' times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting');
                                }
                            }
                        }
                        if (encodingsM3u8) {
                            try {
                                const streamM3u8Url = getStreamUrlForResolution(encodingsM3u8, currentResolution, parseBackupCandidate(realPlayerType).hasPlatformSuffix);
                                const streamM3u8Response = await realFetch(streamM3u8Url);
                                if (streamM3u8Response.status == 200) {
                                    const m3u8Text = await streamM3u8Response.text();
                                    if (isFreshM3u8 && noteSignedOutBackupResult(streamInfo, !!m3u8Text && m3u8Text.includes('#EXTINF'), 'no segments in the ' + realPlayerType + ' playlist')) {
                                        break;
                                    }
                                    if (m3u8Text) {
                                        const m3u8HasAds = backupPlaylistHasAds(m3u8Text);
                                        if (!m3u8HasAds && hasAdTags(m3u8Text) && !streamInfo.LoggedBackupAdOverThisBreak) {
                                            streamInfo.LoggedBackupAdOverThisBreak = true;
                                            console.log('[AD DEBUG] Backup stream (' + playerType + ') is past its ad — marked live with ' + getLiveMarkerAdOver(m3u8Text, BackupLiveMarkerMinLive).trailingLive + ' live segments behind it; counting it as ad-free, its leftover ad segments are blanked (LiveMarkerBreakEnd)');
                                        }
                                        if (playerType == FallbackPlayerType) {
                                            fallbackM3u8 = m3u8Text;
                                        }
                                        if (streamInfo.BackupSessionReplacedAt[playerType]) {
                                            console.log('[AD DEBUG] New backup session (' + playerType + ') after the replacement: ' + (m3u8HasAds ? 'has ads too (its own preroll)' : 'clean'));
                                            delete streamInfo.BackupSessionReplacedAt[playerType];
                                        }
                                        if (!m3u8HasAds && (SimulatedAdsDepth == 0 || playerTypeIndex >= SimulatedAdsDepth - 1)) {
                                            const cleanAfterAdsSince = streamInfo.BackupSessionAdSince[playerType];
                                            committedAfterOwnAds = cleanAfterAdsSince ? Date.now() - cleanAfterAdsSince : null;
                                            if (cleanAfterAdsSince) {
                                                console.log('[AD DEBUG] Backup session (' + playerType + ') became clean after ' + Math.round((Date.now() - cleanAfterAdsSince) / 1000) + 's of ads (session ' + Math.round((Date.now() - (streamInfo.BackupSessionStartedAt[playerType] || cleanAfterAdsSince)) / 1000) + 's old)');
                                            }
                                            delete streamInfo.BackupSessionAdSince[playerType];
                                            if ((streamInfo.ConsecutiveAllStrippedPolls || 0) >= 1 && !m3u8HasAds) {
                                                const prevType = streamInfo.LastCommittedBackupPlayerType;
                                                if (prevType && prevType !== playerType) {
                                                    console.log('[AD DEBUG] Cycle switched to different clean type (' + playerType + ', was ' + prevType + ') during freeze — recovered without reload');
                                                    // Only mark as cycle-rescued when we ACTUALLY switched player types.
                                                    // Natural recovery (same type became clean) still needs the end-of-break
                                                    // reload to refresh the player buffer — skipping it leaves the player
                                                    // stuck with low buffer and the buffer monitor unable to recover.
                                                    streamInfo.CycleRescuedThisBreak = true;
                                                } else {
                                                    const otherKind = streamInfo.ActiveBackupSignedOut !== null && streamInfo.ActiveBackupSignedOut !== useSignedOutBackupToken(streamInfo);// Fork (68.21.1)
                                                    console.log('[AD DEBUG] ' + (otherKind ? 'A ' + (streamInfo.ActiveBackupSignedOut ? 'signed-in' : 'signed-out') + ' ' + playerType + ' session (not the active ' + (streamInfo.ActiveBackupSignedOut ? 'signed-out' : 'signed-in') + ' one) became clean during freeze' : 'Same backup type (' + playerType + ') became clean during freeze') + ' — natural recovery');
                                                }
                                            }
                                            backupPlayerType = playerType;
                                            backupM3u8 = m3u8Text;
                                            break;
                                        }
                                        if (m3u8HasAds) {
                                            if (!streamInfo.BackupSessionAdSince[playerType]) {
                                                streamInfo.BackupSessionAdSince[playerType] = Date.now();
                                            }
                                            const warmStartedAt = streamInfo.BackupSessionStartedAt[playerType] || 0;
                                            if (WarmBackup && playerType === 'autoplay' && warmStartedAt && warmStartedAt < streamInfo.AdBreakStartedAt && !streamInfo.LoggedWarmAdsThisBreak) {
                                                streamInfo.LoggedWarmAdsThisBreak = true;
                                                console.log('[AD DEBUG] Warm backup did not help (yet) — the autoplay session started ' + Math.round((streamInfo.AdBreakStartedAt - warmStartedAt) / 1000) + 's before this break carries ads too');
                                            }
                                            if (!streamInfo.LoggedBackupAdsByType) streamInfo.LoggedBackupAdsByType = new Set();
                                            if (streamInfo.SignedInBackupMode) {
                                                // Fork (68.21.0): signed-in backups after a switch of kind are logged on their own
                                                streamInfo.LoggedBackupAdsByType.add(playerType);
                                                if (!streamInfo.LoggedSignedInBackupAdsByType) streamInfo.LoggedSignedInBackupAdsByType = new Set();
                                                if (!streamInfo.LoggedSignedInBackupAdsByType.has(playerType)) {
                                                    streamInfo.LoggedSignedInBackupAdsByType.add(playerType);
                                                    console.log('[AD DEBUG] Backup stream (' + playerType + ', signed in) also has ads');
                                                }
                                            } else if (!streamInfo.LoggedBackupAdsByType.has(playerType)) {
                                                streamInfo.LoggedBackupAdsByType.add(playerType);
                                                console.log('[AD DEBUG] Backup stream (' + playerType + ') also has ads');
                                            }
                                        }
                                        // Fork: only the first commit of a break may take an unchecked playlist; with a backup already
                                        // active, an ad-laden one goes to the last-resort choice below (which keeps the active type)
                                        if ((isFullyCachedPlayerType || isDoingMinimalRequests) && (!streamInfo.ActiveBackupPlayerType || !m3u8HasAds)) {
                                            backupPlayerType = playerType;
                                            backupM3u8 = m3u8Text;
                                            break;
                                        }
                                        // Cycle through all player types looking for a clean backup. Only commit
                                        // an ad-laden backup as a last resort when we've exhausted all options.
                                        // PR #89 previously committed the first ad-laden type immediately — that
                                        // caused the v58 freeze regression (issue #112) because the strip+recovery
                                        // loop would engage even when a clean alternate was available on another
                                        // player type.
                                        if (m3u8HasAds && playerType !== 'picture-by-picture' && playerType !== 'picture-by-picture-android') {
                                            lastResortPlayerType = playerType;
                                            lastResortM3u8 = m3u8Text;
                                            if (playerType === streamInfo.ActiveBackupPlayerType) {
                                                activeResortM3u8 = m3u8Text;
                                            }
                                        }
                                        // Fork (KeepBackupSessions): keep this session; a new token would start a new preroll
                                        // (60s of ads in this session, not session age: a warm session started long ago keeps its chance)
                                        if (m3u8HasAds && shouldKeepAdLadenSession(streamInfo, playerType, Date.now())) {
                                            keepAdLadenSession = true;
                                            if (Date.now() - streamInfo.BackupSessionAdSince[playerType] >= BackupSessionMaxAdAgeMs && !streamInfo.LoggedWholeBreakKeepThisBreak) {
                                                streamInfo.LoggedWholeBreakKeepThisBreak = true;
                                                console.log('[AD DEBUG] Backup sessions kept past ' + Math.round(BackupSessionMaxAdAgeMs / 1000) + 's of ads — ' + (streamInfo.IsMidroll ? WholeBreakSessionTypes.join(' and ') + ' for the whole midroll, ' : '') + 'one session gets a new token every ' + Math.round(FreshProbeIntervalMs / 1000) + 's (StaggeredBackupSessions)');
                                            }
                                        } else if (m3u8HasAds && KeepBackupSessions) {
                                            // Fork (diagnostic, 68.15.2): field log #36 had no trace of these replacements
                                            streamInfo.BackupSessionReplacedAt[playerType] = Date.now();
                                            streamInfo.LastFreshProbeAt = Date.now();
                                            console.log('[AD DEBUG] Backup session (' + playerType + ') replaced after ' + Math.round((Date.now() - streamInfo.BackupSessionAdSince[playerType]) / 1000) + 's of ads (session ' + Math.round((Date.now() - (streamInfo.BackupSessionStartedAt[playerType] || streamInfo.BackupSessionAdSince[playerType])) / 1000) + 's old) — requesting a new session');
                                        }
                                    }
                                } else {
                                    console.log('[AD DEBUG] Backup stream fetch failed for ' + playerType + ' (status ' + streamM3u8Response.status + ')');
                                }
                            } catch (err) {
                                console.log('[AD DEBUG] Backup stream error for ' + playerType + ': ' + err.message);
                            }
                        }
                        if (keepAdLadenSession) {
                            break;
                        }
                        streamInfo.BackupEncodingsM3U8Cache[playerType] = null;
                        if (isFreshM3u8) {
                            break;
                        }
                    }
                }
                // Fork (68.21.0, SwitchBackupLogin): the other kind had ads too (or gave nothing). Go back to the kind the stream
                // started this search with and to its playlists, so the active backup is not swapped for another ad-laden session.
                if (loginSwitched && !backupM3u8) {
                    const backToSignedIn = switchBackupLogin(streamInfo);
                    lastResortPlayerType = homeResort.type;
                    lastResortM3u8 = homeResort.m3u8;
                    activeResortM3u8 = homeResort.active;
                    if (!streamInfo.LoggedBackupLoginKeptThisBreak) {
                        streamInfo.LoggedBackupLoginKeptThisBreak = true;
                        console.log('[AD DEBUG] ' + (backToSignedIn ? 'Signed-out' : 'Signed-in') + ' backups have ads too — staying with ' + (backToSignedIn ? 'signed-in' : 'signed-out') + ' backups (SwitchBackupLogin)');
                    }
                } else if (loginSwitched) {
                    // Fork (68.21.1): only a session that was clean at once says that this kind suits the account. One that was
                    // clean only after its own ad (field log v129: a signed-in session opened in the break, clean after 45s of
                    // its own ad, 3s before main) serves this break, and the next break starts with the kind this one did.
                    streamInfo.BackupLoginWonAtOnce = committedAfterOwnAds === null;
                    if (!streamInfo.LoggedBackupLoginWonThisBreak) {
                        streamInfo.LoggedBackupLoginWonThisBreak = true;
                        const wonKind = streamInfo.SignedInBackupMode ? 'signed-in' : 'signed-out';
                        const lostKind = streamInfo.SignedInBackupMode ? 'signed-out' : 'signed-in';
                        if (streamInfo.BackupLoginWonAtOnce) {
                            console.log('[AD DEBUG] ' + (streamInfo.SignedInBackupMode ? 'Signed-in' : 'Signed-out') + ' backup (' + backupPlayerType + ') is clean where every ' + lostKind + ' one had ads — this stream starts with ' + wonKind + ' backups from now on (SwitchBackupLogin)');
                        } else {
                            console.log('[AD DEBUG] ' + (streamInfo.SignedInBackupMode ? 'Signed-in' : 'Signed-out') + ' backup (' + backupPlayerType + ') is clean after ' + Math.round(committedAfterOwnAds / 1000) + 's of its own ad, before the ' + lostKind + ' ones — used for this break only (SwitchBackupLogin)');
                        }
                    }
                }
                // Picture-by-picture was the last type and did not give a clean playlist: commit the last other ad-laden
                // type instead, as the loop would have done without picture-by-picture.
                // Fork: every probed type carried ads. Keep the active backup type when it was probed (switching between
                // ad-laden types renumbers the playlist for nothing; field log: embed <-> mobile_web on every poll),
                // otherwise take the last ad-laden type. Picture-by-picture is never the last resort.
                if (!backupM3u8 && (activeResortM3u8 || lastResortM3u8)) {
                    const resortType = activeResortM3u8 ? streamInfo.ActiveBackupPlayerType : lastResortPlayerType;
                    if (resortType !== streamInfo.ActiveBackupPlayerType) {
                        console.log('[AD DEBUG] All backup player types ad-laden' + (playerTypesToTry.includes('picture-by-picture') ? ' (picture-by-picture too)' : '') + ' — taking ' + resortType + ' as last-resort fallback (strip+recovery path will engage)');
                    }
                    backupPlayerType = resortType;
                    backupM3u8 = activeResortM3u8 || lastResortM3u8;
                    streamInfo.AllBackupsAdLaden = true;
                } else if (backupM3u8 && !backupPlaylistHasAds(backupM3u8)) {
                    streamInfo.AllBackupsAdLaden = false;
                }
                if (!backupM3u8 && fallbackM3u8) {
                    // Don't fall back to a type we've already marked contaminated this break.
                    // Without this guard, when all Source types go ad-laden mid-break the iteration
                    // ends with no clean commit AND fallbackM3u8 still pointing at FallbackPlayerType's
                    // ad-laden m3u8 — we'd silently re-commit the same contaminated site on every poll
                    // (no "Blocking ads" log because ActiveBackupPlayerType unchanged), and the user
                    // sees the full ad pod with no indication of failure. Better to leave backupM3u8
                    // null and let the "No ad-free backup stream found" log fire so it's visible.
                    if (streamInfo.LoggedBackupAdsByType && streamInfo.LoggedBackupAdsByType.has(FallbackPlayerType)) {
                        console.log('[AD DEBUG] Skipping fallback to ' + FallbackPlayerType + ' — marked contaminated this break (' + [...streamInfo.LoggedBackupAdsByType].join(', ') + ' all ad-laden)');
                    } else {
                        backupPlayerType = FallbackPlayerType;
                        backupM3u8 = fallbackM3u8;
                    }
                }
                // Stale-commit guard: multiple processM3U8 calls can be in flight concurrently for
                // the same streamInfo (one per m3u8 poll). If this backup search started during the
                // ad break but completed AFTER a later poll already ran the end-of-break reset
                // (IsShowingAd = false, ActiveBackupPlayerType = null), committing the backup here
                // would overwrite the cleared state and feed stale playlist data to the player,
                // causing buffer reconciliation failures and a forced reload. Check IsShowingAd
                // here to discard stale results.
                if (backupM3u8 && streamInfo.IsShowingAd) {
                    const backupSignedOut = useSignedOutBackupToken(streamInfo);
                    // Fork (68.21.0): the same type with the other kind of token is another session, numbered on its own
                    const backupChanged = streamInfo.ActiveBackupPlayerType != backupPlayerType || streamInfo.ActiveBackupSignedOut !== backupSignedOut;
                    if (backupChanged) {
                        // Switch diagnostic: where the backup playlist's newest segment sits relative to the
                        // native one. A backup that ends behind (negative offset) or with few segments makes the
                        // player wait for new segments after the swap — candidate cause of the ad-start freeze.
                        try {
                            const newestPdt = (m3u8) => {
                                const all = m3u8.match(/#EXT-X-PROGRAM-DATE-TIME:[^\n]+/g);
                                return all ? Date.parse(all[all.length - 1].substring(25)) : NaN;
                            };
                            const segCount = (m3u8) => (m3u8.match(/#EXTINF/g) || []).length;
                            // Media-sequence range (first..last): IVS may order segments by sequence number, so a
                            // backup numbered below the native playlist could look "already played" after the swap.
                            const seqRange = (m3u8) => {
                                const first = parseInt((m3u8.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
                                return isNaN(first) ? 'seq n/a' : 'seq ' + first + '..' + (first + segCount(m3u8) - 1);
                            };
                            const discSeq = (m3u8) => (m3u8.match(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/) || [])[1] || '0';
                            const fmt = (ms) => isNaN(ms) ? 'n/a' : new Date(ms).toISOString().substring(11, 23);
                            const nativePdt = newestPdt(textStr);
                            const backupPdt = newestPdt(backupM3u8);
                            const offset = (backupPdt - nativePdt) / 1000;
                            console.log('[AD DEBUG] Switch diag — backup (' + backupPlayerType + '): ' + segCount(backupM3u8) + ' segs, ' + seqRange(backupM3u8) + ', disc-seq ' + discSeq(backupM3u8) + ', newest ' + fmt(backupPdt) +
                                ' | native: ' + segCount(textStr) + ' segs, ' + seqRange(textStr) + ', disc-seq ' + discSeq(textStr) + ', newest ' + fmt(nativePdt) +
                                ' | backup newest ' + (isNaN(offset) ? 'n/a' : (offset >= 0 ? '+' : '') + offset.toFixed(1) + 's') + ' vs native');
                        } catch {}
                    }
                    // AlignBackupSequence: the backup playlist can be numbered differently from the native one
                    // (field: backup seq 10630..10643 vs native 10640..10654 with nearly equal PDTs). The player
                    // keys segments by media sequence, so a lower-numbered backup looks already played and nothing
                    // is appended until the backup numbers pass native — the buffer drains and playback freezes for
                    // 10-30s. Fix the offset once per switch by matching the newest segment of both playlists via
                    // PROGRAM-DATE-TIME (rounded down, so the first new backup segment overlaps instead of leaving a
                    // gap), then shift #EXT-X-MEDIA-SEQUENCE (and Twitch's LIVE-SEQUENCE) on every backup poll.
                    if (AlignBackupSequence) {
                        try {
                            if (backupChanged || streamInfo.BackupSequenceOffset === null) {
                                const alignment = getBackupSequenceOffset(textStr, backupM3u8);
                                const offset = alignment.offset;
                                const nativeInfo = alignment.nativeInfo;
                                const backupInfo = alignment.backupInfo;
                                streamInfo.BackupSequenceOffset = offset;
                                if (offset !== 0) {
                                    const below = Math.max(-(backupInfo.first + offset), 0);// segments that would be numbered below 0 are dropped by shiftMediaSequence
                                    console.log('[AD DEBUG] Aligning backup media sequence by ' + (offset > 0 ? '+' : '') + offset + ' (backup ' + backupInfo.first + '..' + backupInfo.last + ' → ' + Math.max(backupInfo.first + offset, 0) + '..' + Math.max(backupInfo.last + offset, 0) + ', native ' + nativeInfo.first + '..' + nativeInfo.last + ')' + (below > 0 ? ' — dropping the ' + below + ' oldest backup segments so no sequence number is below 0' : ''));
                                }
                            }
                            backupM3u8 = shiftMediaSequence(backupM3u8, streamInfo.BackupSequenceOffset);
                        } catch (err) {
                            console.log('[AD DEBUG] Backup sequence alignment failed: ' + err.message);
                        }
                    }
                    textStr = backupM3u8;
                    servedBackupType = backupPlayerType;
                    streamInfo.ActiveBackupWasClean = !backupPlaylistHasAds(backupM3u8);
                    streamInfo.LastCommittedBackupPlayerType = backupPlayerType;
                    if (backupChanged) {
                        streamInfo.ActiveBackupPlayerType = backupPlayerType;
                        streamInfo.ActiveBackupSignedOut = backupSignedOut;
                        const backupHasAds = backupPlaylistHasAds(backupM3u8);// Fork: an ad-laden commit is never pinned and says so in the log
                        if (!backupHasAds && backupPlayerType !== 'site-PS4') {
                            streamInfo.LastBreakPictureByPictureWon = backupPlayerType === 'picture-by-picture';// Fork (68.16.2); site-PS4 only covers prerolls, so it leaves this as it is
                        }
                        const warmStartedAt = streamInfo.BackupSessionStartedAt[backupPlayerType] || 0;
                        if (WarmBackup && backupPlayerType === 'autoplay' && !backupHasAds && warmStartedAt && warmStartedAt < streamInfo.AdBreakStartedAt && !streamInfo.LoggedWarmCleanThisBreak) {
                            streamInfo.LoggedWarmCleanThisBreak = true;
                            console.log('[AD DEBUG] Warm backup worked — the autoplay session started ' + Math.round((streamInfo.AdBreakStartedAt - warmStartedAt) / 1000) + 's before this break is clean, playing it at 360p');
                        }
                        const sourceQualityTypes = ['embed', 'site', 'popout'];
                        // Never pin 'autoplay'. PreferLowQualityBackup keeps autoplay as the LAST
                        // entry in playerTypesToTry so the iteration-end last-resort branch can
                        // commit it when all Source types are ad-laden. Pinning autoplay would
                        // move it to position 0, which makes the last-resort branch commit a
                        // different ad-laden Source type at the new last position instead — user
                        // gets a Source-tier ad-marked backup (strip+recovery path engages,
                        // freezes likely) instead of the intended 360p clean autoplay backup.
                        if (!backupHasAds && ((PinBackupPlayerType && backupPlayerType !== 'autoplay' && backupPlayerType !== 'picture-by-picture' && !parseBackupCandidate(backupPlayerType).hasPlatformSuffix) || sourceQualityTypes.includes(backupPlayerType))) {
                            streamInfo.PinnedBackupPlayerType = backupPlayerType;
                        }
                        console.log(`[AD DEBUG] Blocking${(streamInfo.IsMidroll ? ' midroll ' : ' ')}ads (${backupPlayerType}) — backup found in ${Date.now() - backupSearchStart}ms${backupColdTokenFetches > 0 ? ` (cold cache: ${backupColdTokenFetches} token fetch${backupColdTokenFetches > 1 ? 'es' : ''})` : ' (warm cache)'}${backupSignedOut ? ', signed-out token' : (streamInfo.SignedInBackupMode ? ', signed-in token (signed-out backups had ads)' : (BackupTokensSignedOut ? ', signed-in token (signed-out fallback)' : ''))}${backupSearchWaitMs >= 100 ? `, after waiting ${backupSearchWaitMs}ms for the previous search` : ''}`);
                        if (streamInfo.EscapeHatchFired) {
                            const qualityTier = (backupPlayerType === 'autoplay' || backupPlayerType.startsWith('picture-by-picture')) ? '360p' : 'Source';
                            console.log('[AD DEBUG] Post-escape backup: ' + backupPlayerType + ' (' + qualityTier + ') — recovered from sticky-path freeze');
                        } else if (backupHasAds) {
                            console.log('[AD DEBUG] Ad-laden backup committed (' + backupPlayerType + ') — no clean backup type right now, its ad segments are stripped');
                        } else if (backupPlayerType === 'autoplay' && PreferLowQualityBackup) {
                            const sourceTried = streamInfo.LoggedBackupAdsByType?.size || 0;
                            if (sourceTried === 0) {
                                console.log('[AD DEBUG] Autoplay backup committed — 360p pinned from prior break (PreferLowQualityBackup)');
                                // Fast-autoplay won without testing Source-tier — increment re-probe counter
                                streamInfo.FastAutoplayConsecutive = (streamInfo.FastAutoplayConsecutive || 0) + 1;
                            } else {
                                console.log('[AD DEBUG] Autoplay backup committed — 360p fallback after ' + sourceTried + ' Source type(s) ad-laden (PreferLowQualityBackup)');
                            }
                            // FastAutoplayFirstTry: only flag the channel as SSAI-uniform when 4 Source
                            // types were probed and all contaminated. The "0 sourceTried" case (pinned
                            // from prior break) doesn't add new information.
                            if (FastAutoplayFirstTry && sourceTried >= 4) {
                                streamInfo.LastBreakUsedEscapeHatch = true;
                                streamInfo.LoggedFastAutoplayThisBreak = true;// Fork (68.21.1): the reorder on this break's later polls is not a 'prior break' first try
                                // Full probe just ran — reset re-probe counter (we just tested Source-tier)
                                streamInfo.FastAutoplayConsecutive = 0;
                            }
                        } else if (backupPlayerType === 'site-PS4') {
                            console.log('[AD DEBUG] site-PS4 backup committed — full quality, clean on ' + (streamInfo.IsMidroll ? 'a stream-start ad' : 'a preroll'));
                        } else if (backupPlayerType === 'site-android' || backupPlayerType === 'picture-by-picture-android') {
                            console.log('[AD DEBUG] Android backup committed (' + backupPlayerType + ') — ' + (backupPlayerType === 'site-android' ? 'full quality' : '360p') + ', requested as Twitch\'s Android app (test, idea: Purple AdBlock 2.8.1)');
                        } else if (backupPlayerType === 'picture-by-picture') {
                            // Not a Source-tier win: leave the fast-autoplay state as it is
                            console.log('[AD DEBUG] Picture-by-picture backup committed — 360p, every other type (' + (streamInfo.LoggedBackupAdsByType ? [...streamInfo.LoggedBackupAdsByType].filter((t) => t !== 'picture-by-picture').join(', ') : 'none') + ') carried ads');
                        } else if (FastAutoplayFirstTry && backupPlayerType !== 'autoplay') {
                            // Source-tier type committed cleanly — channel recovered. Reset the
                            // SSAI-uniform signal so next break does normal iteration. Also reset
                            // the re-probe counter since we just got a Source-tier win.
                            streamInfo.LastBreakUsedEscapeHatch = false;
                            streamInfo.FastAutoplayConsecutive = 0;
                        }
                    }
                } else if (backupM3u8 && !streamInfo.IsShowingAd) {
                    console.log('[AD DEBUG] Discarded stale backup commit (' + backupPlayerType + ', ' + (Date.now() - backupSearchStart) + 'ms) — break ended during search');
                } else {
                    console.log('[AD DEBUG] No ad-free backup stream found — ads may leak. Tried: ' + playerTypesToTry.slice(startIndex).join(', '));
                }
            } finally {
                endBackupSearch(streamInfo, backupSearch);
            }
            // TODO: Improve hevc stripping. It should always strip when there is a codec mismatch (both ways)
            const stripEnhanced = isEnhanced && streamInfo.ModifiedM3U8;
            if (IsAdStrippingEnabled || stripEnhanced) {
                textStr = stripAdSegments(textStr, stripEnhanced, streamInfo);
            } else if (!backupM3u8) {
                console.log('[AD DEBUG] Ad stripping disabled and no backup — ads WILL show');
            }
            // Log reload outcome on the poll after early reload triggered
            if (streamInfo.EarlyReloadAwaitingResult) {
                streamInfo.EarlyReloadAwaitingResult = false;
                if (textStr.includes(',live') && streamInfo.IsStrippingAdSegments) {
                    console.log('[AD DEBUG] Early reload result: partial — some live segments returned');
                } else if (!streamInfo.IsStrippingAdSegments) {
                    console.log('[AD DEBUG] Early reload result: clean — freeze ended');
                    // Reset trigger flag so subsequent freezes within the same pod can re-fire (bounded by EarlyReloadCount/PodLength)
                    streamInfo.EarlyReloadTriggered = false;
                } else {
                    console.log('[AD DEBUG] Early reload result: still ads — continuing recovery loop');
                    streamInfo.EarlyReloadTriggered = false;
                }
            }
            // Early reload during prolonged freeze: if we've been looping recovery segments
            // for N+ polls (~Nx2s), trigger a reload to attempt fresh content. Bounded to one
            // reload per ad in the pod (e.g. 2-ad pod = up to 2 early reloads).
            const recoveryThin = (streamInfo.RecoverySegments?.length || 0) < 3;
            const maxEarlyReloads = recoveryThin ? Math.max(2, streamInfo.PodLength || 1) : Math.max(1, streamInfo.PodLength || 1);
            const effectiveThreshold = recoveryThin ? 1 : EarlyReloadPollThreshold;
            // Fork: a reload cannot help while every backup type carries ads (each new session starts with a preroll)
            let earlyReloadDue = EarlyReloadPollThreshold > 0 && (streamInfo.ConsecutiveAllStrippedPolls || 0) >= effectiveThreshold && !streamInfo.EarlyReloadTriggered && (streamInfo.EarlyReloadCount || 0) < maxEarlyReloads;
            // Fork (68.19.2, as ryanbr 68.5.97): right after the codec-swap reload the playlist the player is leaving is
            // all-stripped by design; that is the reload settling, not a freeze (field log v123: the extra early reload
            // was dropped as "player is paused" and the soft codec swap ended in Error #4000)
            const codecSwapSettling = earlyReloadDue && isCodecSwapSettling(streamInfo, Date.now());
            if (earlyReloadDue && !streamInfo.AllBackupsAdLaden && codecSwapSettling) {
                earlyReloadDue = false;
            }
            if (earlyReloadDue && streamInfo.AllBackupsAdLaden && !streamInfo.LoggedEarlyReloadSkipThisBreak) {
                streamInfo.LoggedEarlyReloadSkipThisBreak = true;
                console.log('[AD DEBUG] Early reload skipped — every backup type carries ads, a reload would only start another preroll; waiting for a clean backup or the end of the break');
            }
            if (earlyReloadDue && !streamInfo.AllBackupsAdLaden) {
                streamInfo.EarlyReloadTriggered = true;
                streamInfo.EarlyReloadAwaitingResult = true;
                streamInfo.EarlyReloadCount = (streamInfo.EarlyReloadCount || 0) + 1;
                streamInfo.EarlyReloadAtPoll = streamInfo.TotalAllStrippedPolls || streamInfo.ConsecutiveAllStrippedPolls;
                const reason = recoveryThin ? ' (thin recovery cache: ' + (streamInfo.RecoverySegments?.length || 0) + ' segments)' : '';
                console.log('[AD DEBUG] Early reload triggered — ' + streamInfo.ConsecutiveAllStrippedPolls + ' consecutive all-stripped polls' + reason + ' [' + streamInfo.EarlyReloadCount + '/' + maxEarlyReloads + ']');
                postMessage({ key: 'ReloadPlayer', kind: 'early' });
            }
        } else if (streamInfo.IsShowingAd) {
            // Mark first candidate-end timestamp on the first clean poll seen this break,
            // so the slow-path max-wait gate below can fire even if subsequent polls bounce
            // back to ad-marked. The bounce-tolerant haveAdTags reset keeps this alive
            // across short flips. Mirrors TTV-AB v6.6.7 #1.
            if (!streamInfo.PendingAdEndAt) {
                streamInfo.PendingAdEndAt = Date.now();
            }
            streamInfo.CleanPlaylistCount++;
            // Check if the current playlist has live segments — if not, backup stream is dead
            const hasLiveSegments = textStr.includes(',live');
            // Independent slow-path max-wait escalation — ends the visible ad cycle even when
            // marker bouncing keeps CleanPlaylistCount below threshold. Without this, the player
            // could be wedged on backup indefinitely on channels where Twitch flips markers
            // in/out faster than 3 consecutive clean polls can land. Mirrors TTV-AB v6.6.7 #4
            // ("Decoupled Slow-Path Recovery from Clean-Count").
            const adEndMaxWaitMs = 12000;
            const elapsedSinceCandidate = Date.now() - streamInfo.PendingAdEndAt;
            const slowPathReady = streamInfo.PendingAdEndAt > 0 && elapsedSinceCandidate >= adEndMaxWaitMs;
            // Require 3 consecutive clean polls before declaring ad-end. Previously only 1
            // when NumStrippedAdSegments === 0 (CSAI-only / backup-swap path) and 2 otherwise,
            // which let brief clean windows during ongoing breaks flip IsShowingAd false
            // prematurely on SSAI-uniform channels. TTV-AB hit the same false-positive at 2
            // probes and bumped to 3 in v6.6.7 ("Ad-End Re-Entry Stability") — Twitch can
            // serve a clean playlist mid-break before re-injecting markers, and 2 polls
            // (~4s) wasn't always enough to ride out the bounce.
            if (streamInfo.CleanPlaylistCount >= 3 || !hasLiveSegments || slowPathReady) {
                if (slowPathReady && streamInfo.CleanPlaylistCount < 3) {
                    console.log('[AD DEBUG] Slow-path ad-end escalation — ' + (streamInfo.AdEndBounceCount || 0) + ' marker bounces, ' + (elapsedSinceCandidate / 1000).toFixed(1) + 's since first clean poll');
                }
                if (!hasLiveSegments) {
                    console.log('[AD DEBUG] Backup stream has no live segments — forcing immediate reload');
                }
                const adBreakDurationSec = streamInfo.AdBreakStartedAt ? ((Date.now() - streamInfo.AdBreakStartedAt) / 1000).toFixed(1) : '?';
                console.log('[AD DEBUG] Finished blocking ads — stripped ' + streamInfo.NumStrippedAdSegments + ' ad segments, duration: ' + adBreakDurationSec + 's');
                if (streamInfo.TotalAllStrippedPolls > 0) {
                    const reloadInfo = streamInfo.EarlyReloadAtPoll ? ', early reload at poll ' + streamInfo.EarlyReloadAtPoll : '';
                    const wallClockFreeze = streamInfo.FreezeStartedAt ? ((Date.now() - streamInfo.FreezeStartedAt) / 1000).toFixed(1) + 's wall-clock' : 'unknown';
                    console.log('[AD DEBUG] Ad break stats: ' + streamInfo.TotalAllStrippedPolls + ' all-stripped polls, freeze duration: ' + wallClockFreeze + reloadInfo);
                }
                const hadStrippedSegments = streamInfo.NumStrippedAdSegments > 0;
                // Fork (68.21.4, from ryanbr 68.5.52, ryanbr/TwitchAdSolutions@6f14e0ae89f17945720fcb3333421cb9e612eccd): captured
                // before the teardown below zeroes TotalAllStrippedPolls. Read after the reset, the "freeze of <=2 polls" test in
                // cycleRescuedCleanly was always true (field log #36, v131: skipped the end-of-break reload after 34 all-stripped polls).
                const totalAllStrippedPolls = streamInfo.TotalAllStrippedPolls || 0;
                // Only count toward false-positive guard if the m3u8 lacked high-confidence ad markers.
                // Confirmed ads (with X-TV-TWITCH-AD-AD-SESSION-ID etc.) that produce 0 strips are real ads
                // we successfully avoided via clean backup — not false positives.
                if (!hadStrippedSegments && !streamInfo.HasConfirmedAdAttrs) {
                    streamInfo.ConsecutiveZeroStripBreaks++;
                    if (streamInfo.ConsecutiveZeroStripBreaks >= 3) {
                        console.log('[AD DEBUG] Warning: ' + streamInfo.ConsecutiveZeroStripBreaks + ' consecutive unconfirmed ad breaks with 0 segments stripped — possible false positive from ad signifiers');
                    }
                } else if (hadStrippedSegments || streamInfo.HasConfirmedAdAttrs) {
                    // Reset is symmetric with the increment guard above — any positive "break
                    // was handled cleanly" signal resets the false-positive history. Previously
                    // only stripped>0 reset the counter, which let stale suspicious history
                    // bleed across legitimately-handled backup-swap breaks (0 stripped + real
                    // ad attrs) and trigger the warning on partially-stale state.
                    streamInfo.ConsecutiveZeroStripBreaks = 0;
                }
                streamInfo.IsShowingAd = false;
                streamInfo.IsStrippingAdSegments = false;
                streamInfo.NumStrippedAdSegments = 0;
                streamInfo.ActiveBackupPlayerType = null;
                // Fork (68.21.1): a kind that only won after its own ad is not kept; the next break starts with the kind this one did
                if (streamInfo.SignedInBackupMode !== streamInfo.BackupLoginModeAtBreakStart && !streamInfo.BackupLoginWonAtOnce) {
                    switchBackupLogin(streamInfo);
                }
                streamInfo.ParkedBackupSessions = null;// Fork (68.21.0): the other kind's sessions had ads in this break
                if (streamInfo.LoggedSignedInBackupAdsByType) streamInfo.LoggedSignedInBackupAdsByType.clear();
                streamInfo.LoggedBackupLoginSwitchThisBreak = false;
                streamInfo.LoggedBackupLoginKeptThisBreak = false;
                streamInfo.LoggedBackupLoginWonThisBreak = false;
                streamInfo.RequestedAds?.clear?.();
                streamInfo.SpoofedAdIds?.clear?.();// New break = fresh ad-spoof dedup set
                streamInfo.FailedBackupPlayerTypes?.clear?.();
                if (streamInfo.LoggedBackupAdsByType) streamInfo.LoggedBackupAdsByType.clear();
                streamInfo.LoggedContamReorderThisBreak = false;
                streamInfo.CleanPlaylistCount = 0;
                streamInfo.PendingAdEndAt = 0;
                streamInfo.AdEndBounceCount = 0;
                streamInfo.ConsecutiveAllStrippedPolls = 0;
                streamInfo.EarlyReloadTriggered = false;
                streamInfo.EarlyReloadAwaitingResult = false;
                streamInfo.EarlyReloadAtPoll = 0;
                streamInfo.TotalAllStrippedPolls = 0;
                streamInfo.AllBackupsAdLaden = false;
                streamInfo.LoggedEarlyReloadSkipThisBreak = false;
                streamInfo.ActiveBackupWasClean = false;
                streamInfo.LoggedWarmAdsThisBreak = false;
                streamInfo.LoggedWarmCleanThisBreak = false;
                streamInfo.LoggedSitePs4ThisBreak = false;
                streamInfo.LoggedWholeBreakKeepThisBreak = false;
                streamInfo.LoggedFastPictureByPictureThisBreak = false;
                streamInfo.LoggedEarlyReloadAfterCodecSwapThisBreak = false;
                streamInfo.LoggedAndroidBackupsThisBreak = false;
                streamInfo.BackupSessionReplacedAt = Object.create(null);
                // Fork (68.18.0): ad-laden backup sessions belong to this break; the next break starts with new ones
                for (const type of Object.keys(streamInfo.BackupSessionAdSince)) {
                    streamInfo.BackupEncodingsM3U8Cache[type] = null;
                    delete streamInfo.BackupSessionAdSince[type];
                }
                streamInfo.LoggedNoRecoveryReplayThisBreak = false;
                streamInfo.LoggedBackupAdOverThisBreak = false;
                // Fork: recovery segments belong to this break; a later break must not replay them
                streamInfo.RecoverySegments = [];
                streamInfo.RecoveryStartSeq = undefined;
                streamInfo.RecoverySegmentsAt = 0;
                streamInfo.CsaiOnlyThisBreak = false;
                streamInfo.EscapeHatchFired = false;
                streamInfo.HasLoggedAdAttributes = false;
                streamInfo.HasLoggedUnknownSignifiers = false;
                streamInfo.LoggedFastAutoplayThisBreak = false;
                streamInfo.LoggedFastAutoplayReprobeThisBreak = false;
                streamInfo.LoggedLowQualityFirstThisBreak = false;
                streamInfo.BackupSequenceOffset = null;
                // CSAI-only ad break: no segments were stripped — skip reload entirely.
                if (!hadStrippedSegments) {
                    console.log('[AD DEBUG] CSAI-only ad break (stripped 0) — clearing backup without player action');
                    streamInfo.IsUsingModifiedM3U8 = false;
                    // Exception: if ANY backup was committed during this break (escape hatch
                    // or cycle rescue that didn't meet cycleRescuedCleanly criteria), the
                    // MediaSource buffer has accumulated mixed-source segments (backup-fetched
                    // via alternate player-type access token + native-fetched). Mixing can
                    // cause audio/video track timestamps to diverge, and without a reload the
                    // drift compounds across subsequent escape-hatch breaks. Force a hard reload
                    // to flush the MediaSource buffer + refresh the access token.
                    // For autoplay (360p) specifically, the reload also restores Source
                    // quality (autoplay-scoped token only serves 360p variant ladder).
                    if (streamInfo.LastCommittedBackupPlayerType) {
                        const isAutoplay = streamInfo.LastCommittedBackupPlayerType === 'autoplay' || streamInfo.LastCommittedBackupPlayerType.startsWith('picture-by-picture');
                        const reason = isAutoplay ? streamInfo.LastCommittedBackupPlayerType + ' (360p) — restoring Source quality' : streamInfo.LastCommittedBackupPlayerType + ' — flushing MediaSource to prevent A/V desync accumulation';
                        console.log('[AD DEBUG] End-of-break reload: ' + reason);
                        streamInfo.LastPlayerReload = Date.now();
                        if (!streamInfo.ReloadTimestamps) streamInfo.ReloadTimestamps = [];
                        streamInfo.ReloadTimestamps.push(Date.now());
                        postMessage({ key: 'ReloadPlayer', kind: 'early', endOfBreak: true });
                    }
                } else {
                // Auto-escalate cooldown: if 3+ reloads in last 5 min, triple the cooldown
                if (!streamInfo.ReloadTimestamps) streamInfo.ReloadTimestamps = [];
                streamInfo.ReloadTimestamps = streamInfo.ReloadTimestamps.filter(t => Date.now() - t < 300000);
                const recentReloads = streamInfo.ReloadTimestamps.filter(t => Date.now() - t < 300000).length;
                const effectiveCooldown = recentReloads >= 3 ? ReloadCooldownSeconds * 3 : ReloadCooldownSeconds;
                const tooSoonSinceLastReload = streamInfo.LastPlayerReload && (Date.now() - streamInfo.LastPlayerReload) < (effectiveCooldown * 1000);
                // Skip end-of-break reload when cycle rescue handled the break cleanly:
                // a freeze of ≤2 polls (~4s) was resolved by switching to a clean backup,
                // and no early reload was needed. The player is on a healthy backup stream
                // — reloading just to return to the canonical player type causes an unnecessary
                // ~1-2s loading circle.
                const cycleRescuedCleanly = streamInfo.CycleRescuedThisBreak &&
                    totalAllStrippedPolls <= 2 &&
                    (streamInfo.EarlyReloadCount || 0) === 0;
                if (cycleRescuedCleanly) {
                    console.log('[AD DEBUG] Cycle rescue handled the break cleanly — skipping end-of-break reload');
                }
                // Post-ad reload bypasses cooldown: it's a buffer flush tied to natural break
                // end, not a cascade-risk retry. The ad break cycle itself rate-limits this
                // path (once per break). Cooldown still gates buffer-monitor and other
                // cascade-risk paths that can fire repeatedly in-break.
                const shouldReload = streamInfo.IsUsingModifiedM3U8 || (ReloadPlayerAfterAd && hadStrippedSegments && !cycleRescuedCleanly);
                if (shouldReload) {
                    streamInfo.ReloadTimestamps.push(Date.now());
                    streamInfo.IsUsingModifiedM3U8 = false;
                    streamInfo.LastPlayerReload = Date.now();
                    // Hard reload when buffer may be dirty from strip or m3u8 modification —
                    // soft reload preserves the existing MediaSource buffer, and any
                    // timestamp weirdness from strip/BLANK_MP4/recovery injection persists
                    // across it, causing audio/video desync over time.
                    // Issue #129 mode D: when the break stripped NO segments (BackupSwapFirst CSAI swap),
                    // nothing was injected into the MediaSource, so the hard-reload flush is unnecessary and
                    // just pays the desktop black-screen + play-icon teardown — use a soft reload ('post-ad')
                    // there. Strip breaks stay hard ('early'). doTwitchPlayerTask maps 'post-ad' → soft.
                    const reloadKind = (SoftReloadNoStrip && !hadStrippedSegments) ? 'post-ad' : 'early';
                    postMessage({
                        key: 'ReloadPlayer',
                        kind: reloadKind,
                        endOfBreak: true
                    });
                } else {
                    if (tooSoonSinceLastReload) {
                        console.log('[AD DEBUG] Skipping reload — last reload was ' + ((Date.now() - streamInfo.LastPlayerReload) / 1000).toFixed(0) + 's ago (cooldown: ' + effectiveCooldown + 's' + (recentReloads >= 3 ? ', auto-escalated from ' + recentReloads + ' reloads in 5min' : '') + ')');
                    }
                    postMessage({
                        key: 'PauseResumePlayer'
                    });
                }
                }// end else (non-CSAI path)
            }
        }
        postMessage({
            key: 'UpdateAdBlockBanner',
            isMidroll: streamInfo.IsMidroll,
            hasAds: streamInfo.IsShowingAd,
            isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
            numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
            activeBackupPlayerType: streamInfo.ActiveBackupPlayerType,
            allBackupsAdLaden: streamInfo.IsShowingAd && streamInfo.AllBackupsAdLaden === true
        });
        if (servedBackupType) {
            streamInfo.LastServedBackupM3U8 = textStr;
            streamInfo.LastServedBackupType = servedBackupType;
            return textStr;
        }
        return alignReturnFromBackup(textStr, streamInfo);
    }
    function parseAttributes(str) {
        if (!str) return {};
        // Normalize: always pass only attribute section
        if (str.charCodeAt(0) === 35) { // '#'
            const idx = str.indexOf(':');
            if (idx !== -1) str = str.slice(idx + 1);
        }
        return Object.fromEntries(
            str.split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/)
            .filter(Boolean)
            .map(x => {
                const idx = x.indexOf('=');
                const key = x.substring(0, idx);
                const value = x.substring(idx + 1);
                const num = Number(value);
                return [key, Number.isNaN(num) ? value.startsWith('"') ? JSON.parse(value) : value : num];
            }));
    }
    // Request a playback access token from Twitch GQL using the given player type
    // Fork (68.16.0, StaggeredBackupSessions): decides whether an ad-laden backup session is kept on this poll.
    // Field log #36 (v116, midroll, 130s): every 60s all six ad-laden sessions were replaced and every new one
    // started with an ad of its own, so the log could not tell whether a kept session would have turned clean.
    // On a midroll outside the cold-start window, WholeBreakSessionTypes keep their session for the whole break
    // (only if its ads started in this break); the other types are still replaced after BackupSessionMaxAdAgeMs.
    // Prerolls and stream-start ads are unchanged (there a replacement after 60s was clean: field log #36, site-PS4).
    // Worker-serialized.
    function shouldKeepAdLadenSession(streamInfo, playerType, now) {
        if (!KeepBackupSessions) {
            return false;
        }
        const adSince = streamInfo.BackupSessionAdSince[playerType] || now;
        if (now - adSince < BackupSessionMaxAdAgeMs) {
            return true;
        }
        if (!StaggeredBackupSessions) {
            return false;
        }
        // A session whose ads started before this break is stale (field log, v120: ad-laden sessions of a preroll
        // were kept for 19 minutes and replaced only at the next break)
        if (streamInfo.AdBreakStartedAt && adSince < streamInfo.AdBreakStartedAt) {
            return false;
        }
        const coldStart = (now - (streamInfo.CreatedAt || 0)) < ColdStartWindowMs;
        if (streamInfo.IsMidroll && !coldStart && WholeBreakSessionTypes.includes(playerType)) {
            return true;
        }
        // Fork (68.18.0): one replacement per FreshProbeIntervalMs instead of every type at once every 60s. Five field
        // logs (#36, v117-v120): a new session was clean at the first replacement after Twitch's ad window ended
        // (61s, 62s, 66s, 180s), never earlier, so checking more often finds that moment sooner; replacing every type
        // at once only cost tokens (18 in 3 minutes).
        return (now - (streamInfo.LastFreshProbeAt || 0)) < FreshProbeIntervalMs;
    }
    // Fork (site-PS4, from ryanbr v68.5.21-68.5.23): split a backup candidate into the (playerType, platform)
    // pair Twitch expects. A candidate may carry a platform suffix, e.g. 'site-PS4': chardido/twizen-adblock
    // measured 'site' on platform ps4 clean at full quality on 41 of 41 channels with active prerolls
    // (2026-11-26) while every web form received the break. Shared by the token request and the usher URL so
    // both agree, which is how that measurement was taken. Worker-serialized.
    function parseBackupCandidate(candidate) {
        const raw = String(candidate || '');
        let playerType = raw;
        let platform = raw === 'autoplay' ? 'android' : 'web';
        const dash = raw.lastIndexOf('-');
        if (dash > 0) {
            const suffix = raw.slice(dash + 1).toLowerCase();
            if (suffix === 'ps4' || suffix === 'ps5' || suffix === 'android' || suffix === 'ios' || suffix === 'web') {
                platform = suffix;
                playerType = raw.slice(0, dash);
            }
        }
        return { playerType: playerType, platform: platform, hasPlatformSuffix: playerType !== raw };
    }
    // Fork (68.20.0, from ryanbr 68.5.124/68.5.126, ryanbr#370; fallback from xBandaku 68.5.56, #90, and TTV-AB 34-36):
    // backup tokens go out signed out unless that failed for this stream
    function useSignedOutBackupToken(streamInfo) {
        return BackupTokensSignedOut === true && !(streamInfo && (streamInfo.SignedInBackupFallback || streamInfo.SignedInBackupMode));
    }
    // Fork (68.21.4): one backup search per stream at a time. Field log #36 (v131, midroll, every signed-out and signed-in
    // type with ads): each search took 1-1.9s, so the player's next poll started its own search while the previous one ran,
    // and their switchBackupLogin calls flipped each other's token kind and session caches (the log said 'Signed-out backups
    // have ads too — staying with signed-in', and the kind of the committed backup changed on every poll). A poll waits for
    // the running search, at most maxWaitMs from its own arrival and from that search's start. When that runs out it gets
    // null and searches alongside, without switching the kind. A search older than BackupSearchStaleMs is taken over.
    // Worker-serialized.
    async function beginBackupSearch(streamInfo, maxWaitMs) {
        const arrivedAt = Date.now();
        let running;
        while ((running = streamInfo.BackupSearch)) {
            if (Date.now() - running.startedAt >= BackupSearchStaleMs) {
                break;
            }
            const left = Math.min(arrivedAt, running.startedAt) + maxWaitMs - Date.now();
            if (left <= 0) {
                return null;
            }
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, left);
                running.waiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
        const search = { startedAt: Date.now(), waiters: [] };
        streamInfo.BackupSearch = search;
        return search;
    }
    // Fork (68.21.4): ends a search begun by beginBackupSearch (null: one that ran alongside, nothing to end). Worker-serialized.
    function endBackupSearch(streamInfo, search) {
        if (!search) {
            return;
        }
        if (streamInfo.BackupSearch === search) {
            streamInfo.BackupSearch = null;
        }
        for (const resolve of search.waiters.splice(0)) {
            resolve();
        }
    }
    // Fork (68.21.0, SwitchBackupLogin; idea: TTV-AB 35.0.0): may the backup search try the other kind of token (signed out / signed in)?
    // Not with signed-out tokens off, and not after signed-out backups failed for this stream (subscriber-only channels).
    function mayTryOtherBackupLogin(streamInfo) {
        return SwitchBackupLogin === true && BackupTokensSignedOut === true && !streamInfo.SignedInBackupFallback;
    }
    // Fork (68.21.0): switch the stream's backups to the other kind of token. Each kind keeps its own sessions (a signed-out
    // and a signed-in 'autoplay' are different sessions with their own ads), so the caches of the current kind are parked
    // and the other kind's come back. Worker-serialized.
    function switchBackupLogin(streamInfo) {
        const parked = streamInfo.ParkedBackupSessions || { encodings: [], startedAt: Object.create(null), adSince: Object.create(null), replacedAt: Object.create(null) };
        streamInfo.ParkedBackupSessions = { encodings: streamInfo.BackupEncodingsM3U8Cache, startedAt: streamInfo.BackupSessionStartedAt, adSince: streamInfo.BackupSessionAdSince, replacedAt: streamInfo.BackupSessionReplacedAt };
        streamInfo.BackupEncodingsM3U8Cache = parked.encodings;
        streamInfo.BackupSessionStartedAt = parked.startedAt;
        streamInfo.BackupSessionAdSince = parked.adSince;
        streamInfo.BackupSessionReplacedAt = parked.replacedAt;
        streamInfo.SignedInBackupMode = !streamInfo.SignedInBackupMode;
        return streamInfo.SignedInBackupMode;
    }
    // Fork (68.20.0, idea: TTV-AB 36.0.0): a signed-out backup gets its own playback session instead of the page's play_session_id
    function applyBackupPlaySession(urlInfo, signedOut) {
        if (!signedOut) {
            return urlInfo;
        }
        let sessionId = '';
        const hex = '0123456789abcdef';
        for (let i = 0; i < 32; i++) {
            sessionId += hex.charAt(Math.floor(Math.random() * hex.length));
        }
        urlInfo.searchParams.set('play_session_id', sessionId);
        return urlInfo;
    }
    // Fork (68.20.0): counts signed-out backups that gave nothing usable (no token, usher 4xx, a media playlist without segments).
    // After SignedOutFailureLimit in a row the stream goes back to signed-in backup tokens (subscriber-only channels, #90).
    // Returns true when this failure switched the stream to signed-in tokens.
    function noteSignedOutBackupResult(streamInfo, usable, reason) {
        if (!useSignedOutBackupToken(streamInfo)) {
            return false;
        }
        if (usable) {
            streamInfo.SignedOutBackupFailures = 0;
            return false;
        }
        streamInfo.SignedOutBackupFailures = (streamInfo.SignedOutBackupFailures || 0) + 1;
        if (streamInfo.SignedOutBackupFailures < SignedOutFailureLimit) {
            return false;
        }
        streamInfo.SignedInBackupFallback = true;
        streamInfo.BackupEncodingsM3U8Cache = [];
        streamInfo.BackupSessionStartedAt = {};
        streamInfo.BackupSessionAdSince = {};
        console.log('[AD DEBUG] Signed-out backups gave nothing usable ' + streamInfo.SignedOutBackupFailures + ' times in a row (last: ' + reason + ') — backup tokens are requested signed in for this stream');
        return true;
    }
    function getAccessToken(channelName, candidate, signedOut) {
        const parsed = parseBackupCandidate(candidate);
        const playerType = parsed.playerType;
        const body = {
            operationName: 'PlaybackAccessToken',
            variables: {
                isLive: true,
                login: channelName,
                isVod: false,
                vodID: "",
                playerType: playerType,
                platform: parsed.platform
            },
            extensions: {
                persistedQuery: {
                    version:1,
                    sha256Hash:"ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9"
                }
            }
        };
        return gqlRequest(body, signedOut === true);
    }
    // Send a GQL request to Twitch via the main thread (workers can't make credentialed requests)
    function gqlRequest(body, signedOut) {
        if (!GQLDeviceID) {
            GQLDeviceID = '';
            const dcharacters = 'abcdefghijklmnopqrstuvwxyz0123456789';
            const dcharactersLength = dcharacters.length;
            for (let i = 0; i < 32; i++) {
                GQLDeviceID += dcharacters.charAt(Math.floor(Math.random() * dcharactersLength));
            }
        }
        let headers = {
            'Client-ID': ClientID,
            'X-Device-Id': GQLDeviceID,
            'Authorization': AuthorizationHeader,
            ...(ClientIntegrityHeader && {'Client-Integrity': ClientIntegrityHeader}),
            ...(ClientVersion && {'Client-Version': ClientVersion}),
            ...(ClientSession && {'Client-Session-Id': ClientSession})
        };
        if (signedOut) {
            // Fork (68.20.0, from ryanbr 68.5.124): what a signed-out viewer sends. No login, no integrity token, no
            // Client-Session-Id (the signed-in page's session), and a separate random device id. The request goes out
            // without cookies (cross-origin, default credentials), so dropping the headers is enough.
            if (!SignedOutDeviceID) {
                SignedOutDeviceID = '';
                const sChars = 'abcdefghijklmnopqrstuvwxyz0123456789';
                for (let i = 0; i < 32; i++) {
                    SignedOutDeviceID += sChars.charAt(Math.floor(Math.random() * sChars.length));
                }
            }
            headers = {
                'Client-ID': ClientID,
                'X-Device-Id': SignedOutDeviceID,
                ...(ClientVersion && {'Client-Version': ClientVersion})
            };
        }
        return new Promise((resolve, reject) => {
            const requestId = Math.random().toString(36).substring(2, 15);
            const fetchRequest = {
                id: requestId,
                url: 'https://gql.twitch.tv/gql',
                options: {
                    method: 'POST',
                    body: JSON.stringify(body),
                    headers
                }
            };
            const timeoutId = setTimeout(() => {
                if (pendingFetchRequests.has(requestId)) {
                    pendingFetchRequests.delete(requestId);
                    reject(new Error('FetchRequest timed out'));
                }
            }, 15000);
            pendingFetchRequests.set(requestId, {
                resolve,
                reject,
                timeoutId
            });
            postMessage({
                key: 'FetchRequest',
                value: fetchRequest
            });
        });
    }
    let playerForMonitoringBuffering = null;
    let driftCatchUpInterval = null;
    let driftCatchUpTimeout = null;
    function startDriftCorrection(videoElement) {
        if (DriftCorrectionRate <= 1) return;
        if (driftCatchUpInterval) { clearInterval(driftCatchUpInterval); driftCatchUpInterval = null; }
        if (driftCatchUpTimeout) { clearTimeout(driftCatchUpTimeout); driftCatchUpTimeout = null; }
        videoElement.playbackRate = DriftCorrectionRate;
        console.log('[AD DEBUG] Drift correction: catching up at ' + DriftCorrectionRate + 'x');
        driftCatchUpInterval = setInterval(() => {
            try {
                const vid = getPlayerVideoElement();
                if (vid && vid.buffered.length > 0) {
                    if (vid.buffered.end(vid.buffered.length - 1) - vid.currentTime <= 1) {
                        vid.playbackRate = 1.0;
                        console.log('[AD DEBUG] Drift correction complete — resumed normal playback speed');
                        clearInterval(driftCatchUpInterval); driftCatchUpInterval = null;
                        if (driftCatchUpTimeout) { clearTimeout(driftCatchUpTimeout); driftCatchUpTimeout = null; }
                    }
                }
            } catch { clearInterval(driftCatchUpInterval); driftCatchUpInterval = null; }
        }, 500);
        driftCatchUpTimeout = setTimeout(() => {
            try { videoElement.playbackRate = 1.0; } catch {}
            if (driftCatchUpInterval) { clearInterval(driftCatchUpInterval); driftCatchUpInterval = null; }
            driftCatchUpTimeout = null;
        }, 30000);
    }
    const playerBufferState = {
        channelName: null,
        hasStreamStarted: false,
        position: 0,
        positionBaselineStale: false,// Fork (68.21.3, from ryanbr 68.5.31): set while hidden; the first visible tick skips the jump comparison
        bufferedPosition: 0,
        bufferDuration: 0,
        numSame: 0,
        fixAttempts: 0,
        lastFixTime: 0,
        isLive: true,
        lastBackupSwitchAt: 0,
        lastReloadAt: 0,
        recoveryReloadUsed: false,
        userPauseIntent: false,
        loggedPauseIntent: false,
        weJustPaused: 0,
        inAdBreak: false,
        vaftEverUnmuted: false,
        userMuteIntent: false,// set when the player <video> is muted within 1.5s of input aimed at the player (the user's own mute)
        lastUserInputAt: 0,
        lastOwnMuteAt: 0,// vaft's own pre-mute on a hard reload, so trackUserMuteIntent does not take it for the user's
        lastReloadDesc: '',// 'hard|soft, <kind>' of the last reload, for the player error diagnostic
        lastDroppedReloadLogAt: 0,
        allBackupsAdLaden: false// the worker found no clean backup type in this break: no loading-circle reload (it would only start another preroll)
    };
    // Poll the player state to detect and fix buffering caused by ad stream switching
    // Switch playback diagnostic. Samples the player's <video> every 250ms for 20s after an ad-start
    // or ad-end transition and logs how long the playhead stood still, when it first moved again,
    // the smallest buffer ahead of the playhead and a compact sample trail. Also counts decoded video
    // frames: a playhead that advances (audio clock running) while totalVideoFrames does not is a
    // frozen picture with sound, which the playhead check alone cannot see. Logging only.
    let switchDiagTimer = null;
    function startSwitchPlaybackDiag(label) {
        if (switchDiagTimer) {
            clearInterval(switchDiagTimer);
            switchDiagTimer = null;
        }
        const startedAt = Date.now();
        const tickMs = 250;
        let lastTime = null;
        let frozenMs = 0;
        let runMs = 0;
        let longestRunMs = 0;
        let firstResumeMs = null;
        let minAhead = Infinity;
        let ticks = 0;
        let lastFrames = null;
        let lastTrailFrames = null;
        let pictureFrozenMs = 0;
        let pictureRunMs = 0;
        let longestPictureRunMs = 0;
        const trail = [];
        switchDiagTimer = setInterval(() => {
            ticks++;
            const elapsed = Date.now() - startedAt;
            let video = null;
            try { video = getPlayerVideoElement(); } catch {}
            if (video) {
                const t = video.currentTime;
                let ahead = 0;
                try {
                    for (let i = 0; i < video.buffered.length; i++) {
                        if (video.buffered.start(i) <= t + 0.1 && video.buffered.end(i) > t) {
                            ahead = video.buffered.end(i) - t;
                            break;
                        }
                    }
                } catch {}
                if (ahead < minAhead) minAhead = ahead;
                let frames = null;
                try { frames = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : null; } catch {}
                if (lastTime !== null && frames !== null && lastFrames !== null) {
                    // Playhead advancing but no new decoded frames = frozen picture (audio still playing).
                    // A frame counter that went down means a new media element/instance — not a freeze.
                    if (!video.paused && t > lastTime + 0.05 && frames === lastFrames) {
                        pictureFrozenMs += tickMs;
                        pictureRunMs += tickMs;
                        if (pictureRunMs > longestPictureRunMs) longestPictureRunMs = pictureRunMs;
                    } else {
                        pictureRunMs = 0;
                    }
                }
                lastFrames = frames;
                if (lastTime !== null) {
                    const advancing = !video.paused && t > lastTime + 0.05;
                    if (advancing) {
                        if (firstResumeMs === null && frozenMs > 0) firstResumeMs = elapsed;
                        runMs = 0;
                    } else {
                        frozenMs += tickMs;
                        runMs += tickMs;
                        if (runMs > longestRunMs) longestRunMs = runMs;
                    }
                }
                lastTime = t;
                if (ticks % 2 === 0) {
                    const frameDelta = frames !== null && lastTrailFrames !== null ? frames - lastTrailFrames : null;
                    lastTrailFrames = frames;
                    trail.push((elapsed / 1000).toFixed(1) + 's:rs' + video.readyState + '/' + ahead.toFixed(1) + (frameDelta !== null ? '/f' + frameDelta : '') + (video.paused ? 'P' : ''));
                }
            } else if (ticks % 2 === 0) {
                trail.push((elapsed / 1000).toFixed(1) + 's:no-video');
            }
            if (elapsed >= 20000) {
                clearInterval(switchDiagTimer);
                switchDiagTimer = null;
                console.log('[AD DEBUG] Playback diag (' + label + ') — frozen ' + (frozenMs / 1000).toFixed(2) + 's of 20s, longest freeze ' + (longestRunMs / 1000).toFixed(2) + 's' +
                    (firstResumeMs !== null ? ', playhead moving again at +' + (firstResumeMs / 1000).toFixed(2) + 's' : '') +
                    ', min buffer ahead ' + (minAhead === Infinity ? 'n/a' : minAhead.toFixed(2) + 's') +
                    ', picture frozen while playhead moved ' + (pictureFrozenMs / 1000).toFixed(2) + 's (longest ' + (longestPictureRunMs / 1000).toFixed(2) + 's)');
                console.log('[AD DEBUG] Playback diag trail (' + label + ', time:readyState/bufferAhead/framesDecodedSinceLastSample[P=paused]): ' + trail.join(' '));
            }
        }, tickMs);
    }
    // Ad watchdog (diagnostic only). Twitch shows its own ad UI (ad label / countdown) whenever its player
    // plays an ad. If that UI is visible while vaft has no ad break, the ad reached the player by a path vaft
    // does not observe (field report: midroll with countdown, stream audio gone, no [AD DEBUG] line at all).
    // Once per appearance, log a snapshot: matched element and text, every <video>/<iframe> with its source
    // host, whether the player's worker is hooked, and the hosts requested in the last 30s on the main thread
    // (PerformanceObserver ring buffer) and in the hooked worker (RecentWorkerRequests, fetched by message).
    // Read-only: nothing is hidden, reloaded or blocked. Detection selectors may be broad because they only read,
    // but a match needs visible text: an empty element that stays on screen (field log: "ax-overlay", present
    // on every page load) would otherwise use up the once-per-appearance log before a real ad shows up.
    const AdWatchdogSelectors = [
        '[data-a-target="video-ad-label"]',
        '[data-a-target="video-ad-countdown"]',
        '[data-test-selector="ad-banner-default-id"]',
        '[data-a-target*="video-ad"]',
        '[data-test-selector*="video-ad"]'
    ];
    const adWatchdogState = {
        visibleSince: 0,
        lastSeenAt: 0,
        logged: false,
        awaitingWorker: false,
        workerTimer: null,
        observerStarted: false
    };
    const recentMainRequests = [];// { t, u } — last 300 main-thread resource loads
    function startAdWatchdogRequestLog() {
        if (adWatchdogState.observerStarted) return;
        adWatchdogState.observerStarted = true;
        try {
            new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                    const u = describeRequestUrl(entry.name);
                    if (!u) continue;
                    recentMainRequests.push({ t: Math.round(performance.timeOrigin + entry.startTime), u: u });
                    if (recentMainRequests.length > 300) recentMainRequests.shift();
                }
            }).observe({ type: 'resource', buffered: true });// buffered: include loads since page start
        } catch (err) {
            console.log('[AD DEBUG] Ad watchdog: request log unavailable (' + err.message + ')');
        }
    }
    // Requests of the last windowMs grouped by host, most recent host first: "host ×count: /path , /path".
    // Up to 2 sample paths per host (newest first) and the number of further distinct paths, so a busy
    // chat (emote images) or a run of video segments takes one entry instead of pushing everything else
    // out. Entries are appended when a request completes, so the buffer is not strictly time-ordered.
    function summarizeRecentRequests(entries, now, windowMs, maxHosts) {
        const hosts = new Map();
        for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (!entry || typeof entry.u !== 'string' || now - entry.t > windowMs) continue;
            const slash = entry.u.indexOf('/');
            const host = slash === -1 ? entry.u : entry.u.slice(0, slash);
            let group = hosts.get(host);
            if (!group) hosts.set(host, group = { count: 0, paths: new Set() });
            group.count++;
            group.paths.add(slash === -1 ? '/' : entry.u.slice(slash));
        }
        const result = [];
        for (const [host, group] of hosts) {
            if (result.length >= maxHosts) {
                result.push('+' + (hosts.size - maxHosts) + ' more hosts');
                break;
            }
            const paths = [...group.paths];
            result.push(host + ' ×' + group.count + ': ' + paths.slice(0, 2).join(' , ') + (paths.length > 2 ? ' (+' + (paths.length - 2) + ' more paths)' : ''));
        }
        return result;
    }
    // Text fallback for when Twitch renames the attributes above. Field report (English UI):
    // "<channel> is taking an ad break; stick around to support the stream! Ad (0:02)" + an "Ad" badge.
    const AdWatchdogTextPattern = /taking an ad break|\bAd \(\d{1,2}:\d{2}\)|Werbepause|\bWerbung \(\d{1,2}:\d{2}\)/;
    function findVisibleAdUi() {
        const describe = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100);
        for (const selector of AdWatchdogSelectors) {
            for (const el of document.querySelectorAll(selector)) {
                const text = describe(el);
                if (text && el.getClientRects && el.getClientRects().length > 0) {
                    return { selector: selector, text: text };
                }
            }
        }
        // Only the player subtree is searched; textContent needs no layout, the walk runs only on a hit
        const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
        if (!root || !AdWatchdogTextPattern.test(root.textContent || '')) return null;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const el = node.parentElement;
            if (el && AdWatchdogTextPattern.test(node.nodeValue) && el.getClientRects().length > 0) {
                const attrs = ['data-a-target', 'data-test-selector', 'class'].map((a) => el.getAttribute(a) ? a + '="' + String(el.getAttribute(a)).slice(0, 60) + '"' : '').filter(Boolean);
                return { selector: 'text match <' + el.tagName.toLowerCase() + (attrs.length ? ' ' + attrs.join(' ') : '') + '>', text: describe(el.parentElement || el) };
            }
        }
        return null;
    }
    function describeMediaElements() {
        const playerVideo = (() => { try { return getPlayerVideoElement(); } catch { return null; } })();
        const videos = [...document.querySelectorAll('video')].map((v) => {
            const src = v.currentSrc || v.src || '';
            // No src but a srcObject: MediaSourceHandle (MSE in the worker) or MediaStream
            const host = src.startsWith('blob:') ? 'blob' : (describeRequestUrl(src) || (src ? 'other' : (v.srcObject ? 'srcObject:' + (v.srcObject.constructor?.name || 'object') : 'none')));
            return (v === playerVideo ? 'PLAYER ' : '') + host + ' ' + v.clientWidth + 'x' + v.clientHeight + (v.paused ? ' paused' : ' playing') + (v.muted ? ' muted' : '');
        });
        const iframes = [...document.querySelectorAll('iframe')].filter((f) => f.getClientRects().length > 0).map((f) => (describeRequestUrl(f.src) || 'about:blank') + ' ' + f.clientWidth + 'x' + f.clientHeight);
        return { videos: videos, iframes: iframes };
    }
    function checkAdWatchdog(player) {
        try {
            startAdWatchdogRequestLog();
            const ui = findVisibleAdUi();
            const now = Date.now();
            if (!ui) {
                // Re-arm once the ad UI has been gone for 10s (next ad, next log)
                if (adWatchdogState.logged && now - adWatchdogState.lastSeenAt > 10000) {
                    adWatchdogState.logged = false;
                    adWatchdogState.visibleSince = 0;
                }
                return;
            }
            adWatchdogState.lastSeenAt = now;
            if (!adWatchdogState.visibleSince) adWatchdogState.visibleSince = now;
            if (adWatchdogState.logged) return;
            adWatchdogState.logged = true;
            const worker = player?.core?.worker;
            const hooked = worker ? (hookedTwitchWorkers.has(worker) ? 'hooked' : 'NOT hooked') : 'unknown';
            const media = describeMediaElements();
            const vaftState = playerBufferState.inAdBreak ? 'vaft IS blocking an ad break (ad UI shown anyway)' : 'vaft saw NO ad break';
            console.log('[AD DEBUG] Ad watchdog — Twitch ad UI visible, ' + vaftState + ' | element ' + ui.selector + ' "' + ui.text + '" | player worker ' + hooked);
            console.log('[AD DEBUG] Ad watchdog — videos: ' + (media.videos.join(' ; ') || 'none') + ' | iframes: ' + (media.iframes.join(' ; ') || 'none'));
            console.log('[AD DEBUG] Ad watchdog — main-thread requests (last 30s): ' + (summarizeRecentRequests(recentMainRequests, now, 30000, 20).join(' | ') || 'none'));
            adWatchdogState.awaitingWorker = true;
            clearTimeout(adWatchdogState.workerTimer);
            adWatchdogState.workerTimer = setTimeout(() => {
                if (adWatchdogState.awaitingWorker) {
                    adWatchdogState.awaitingWorker = false;
                    console.log('[AD DEBUG] Ad watchdog — worker requests: no answer from the player worker');
                }
            }, 2000);
            // Ask the player's own worker when it is hooked: twitchWorkers only holds the most recently
            // constructed worker, and Twitch constructs more than one per page.
            if (worker && hookedTwitchWorkers.has(worker)) {
                worker.postMessage({ key: 'GetRecentRequests' });
            } else {
                postTwitchWorkerMessage('GetRecentRequests');
            }
        } catch (err) {
            console.log('[AD DEBUG] Ad watchdog failed: ' + err.message);
        }
    }
    function logAdWatchdogWorkerRequests(entries) {
        if (!adWatchdogState.awaitingWorker) return;
        adWatchdogState.awaitingWorker = false;
        clearTimeout(adWatchdogState.workerTimer);
        const list = Array.isArray(entries) ? summarizeRecentRequests(entries, Date.now(), 30000, 20) : [];
        console.log('[AD DEBUG] Ad watchdog — worker requests (last 30s): ' + (list.join(' | ') || 'none'));
    }
    // Player error recovery. Field log (v108, HEVC stream): the soft reload that moves the player onto the
    // AVC variant list at ad start failed inside the player 6 ms later ("Player stopping playback - error
    // Player:2 (ErrorNotSupported code 0 - No playable format)"), Twitch showed "(Error #4000)", and the hard
    // 'early' reload the worker asked for 390 ms later was dropped because the player was paused. Nothing
    // acts on a paused player, so it stayed dead until the user reloaded the page.
    // When Twitch's error overlay (#1000/#2000/#3000/#4000) has been up for 2s and vaft itself reloaded the
    // player in the last 60s or is blocking an ad break, replace the player once (hard reload, new access
    // token). Limits: 15s between attempts, two per 10 minutes, then one "giving up" line per 10 minutes.
    // Errors that have nothing to do with vaft are logged but left alone.
    // Opt-out: twitchAdSolutions_errorRecovery=false.
    const PlayerErrorPattern = /(?:Error|Fehler)\s*#([1-4]000)\b/;
    const playerErrorState = {
        enabled: true,
        firstSeenAt: 0,
        logged: false,
        recoveries: [],// timestamps of the recovery reloads of the last 10 minutes
        gaveUpAt: 0
    };
    function findPlayerErrorCode() {
        const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
        const match = root ? PlayerErrorPattern.exec(root.textContent || '') : null;
        return match ? match[1] : null;
    }
    // Decision only (no side effects besides its own bookkeeping): null, or { reload, log }
    function planPlayerErrorRecovery(code, now, errorVisibleMs, sinceVaftReloadMs, inAdBreak) {
        if (!playerErrorState.enabled || !code) return null;
        if (!(sinceVaftReloadMs <= 60000) && !inAdBreak) return null;
        if (errorVisibleMs < 2000) return null;
        const recoveries = playerErrorState.recoveries;
        while (recoveries.length > 0 && now - recoveries[0] > 600000) {
            recoveries.shift();
        }
        if (recoveries.length > 0 && now - recoveries[recoveries.length - 1] < 15000) return null;
        if (recoveries.length >= 2) {
            if (now - playerErrorState.gaveUpAt < 600000) return null;
            playerErrorState.gaveUpAt = now;
            return { reload: false, log: '[AD DEBUG] Player error #' + code + ' is still there after 2 recovery reloads in 10 minutes — giving up for now. Refresh the tab (F5) and report this log' };
        }
        recoveries.push(now);
        return { reload: true, log: '[AD DEBUG] Player error #' + code + ' after a vaft reload or during an ad break — replacing the player (' + recoveries.length + '/2 in 10 minutes). Opt-out: twitchAdSolutions_errorRecovery=false' };
    }
    function checkPlayerErrorRecovery() {
        try {
            const code = findPlayerErrorCode();
            if (!code) {
                playerErrorState.firstSeenAt = 0;
                playerErrorState.logged = false;
                return;
            }
            const now = Date.now();
            if (!playerErrorState.firstSeenAt) playerErrorState.firstSeenAt = now;
            const sinceReloadMs = playerBufferState.lastReloadAt ? now - playerBufferState.lastReloadAt : Infinity;
            if (!playerErrorState.logged) {
                playerErrorState.logged = true;
                console.log('[AD DEBUG] Player error #' + code + ' shown — last vaft reload: ' +
                    (playerBufferState.lastReloadAt ? (sinceReloadMs / 1000).toFixed(1) + 's ago (' + (playerBufferState.lastReloadDesc || 'unknown') + ')' : 'none') +
                    ', ad break: ' + (playerBufferState.inAdBreak ? 'yes' : 'no'));
            }
            const plan = planPlayerErrorRecovery(code, now, now - playerErrorState.firstSeenAt, sinceReloadMs, playerBufferState.inAdBreak === true);
            if (plan) {
                console.log(plan.log);
                if (plan.reload) {
                    doTwitchPlayerTask(false, true, 'error-recovery');
                }
            }
        } catch (err) {
            console.log('[AD DEBUG] Player error check failed: ' + err.message);
        }
    }
    // Unhooked-worker recovery. The userscript manager can inject vaft after Twitch has already
    // constructed its player worker (document-start is not guaranteed). That worker never runs
    // hookWorkerFetch, so no ad break is ever detected and SSAI ads play unblocked for the whole
    // page session — the only symptom is the missing "Worker intercepted" log. When the active
    // player's worker is not one we hooked and playback has been running for a few seconds,
    // hard-reload the player once: a new media player instance constructs a new worker, which
    // goes through the hooked constructor. Mirrors GosuDRM/TTV-AB 25.0.2 (_restartPlayerStartedBeforeHooks).
    const unhookedWorkerState = {
        worker: null,
        firstSeenAt: 0,
        reloads: 0,
        loggedGiveUp: false,
        loggedNoWorkerRef: false
    };
    // Field log (v68.8.1): two player reloads both left the worker unhooked. A player reload only helps when
    // Twitch constructs the new worker through window.Worker; when Twitch's player code captured the native
    // Worker constructor before vaft replaced it, every new worker bypasses the hook and only a page reload
    // (with vaft injected in time) fixes it. So: one player reload, then one page reload per 10 minutes per tab
    // (sessionStorage guard against reload loops). Opt-out of the page reload: twitchAdSolutions_unhookedPageReload=false.
    const MaxUnhookedWorkerReloads = 1;// per page load
    const UnhookedPageReloadKey = 'twitchAdSolutions_unhookedPageReloadAt';
    const UnhookedPageReloadMinIntervalMs = 10 * 60 * 1000;
    function tryUnhookedPageReload() {
        try {
            if (localStorage.getItem('twitchAdSolutions_unhookedPageReload') === 'false') {
                return 'disabled via twitchAdSolutions_unhookedPageReload=false';
            }
            const lastAt = parseInt(sessionStorage.getItem(UnhookedPageReloadKey)) || 0;
            if (Date.now() - lastAt < UnhookedPageReloadMinIntervalMs) {
                return 'already reloaded this tab ' + Math.round((Date.now() - lastAt) / 1000) + 's ago';
            }
            sessionStorage.setItem(UnhookedPageReloadKey, String(Date.now()));
        } catch (err) {
            return 'storage unavailable (' + err.message + ')';
        }
        console.log('[AD DEBUG] Player worker still not hooked after ' + MaxUnhookedWorkerReloads + ' player reload — reloading the page once so vaft can hook the new worker');
        location.reload();
        return null;
    }
    function checkUnhookedPlayerWorker(player) {
        try {
            const worker = player?.core?.worker;
            const video = player?.getHTMLVideoElement?.();
            if (player?.core && !worker && !unhookedWorkerState.loggedNoWorkerRef) {
                // Diagnostic only: without core.worker this check cannot run (Twitch renamed the field)
                unhookedWorkerState.loggedNoWorkerRef = true;
                console.log('[AD DEBUG] player.core.worker not found — unhooked-worker check inactive');
            }
            if (!worker || typeof worker.postMessage !== 'function' || hookedTwitchWorkers.has(worker) ||
                !video || !video.isConnected || video.readyState < 1 || video.paused || video.ended ||
                isDocumentHidden() || document.pictureInPictureElement || playerBufferState.userPauseIntent) {
                unhookedWorkerState.worker = null;
                unhookedWorkerState.firstSeenAt = 0;
                return;
            }
            if (unhookedWorkerState.worker !== worker) {
                unhookedWorkerState.worker = worker;
                unhookedWorkerState.firstSeenAt = Date.now();
                return;
            }
            if (Date.now() - unhookedWorkerState.firstSeenAt < 5000) {
                return;
            }
            if (unhookedWorkerState.reloads >= MaxUnhookedWorkerReloads) {
                if (!unhookedWorkerState.loggedGiveUp) {
                    unhookedWorkerState.loggedGiveUp = true;
                    const skipped = tryUnhookedPageReload();
                    if (skipped) {
                        console.log('[AD DEBUG] Player worker still not hooked after ' + MaxUnhookedWorkerReloads + ' player reload, page reload skipped (' + skipped + ') — ads will not be blocked on this page, refresh the tab (F5)');
                    }
                }
                return;
            }
            unhookedWorkerState.reloads++;
            unhookedWorkerState.firstSeenAt = Date.now();
            console.log('[AD DEBUG] Player worker was created before vaft loaded (not hooked) — hard-reloading player so ad blocking applies (' + unhookedWorkerState.reloads + '/' + MaxUnhookedWorkerReloads + ')');
            doTwitchPlayerTask(false, true, 'worker-recovery');
        } catch (err) {
            console.log('[AD DEBUG] Unhooked-worker check failed: ' + err.message);
        }
    }
    // Buffer monitor scheduling. Exactly one tick is ever pending: scheduleMonitorTick() replaces the pending
    // tick instead of adding one. Upstream scheduled the next tick at the end of every tick, and the tab-return
    // handler ran an extra tick, which scheduled its own next tick too: every return to the tab started one more
    // polling chain that never ended (ryanbr/TwitchAdSolutions#267: 11 chains after 10 tab returns). Parallel
    // chains also run ticks milliseconds apart, so the playhead looks frozen and the stall counter reaches its
    // threshold far too early. Each tick first schedules the next one at the normal delay (an exception inside
    // the tick can no longer end the chain) and replaces it with the visibility-aware delay at its end.
    let monitorTickTimer = null;
    function scheduleMonitorTick(delayMs) {
        clearTimeout(monitorTickTimer);
        monitorTickTimer = setTimeout(monitorPlayerBuffering, delayMs);
    }
    // Run a tick 100ms after the tab becomes visible, so stalls are caught fast on return. It replaces the
    // pending tick, so it does not start a second chain.
    function hookMonitorVisibility() {
        if (typeof document === 'undefined' || hookMonitorVisibility.done) return;
        hookMonitorVisibility.done = true;
        document.addEventListener('visibilitychange', () => {
            if (!isDocumentHidden()) {
                scheduleMonitorTick(100);
            }
        });
    }
    function monitorPlayerBuffering() {
        // Safety net: the next tick is scheduled before anything in this one can throw (see scheduleMonitorTick)
        scheduleMonitorTick(PlayerBufferingDelay);
        // Fresh player lookup every tick (avoids stale ref when Twitch restarts its own player)
        playerForMonitoringBuffering = null;
        {
            const playerAndState = getPlayerAndState();
            if (playerAndState && playerAndState.player && playerAndState.state) {
                playerForMonitoringBuffering = {
                    player: playerAndState.player,
                    state: playerAndState.state
                };
                checkUnhookedPlayerWorker(playerAndState.player);
                checkAdWatchdog(playerAndState.player);
                checkPlayerErrorRecovery();
                const video = playerAndState.player.getHTMLVideoElement?.();
                if (video && !video.__tasIntentHooked) {
                    video.__tasIntentHooked = true;
                    video.addEventListener('pause', () => {
                        if (!playerBufferState.weJustPaused || (Date.now() - playerBufferState.weJustPaused) > 2000) {
                            playerBufferState.userPauseIntent = true;
                        }
                    });
                    video.addEventListener('play', () => {
                        playerBufferState.userPauseIntent = false;
                        playerBufferState.loggedPauseIntent = false;
                    });
                }
            }
        }
        if (playerForMonitoringBuffering) {
            try {
                const player = playerForMonitoringBuffering.player;
                const state = playerForMonitoringBuffering.state;
                if (!player.core) {
                    playerForMonitoringBuffering = null;
                } else if (state.props?.content?.type === 'live' && !player.isPaused() && !player.getHTMLVideoElement()?.ended && (player.getHTMLVideoElement()?.readyState ?? 0) >= 1 && playerBufferState.lastFixTime <= Date.now() - PlayerBufferingMinRepeatDelay && !isActivelyStrippingAds && !playerBufferState.inAdBreak && (!playerBufferState.lastReloadAt || Date.now() - playerBufferState.lastReloadAt >= 15000) && (!playerBufferState.lastBackupSwitchAt || Date.now() - playerBufferState.lastBackupSwitchAt >= 10000)) {
                    const m3u8Url = player.core?.state?.path;
                    if (m3u8Url) {
                      const lastSlash = m3u8Url.lastIndexOf('/');
                      const queryStart = m3u8Url.indexOf('?', lastSlash);
                      const fileName = m3u8Url.substring(lastSlash + 1, queryStart !== -1 ? queryStart : undefined);
                      if (fileName?.endsWith('.m3u8')) {
                          const channelName = fileName.slice(0, -5);
                          if (playerBufferState.channelName != channelName) {
                              playerBufferState.channelName = channelName;
                              playerBufferState.hasStreamStarted = false;
                              playerBufferState.numSame = 0;
                              playerBufferState.fixAttempts = 0;
                              playerBufferState.recoveryReloadUsed = false;
                              playerBufferState.userPauseIntent = false;
                              playerBufferState.loggedPauseIntent = false;
                          }
                      }
                    }
                    if (player.getState() === 'Playing') {
                        playerBufferState.hasStreamStarted = true;
                    }
                    const position = player.core?.state?.position;
                    const bufferedPosition = player.core?.state?.bufferedPosition;
                    const bufferDuration = player.getBufferDuration();
                    // video.currentTime is the source of truth for actual playback progress —
                    // player.core.state.position updates in batches on reload-heavy channels
                    // (see PR #183 commit msg), so it can appear frozen for ~12s even while
                    // the video element is advancing smoothly. Used in the stall trigger below
                    // alongside state.position so a real stall (BOTH frozen) is required to
                    // fire, not just a batch-update lull in state.position.
                    const videoEl = player.getHTMLVideoElement?.();
                    const videoCurrentTime = videoEl?.currentTime;
                    if (position !== undefined && bufferedPosition !== undefined) {
                        // NOTE: This could be improved. It currently lets the player fully eat the full buffer before it triggers pause/play
                        // Skip the buffer-stall check entirely while the <video> element isn't actively
                        // trying to play. Two states this catches:
                        //   readyState < 2 (HAVE_CURRENT_DATA) — MSE init / seek in flight / fresh post-
                        //     reload load. currentTime and state.position are both genuinely 0 here, but
                        //     it's an initialization state, not a stall — escalating would loop reloads.
                        //   videoEl.paused === true — the outer block already gates on
                        //     player.isPaused()===false, but the IVS player wrapper and the underlying
                        //     <video>.paused can disagree briefly during reload teardown / autoplay-policy
                        //     mute toggles. When <video>.paused is true the player isn't trying to play
                        //     so "stalled" is the wrong word.
                        // Hold counters (don't increment, don't reset): a real stall sequence interrupted
                        // by a brief init dip resumes counting on the next active poll.
                        const playerNotActivelyPlaying = videoEl && (videoEl.readyState < 2 || videoEl.paused);
                        // FFZ's audio compressor wraps player.load() and creates a fresh <video>
                        // element on every load (src/sites/shared/player.jsx replaceVideoElement).
                        // Twitch's playback-monitor then snaps the new element to "buffered region
                        // 0.04xxx" while the buffer rebuilds. During that brief ramp-up window,
                        // currentTime plateaus and state.position is also at its post-reload reset
                        // — exactly the positionFrozen pattern. Detect the swap by element identity
                        // and treat it like a fresh reload (clear counters, set the recovery flag
                        // so the next active poll grants grace).
                        if (videoEl && playerBufferState.videoElement && playerBufferState.videoElement !== videoEl) {
                            playerBufferState.numSame = 0;
                            playerBufferState.fixAttempts = 0;
                            playerBufferState.recoveryReloadUsed = false;
                        }
                        playerBufferState.videoElement = videoEl;
                        // Stall trigger: position-frozen check now requires BOTH state.position
                        // AND video.currentTime unchanged. If currentTime is advancing the player
                        // is playing fine and we should not "fix" anything — the false-fires
                        // were causing user-visible 8s-cadence abrupts on low-latency / post-
                        // quality-change states.
                        const positionFrozen = (playerBufferState.position == position) &&
                            (playerBufferState.videoCurrentTime === undefined || playerBufferState.videoCurrentTime === videoCurrentTime);
                        if (playerNotActivelyPlaying) {
                            // Skip — neither increment nor reset, just hold state.
                        } else if (playerBufferState.hasStreamStarted &&
                            (!PlayerBufferingPrerollCheckEnabled || position > PlayerBufferingPrerollCheckOffset) &&
                            // Tighten to AND: a real stall is BOTH frozen position AND a draining buffer.
                            // Field reports on Firefox at live edge showed the OR form firing during normal
                            // thin-buffer breathing (~1-2s buffered, currentTime briefly idle waiting on a
                            // segment fetch) — pause/play would then knock the player back to readyState=1
                            // and currentTime=0, snowballing into a self-reinforcing reload cascade. With
                            // AND, real stalls (frozen + buffer drained below DangerZone) still fire on the
                            // same poll cadence; healthy thin-buffer feeds no longer trip it.
                            (positionFrozen && bufferDuration < PlayerBufferingDangerZone)  &&
                            playerBufferState.bufferedPosition == bufferedPosition &&
                            playerBufferState.bufferDuration >= bufferDuration &&
                            (position != 0 || bufferedPosition != 0 || bufferDuration != 0)
                        ) {
                            playerBufferState.numSame++;
                            if (playerBufferState.numSame == PlayerBufferingSameStateCount) {
                                playerBufferState.fixAttempts++;
                                // Cap: at most ONE reload per recovery window. After reloading once,
                                // stay on pause/play until playback recovers. Prevents reload cascades.
                                const wouldEscalate = playerBufferState.fixAttempts >= 3;
                                const escalateToReload = wouldEscalate && (DisableReloadCap || !playerBufferState.recoveryReloadUsed);
                                const reloadCapNote = wouldEscalate && !escalateToReload ? ' (reload cap reached, pause/play only — set twitchAdSolutions_disableReloadCap=true to bypass)' : (escalateToReload ? ' (escalating to reload)' : '');
                                console.log('Attempt to fix buffering position:' + playerBufferState.position + ' bufferedPosition:' + playerBufferState.bufferedPosition + ' bufferDuration:' + playerBufferState.bufferDuration + reloadCapNote);
                                // Seek past buffer gap instead of stalling + drift to recover
                                const video = player.getHTMLVideoElement?.();
                                if (video && video.buffered.length > 1) {
                                    for (let bi = 0; bi < video.buffered.length; bi++) {
                                        if (video.buffered.start(bi) > video.currentTime + 0.5) {
                                            console.log('[AD DEBUG] Seeking past ' + (video.buffered.start(bi) - video.currentTime).toFixed(1) + 's buffer gap');
                                            video.currentTime = video.buffered.start(bi);
                                            startDriftCorrection(video);
                                            break;
                                        }
                                    }
                                }
                                if (video) {
                                    console.log('[AD DEBUG] Video state: readyState=' + video.readyState + ' networkState=' + video.networkState + ' buffered=' + (video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1).toFixed(1) : 0) + ' currentTime=' + video.currentTime.toFixed(1) + ' paused=' + video.paused);
                                }
                                const isPausePlay = escalateToReload ? false : !PlayerBufferingDoPlayerReload;
                                const isReload = escalateToReload ? true : PlayerBufferingDoPlayerReload;
                                doTwitchPlayerTask(isPausePlay, isReload);
                                playerBufferState.lastFixTime = Date.now();
                                playerBufferState.numSame = 0;
                                if (escalateToReload) {
                                    playerBufferState.fixAttempts = 0;
                                    playerBufferState.recoveryReloadUsed = true;
                                }
                            }
                        } else {
                            playerBufferState.numSame = 0;
                            playerBufferState.fixAttempts = 0;
                            playerBufferState.recoveryReloadUsed = false;
                        }
                        // Detect position jump (native gap recovery) — drift to catch up.
                        // Skip during ad breaks and 10s after: backup stream switching causes buffer gaps that trigger false jumps.
                        // Rate-limit to once per 30s: field-observed on warn that Twitch's player.core.state.position
                        // jumps ~60s every ~12s on reload-heavy channels (likely batch updates from m3u8 manifest
                        // refreshes / program-date-time sync points, not real drift). Our 1.1x videoElement.playbackRate
                        // doesn't affect state.position anyway, so re-firing every 12s is useless log spam — the catch-up
                        // operates on currentTime which is already at live edge. Rate-limit collapses the spam to a
                        // single drift attempt per 30s window, leaving real-drift paths (buffer-gap seek, post-reload)
                        // unaffected since they call startDriftCorrection() directly without going through this detector.
                        // Fork (68.21.3, from ryanbr 68.5.31, ryanbr/TwitchAdSolutions@c70dc59d03f6d38e0e0c63dcec5891dd44be0373):
                        // not on a hidden page. Background timers stretch past the hidden poll delay, so a fixed 5s delta read
                        // as a jump on almost every tick and played the stream at 1.1x in the background. The first visible
                        // tick only takes a new baseline, since it compares against a position from before the tab was hidden.
                        if (isDocumentHidden()) {
                            playerBufferState.positionBaselineStale = true;
                        } else if (playerBufferState.positionBaselineStale) {
                            playerBufferState.positionBaselineStale = false;
                        } else if (playerBufferState.position > 0 && position - playerBufferState.position > 5 && !playerBufferState.inAdBreak && (!playerBufferState.lastBackupSwitchAt || Date.now() - playerBufferState.lastBackupSwitchAt >= 10000) && (!playerBufferState.lastDriftStartedAt || Date.now() - playerBufferState.lastDriftStartedAt >= 30000)) {
                            console.log('[AD DEBUG] Position jumped ' + (position - playerBufferState.position).toFixed(1) + 's — starting drift correction');
                            startDriftCorrection(player.getHTMLVideoElement?.());
                            playerBufferState.lastDriftStartedAt = Date.now();
                        }
                        playerBufferState.position = position;
                        playerBufferState.videoCurrentTime = videoCurrentTime;
                        playerBufferState.bufferedPosition = bufferedPosition;
                        playerBufferState.bufferDuration = bufferDuration;
                    } else {
                        playerBufferState.numSame = 0;
                    }
                }
            } catch (err) {
                console.error('error when monitoring player for buffering: ' + err);
                playerForMonitoringBuffering = null;
            }
        }
        // Post-break video-wedge recovery (mirrors GosuDRM/TTV-AB _checkPostBreakWedge, v12.0.0):
        // the "frozen video with running audio after an ad break" case (often after switching tabs and
        // coming back). The playhead keeps ADVANCING (audio clock alive) but the decoder stops emitting
        // frames — so a currentTime-based freeze check is structurally blind to it. Detect it directly by
        // decoded-frame count: arm a watch on the ad→no-ad edge, then flag ticks where currentTime advanced
        // but getVideoPlaybackQuality().totalVideoFrames did not. Escalate pause/play, then hard reload.
        // twitchAdSolutions_disablePostBreakWedge=true to disable.
        {
            const wedgeInAd = !!playerBufferState.inAdBreak;
            // Arm on the break-end edge (was in ad, now not) — start a bounded ~40-tick watch window.
            if (playerBufferState.wedgePrevInAdBreak && !wedgeInAd) {
                playerBufferState.wedgeEvalsRemaining = 40;
                playerBufferState.wedgeLastTime = -1;
                playerBufferState.wedgeLastFrames = -1;
                playerBufferState.wedgeEvidence = 0;
                playerBufferState.wedgeHealthy = 0;
                playerBufferState.wedgeActions = 0;
            }
            playerBufferState.wedgePrevInAdBreak = wedgeInAd;
            // Fork (68.21.3, #61, from ryanbr 68.5.31, ryanbr/TwitchAdSolutions@c70dc59d03f6d38e0e0c63dcec5891dd44be0373):
            // Chrome stops decoding video in a hidden tab while audio and currentTime go on, which is exactly the
            // "audio running, video frozen" signature. Field log #61 (v131, default deferHiddenReload): the stream played on
            // in a background tab after the break, then this check fired a pause/play nudge and the player stayed paused.
            // Hidden ticks are skipped and drop the baseline (otherwise the first visible tick compares the whole hidden span
            // against zero new frames); they do not use up the watch window. Picture-in-picture still counts as visible.
            if (isVideoPresentationHidden()) {
                playerBufferState.wedgeLastTime = -1;
                playerBufferState.wedgeLastFrames = -1;
            } else if (!DisablePostBreakWedge && !wedgeInAd && (playerBufferState.wedgeEvalsRemaining || 0) > 0
                && !playerBufferState.userPauseIntent && playerForMonitoringBuffering
                && playerForMonitoringBuffering.state?.props?.content?.type === 'live') {
                try {
                    const wv = playerForMonitoringBuffering.player?.getHTMLVideoElement?.();
                    // Only evaluable when the element is actively presenting: playing, has a video track,
                    // decoded metadata, and exposes the playback-quality API. Otherwise wait (don't burn budget).
                    if (wv && !wv.ended && !wv.paused && wv.videoWidth > 0 && (wv.readyState ?? 0) >= 2
                        && typeof wv.getVideoPlaybackQuality === 'function') {
                        let totalFrames = -1;
                        try { totalFrames = Number(wv.getVideoPlaybackQuality()?.totalVideoFrames); } catch {}
                        if (Number.isFinite(totalFrames) && totalFrames >= 0) {
                            const t = wv.currentTime || 0;
                            const prevT = playerBufferState.wedgeLastTime;
                            const prevF = playerBufferState.wedgeLastFrames;
                            playerBufferState.wedgeLastTime = t;
                            playerBufferState.wedgeLastFrames = totalFrames;
                            // Need a baseline AND real playhead advance (a frozen playhead is a different case —
                            // here we specifically want time-moving-but-frames-flat).
                            if (prevT >= 0 && prevF >= 0 && t > prevT + 0.3) {
                                playerBufferState.wedgeEvalsRemaining--;
                                const framesDelta = totalFrames - prevF;
                                if (framesDelta < 0) {
                                    // Frame counter went backwards → media element was re-instantiated (a
                                    // reload). Rebaselined above; don't count this boundary as evidence.
                                    playerBufferState.wedgeEvidence = 0;
                                    playerBufferState.wedgeHealthy = 0;
                                } else if (framesDelta >= 5) {
                                    // Decoder healthy — producing frames. Disarm after a few healthy ticks.
                                    playerBufferState.wedgeEvidence = 0;
                                    playerBufferState.wedgeHealthy = (playerBufferState.wedgeHealthy || 0) + 1;
                                    if (playerBufferState.wedgeHealthy >= 3) playerBufferState.wedgeEvalsRemaining = 0;
                                } else if (framesDelta <= 1) {
                                    // Wedge evidence — playhead advanced but ~no new frames.
                                    playerBufferState.wedgeHealthy = 0;
                                    playerBufferState.wedgeEvidence = (playerBufferState.wedgeEvidence || 0) + 1;
                                    if (playerBufferState.wedgeEvidence >= 6) {
                                        playerBufferState.wedgeEvidence = 0;
                                        playerBufferState.wedgeActions = (playerBufferState.wedgeActions || 0) + 1;
                                        const wedgeReload = playerBufferState.wedgeActions >= 2;// nudge first, reload if it recurs
                                        const recentReload = playerBufferState.lastReloadAt && (Date.now() - playerBufferState.lastReloadAt) < 15000;
                                        console.log('[AD DEBUG] Post-break video wedge — playhead advancing at ' + t.toFixed(1) + 's but only ' + Math.max(0, framesDelta) + ' decoded frame(s) over ' + (t - prevT).toFixed(1) + 's (audio-alive/video-frozen after break) — ' + (wedgeReload ? 'hard reload' : 'pause/play nudge') + ' (mirrors TTV-AB v12.0.0)');
                                        if (wedgeReload) {
                                            playerBufferState.wedgeEvalsRemaining = 0;
                                            if (!recentReload) {
                                                doTwitchPlayerTask(false, true, 'early');
                                            } else {
                                                console.log('[AD DEBUG] Post-break wedge reload SUPPRESSED — a reload fired <15s ago; relying on it');
                                            }
                                        } else {
                                            doTwitchPlayerTask(true, false);
                                        }
                                        playerBufferState.lastFixTime = Date.now();
                                    }
                                } else {
                                    // Ambiguous (2-4 frames): neither clearly healthy nor wedged — reset the
                                    // healthy streak but keep any accumulated evidence (matches TTV-AB).
                                    playerBufferState.wedgeHealthy = 0;
                                }
                            }
                        }
                    }
                } catch {}
            }
        }
        // Loading-circle health check: during an ad strip+recovery loop the normal buffer monitor
        // is gated off (isActivelyStrippingAds), so a visibly stalled player would otherwise wait
        // for the worker's poll-based early reload (~10s). This catches the visible stall ~3s after
        // it starts and triggers a reload directly, eliminating most of the loading-circle window.
        if (isActivelyStrippingAds && playerForMonitoringBuffering) {
            try {
                const player = playerForMonitoringBuffering.player;
                const video = player?.getHTMLVideoElement?.();
                if (video && !video.ended && !playerBufferState.userPauseIntent) {
                    // Track whether the player has ever had data — distinguishes a real stall
                    // (had data, lost data) from initial player init (never had data yet).
                    // Without this, fresh page load + preroll causes PR #96 to misfire repeatedly
                    // because readyState=0 is normal during init.
                    if (video.readyState >= 3) {
                        playerBufferState.hasHadData = true;
                    }
                    const isStalled = video.readyState < 3 && (video.paused || video.networkState === 2);
                    const stallReloadCooldown = 15000;
                    const cooldownExpired = !playerBufferState.lastAdStallReloadAt || (Date.now() - playerBufferState.lastAdStallReloadAt) > stallReloadCooldown;
                    // Don't fire loading-circle reload if ANY reload happened recently — readyState=0
                    // is the expected transient state during a reload's MediaSource teardown. Without
                    // this, an early-reload in flight can trigger a redundant loading-circle reload.
                    const recentReload = playerBufferState.lastReloadAt && (Date.now() - playerBufferState.lastReloadAt) < stallReloadCooldown;
                    if (isStalled && cooldownExpired && !recentReload && playerBufferState.hasHadData && !playerBufferState.allBackupsAdLaden) {
                        if (!playerBufferState.adStallStartAt) {
                            playerBufferState.adStallStartAt = Date.now();
                        } else if ((Date.now() - playerBufferState.adStallStartAt) > 3000) {
                            console.log('[AD DEBUG] Loading circle detected during ad break (' + ((Date.now() - playerBufferState.adStallStartAt) / 1000).toFixed(1) + 's stall, readyState=' + video.readyState + ') — early reload');
                            playerBufferState.lastAdStallReloadAt = Date.now();
                            playerBufferState.adStallStartAt = 0;
                            // Hard reload: a stuck media player needs its MediaSource rebuilt, not just an m3u8 refetch.
                            doTwitchPlayerTask(false, true, 'early');
                        }
                    } else if (!isStalled) {
                        playerBufferState.adStallStartAt = 0;
                    }
                }
            } catch {}
        } else if (!isActivelyStrippingAds && playerBufferState.adStallStartAt) {
            playerBufferState.adStallStartAt = 0;
        }
        const isLive = playerForMonitoringBuffering?.state?.props?.content?.type === 'live';
        if (playerBufferState.isLive && !isLive) {
            updateAdblockBanner({
                hasAds: false
            });
        }
        playerBufferState.isLive = isLive;
        // Force an early tick when the tab becomes visible so stalls are caught fast on return
        hookMonitorVisibility();
        // Catch persistent ad-break overlays (e.g. "taking an ad break / stick around")
        // even after hasAds has transitioned to false. updateAdblockBanner only calls
        // hideTwitchAdOverlays during the active ad break; some overlays have their own
        // lifecycle and stay visible afterwards. Running here on every monitor tick
        // (0.6s, 1.8s in a hidden tab) keeps them hidden without a dedicated interval.
        try { hideTwitchAdOverlays(); } catch {}
        // Visibility-aware backoff: poll 3x slower when tab is hidden (but NOT during PiP — user is still watching).
        // Exception: don't back off during an active ad break — hidden-tab recovery (backup search → reload) is
        // already slowed by browser timer clamping; the 3x backoff compounds the "stuck loading until refocus"
        // stall some users hit when a break starts on a backgrounded tab (issue #129). Workaround, not a full fix:
        // background media deprioritization is browser-level. Negligible cost — only polls faster while hidden + in-break.
        const shouldThrottle = typeof document !== 'undefined' && isDocumentHidden() && !document.pictureInPictureElement && !playerBufferState.inAdBreak;
        const nextDelay = shouldThrottle ? PlayerBufferingDelay * 3 : PlayerBufferingDelay;
        scheduleMonitorTick(nextDelay);
    }
    // document.querySelector('video') returns the first <video> in the DOM, which since
    // July 2026 can be a separate Twitch ad element beside the player or in chat (#249).
    // Skip anything the guard below has marked, so mute/playbackRate work always lands on
    // the real player instead of being aimed at — or skipped because of — an ad element.
    function getPlayerVideoElement() {
        const videos = document.getElementsByTagName('video');
        for (let i = 0; i < videos.length; i++) {
            if (!videos[i].dataset.tasAdHidden) { return videos[i]; }
        }
        return null;
    }
    // Hide Twitch's ad break / Turbo promo / stream display ad overlays when we're already blocking ads
    function hideTwitchAdOverlays() {
        if (!cachedPlayerRootDiv || !cachedPlayerRootDiv.isConnected) return;
        // Hide stream display ad (SDA) wrapper
        const sdaElements = document.querySelectorAll('[data-test-selector="sda-wrapper"]');
        for (let i = 0; i < sdaElements.length; i++) {
            if (!sdaElements[i].dataset.tasHidden) {
                sdaElements[i].dataset.tasHidden = '';
                sdaElements[i].style.setProperty('display', 'none', 'important');
                if (!loggedSdaHide) {
                    loggedSdaHide = true;
                    console.log('[AD DEBUG] Hidden Twitch stream display ad');
                }
            }
        }
        // Separate video-ad guard (mirrors GosuDRM/TTV-AB v12.0.1-12.0.8 — issue #249): since
        // July 2026 Twitch renders standalone <video> ad elements beside the player and in chat
        // — a second "player" with a Play-ad button. They are delivered outside the m3u8, so
        // neither segment stripping nor backup-swapping touches them.
        // Matched ONLY on the Amazon ad-CDN host. That is the safety property: the live stream is
        // fed by MediaSource and always carries a blob: URL, so the primary player can never match
        // this test. The player-owned element is skipped as a second, independent guard.
        // Muted + paused as well as hidden — a display:none <video> still plays audio (TTV-AB v12.0.7).
        const primaryVideo = playerForMonitoringBuffering?.player?.getHTMLVideoElement?.();
        const allVideos = document.getElementsByTagName('video');
        for (let i = 0; i < allVideos.length; i++) {
            const vid = allVideos[i];
            let adHost = '';
            try {
                const vidSrc = vid.currentSrc || vid.getAttribute('src') || '';
                if (vidSrc && !vidSrc.startsWith('blob:')) {
                    const host = new URL(vidSrc, document.location.href).hostname.toLowerCase();
                    if (host === 'media-amazon.com' || host.endsWith('.media-amazon.com')) {
                        adHost = host;
                    }
                }
            } catch {}
            if (adHost && vid !== primaryVideo) {
                // Re-assert every tick rather than marking once: a React re-render can drop the
                // inline style while keeping the element, and a one-shot marker would never re-hide it.
                vid.style.setProperty('display', 'none', 'important');
                try { vid.muted = true; if (!vid.paused) vid.pause(); } catch {}
                if (!vid.dataset.tasAdHidden) {
                    // '1', not '': dataset returns the empty string as-is, which is falsy —
                    // the dedup, the restore branch and getPlayerVideoElement() would all misread it.
                    vid.dataset.tasAdHidden = '1';
                    console.log('[AD DEBUG] Hidden separate Twitch video ad (' + adHost + ') — issue #249');
                }
            } else if (vid.dataset.tasAdHidden && !adHost) {
                // Twitch RECYCLES <video> nodes: an element that held an ad can later be handed real
                // content. Without this it would stay display:none + muted forever — invisible content.
                // Deliberately not gated on the primary check, so an element promoted to primary is
                // still restored. Mirrors TTV-AB v12.0.2 ("safely restores videos that Twitch reuses").
                delete vid.dataset.tasAdHidden;
                vid.style.removeProperty('display');
                try { vid.muted = false; } catch {}
                console.log('[AD DEBUG] Restored recycled <video> — source is no longer an ad (#249)');
            }
        }
    }
    // Banner text. Fork (68.15.1): while every backup type carries ads the player has nothing to play and
    // stays black (field log #36: ~60s at a preroll); say so instead of a plain "Blocking ads (embed)".
    function adblockBannerText(data) {
        if (data.allBackupsAdLaden) {
            return 'Blocking' + (data.isMidroll ? ' midroll' : '') + ' ads — Twitch has ads on every stream right now. Waiting for an ad-free one; this can take as long as the ad break.';
        }
        return 'Blocking' + (data.isMidroll ? ' midroll' : '') + ' ads' + (data.isStrippingAdSegments ? ' (stripping)' : '') + (data.activeBackupPlayerType ? ' (' + data.activeBackupPlayerType + ')' : '');
    }
    function updateAdblockBanner(data) {
        if (!cachedPlayerRootDiv || !cachedPlayerRootDiv.isConnected) {
            cachedPlayerRootDiv = document.querySelector('.video-player');
        }
        const playerRootDiv = cachedPlayerRootDiv;
        if (playerRootDiv != null) {
            let adBlockDiv = null;
            adBlockDiv = playerRootDiv.querySelector('.tas-adblock-overlay');
            if (adBlockDiv == null) {
                adBlockDiv = document.createElement('div');
                adBlockDiv.className = 'tas-adblock-overlay';
                adBlockDiv.innerHTML = '<div class="player-adblock-notice" style="color: white; background-color: rgba(0, 0, 0, 0.8); position: absolute; top: 0px; left: 0px; padding: 5px;"><p></p></div>';
                adBlockDiv.style.display = 'none';
                adBlockDiv.P = adBlockDiv.querySelector('p');
                playerRootDiv.appendChild(adBlockDiv);
            }
            if (adBlockDiv != null) {
                isActivelyStrippingAds = data.isStrippingAdSegments;
                adBlockDiv.P.textContent = adblockBannerText(data);
                adBlockDiv.style.display = data.hasAds && playerBufferState.isLive ? 'block' : 'none';
            }
            if (data.hasAds) {
                hideTwitchAdOverlays();
            }
        }
    }
    // Traverse React's fiber tree to find Twitch's player and player state instances
    function getPlayerAndState() {
        function findReactNode(root, constraint) {
            if (root.stateNode && constraint(root.stateNode)) {
                return root.stateNode;
            }
            let node = root.child;
            while (node) {
                const result = findReactNode(node, constraint);
                if (result) {
                    return result;
                }
                node = node.sibling;
            }
            return null;
        }
        function findReactRootNode() {
            let reactRootNode = null;
            if (!cachedRootNode) {
                cachedRootNode = document.querySelector('#root');
            }
            const rootNode = cachedRootNode;
            if (rootNode && rootNode._reactRootContainer && rootNode._reactRootContainer._internalRoot && rootNode._reactRootContainer._internalRoot.current) {
                reactRootNode = rootNode._reactRootContainer._internalRoot.current;
            }
            if (reactRootNode == null && rootNode != null) {
                const containerName = Object.keys(rootNode).find(x => x.startsWith('__reactContainer') || x.startsWith('__reactFiber'));
                if (containerName != null) {
                    reactRootNode = rootNode[containerName];
                }
            }
            return reactRootNode;
        }
        const reactRootNode = findReactRootNode();
        if (!reactRootNode) {
            return null;
        }
        // Primary: named property lookup
        let player = findReactNode(reactRootNode, node => node.setPlayerActive && node.props && node.props.mediaPlayerInstance);
        player = player && player.props && player.props.mediaPlayerInstance ? player.props.mediaPlayerInstance : null;
        if (player?.playerInstance) {
            player = player.playerInstance;
        }
        // Fallback: structural match if Twitch obfuscates property names
        if (!player) {
            player = findReactNode(reactRootNode, node => node.getHTMLVideoElement && node.getBufferDuration && node.core?.state);
        }
        // Primary: named property lookup
        const playerState = findReactNode(reactRootNode, node => node.setSrc && node.setInitialPlaybackSettings);
        // Fallback: structural match — setSrc exists but setInitialPlaybackSettings was renamed
        const playerStateFallback = !playerState ? findReactNode(reactRootNode, node => node.setSrc && node.setStreamManagerNode && !node.getHTMLVideoElement) : null;
        // Fallback 2: TTV-AB's approach — videoPlayerInstance with playerMode
        const playerStateFallback2 = !playerState && !playerStateFallback ? findReactNode(reactRootNode, node => node.state?.videoPlayerInstance?.playerMode !== undefined)?.state?.videoPlayerInstance : null;
        const finalPlayerState = playerState || playerStateFallback || playerStateFallback2;
        // Grace period before logging "not found" warnings. The buffer monitor can tick
        // before React has finished mounting the player, leading to a false-positive
        // log that fires once on every page load. Only log if the null state persists
        // for 10+ seconds — by then React is definitely mounted and a persistent null
        // indicates real API drift (Twitch renamed setPlayerActive/setSrc/etc).
        if (!player) {
            if (!getPlayerAndState.firstPlayerNullAt) getPlayerAndState.firstPlayerNullAt = Date.now();
            if (!getPlayerAndState.loggedNoPlayer && (Date.now() - getPlayerAndState.firstPlayerNullAt) > 10000) {
                getPlayerAndState.loggedNoPlayer = true;
                console.log('[AD DEBUG] Player not found for 10s+ — Twitch may have renamed setPlayerActive/mediaPlayerInstance');
            }
        } else {
            getPlayerAndState.firstPlayerNullAt = 0;// reset on successful find
        }
        if (!finalPlayerState) {
            if (!getPlayerAndState.firstStateNullAt) getPlayerAndState.firstStateNullAt = Date.now();
            if (!getPlayerAndState.loggedNoState && (Date.now() - getPlayerAndState.firstStateNullAt) > 10000) {
                getPlayerAndState.loggedNoState = true;
                console.log('[AD DEBUG] Player state not found for 10s+ — Twitch may have renamed setSrc/setInitialPlaybackSettings');
            }
        } else {
            getPlayerAndState.firstStateNullAt = 0;// reset on successful find
        }
        return  {
            player: player,
            state: finalPlayerState
        };
    }
    // Apple touch-device detection. iPadOS 13+ reports navigator.platform 'MacIntel' with a desktop
    // Safari UA — distinguished from a real Mac only by touch support (real Macs report maxTouchPoints 0).
    // iPhone/iPod/older iPadOS report platform directly.
    const isAppleTouchDevice = (function() {
        try {
            const p = navigator.platform || '';
            if (/^(iPhone|iPad|iPod)/.test(p)) return true;
            return p === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
        } catch { return false; }
    })();
    // On Apple touch devices a hard reload re-instantiates the media element (setSrc isNewMediaPlayerInstance),
    // which iOS/iPadOS treats as not user-gesture-"blessed" → play() is rejected → black frame + native play
    // icon the user must tap (issue: iPad ad black-screen). Downgrade hard reloads to soft so the existing
    // blessed element is reused and resumes without a tap. Opt-out: twitchAdSolutions_iosSoftReload=false.
    const iosSoftReload = isAppleTouchDevice && (function() {
        try { return localStorage.getItem('twitchAdSolutions_iosSoftReload') !== 'false'; } catch { return true; }
    })();
    // Fork (68.21.2, #61): an end-of-break reload in a hidden tab left the new player paused until the tab
    // was shown again (field log v130: hard 'early' reload in a background tab, then 20s paused, resumed only
    // by the tab-focus handler). The stream after the break plays on without it (the worker renumbers main to
    // continue the backup, 68.20.3), so the reload waits until the tab is visible. PiP counts as visible.
    // A new ad break before that drops it: that break ends with its own reload.
    // Opt-out: twitchAdSolutions_deferHiddenReload=false (main thread only).
    const hiddenReloadState = {
        enabled: true,
        pendingKind: null,
        deferredAt: 0
    };
    function deferEndOfBreakReload(reloadKind, hidden, pictureInPicture, now) {
        if (!hiddenReloadState.enabled || !hidden || pictureInPicture) {
            return false;
        }
        // A hard reload ('early') wins over a soft one ('post-ad') when two breaks end in the same hidden stretch
        if (hiddenReloadState.pendingKind !== 'early') {
            hiddenReloadState.pendingKind = reloadKind || 'early';
        }
        hiddenReloadState.deferredAt = now;
        console.log('[AD DEBUG] End-of-break reload (' + (reloadKind || 'no kind') + ') postponed — the tab is hidden, and a player reloaded there stays paused; reloading when the tab is visible again. Opt-out: twitchAdSolutions_deferHiddenReload=false');
        return true;
    }
    // On the tab becoming visible: the postponed reload kind to run now, or null
    function takeDeferredEndOfBreakReload(inAdBreak, now) {
        const reloadKind = hiddenReloadState.pendingKind;
        if (!reloadKind) {
            return null;
        }
        hiddenReloadState.pendingKind = null;
        const ago = ((now - hiddenReloadState.deferredAt) / 1000).toFixed(0) + 's';
        if (inAdBreak) {
            console.log('[AD DEBUG] Postponed end-of-break reload dropped — another ad break started in the ' + ago + ' since; its end reloads the player');
            return null;
        }
        console.log('[AD DEBUG] Tab visible again — running the end-of-break reload (' + reloadKind + ') postponed ' + ago + ' ago');
        return reloadKind;
    }
    // Reload kinds that replace the player with a new media player instance and a fresh access token
    // without asking whether it is healthy: 'worker-recovery' (its worker is not hooked), 'untracked-ads'
    // (it plays a playlist vaft does not filter; the new instance requests the master playlist again, which
    // registers the stream) and 'error-recovery' (it shows Twitch's error overlay after a vaft reload).
    // Fork (68.19.2): 'codec-swap' is one too. The soft codec-swap reload failed on HEVC streams with Error #4000
    // (field logs v108, v123); a hard one rebuilt the player cleanly (v123, the same channel 18 minutes earlier). It
    // must also never be skipped as "player healthy": an HEVC player left on the HEVC list would get AVC segments.
    function isRecoveryReloadKind(reloadKind) {
        return reloadKind === 'worker-recovery' || reloadKind === 'untracked-ads' || reloadKind === 'error-recovery' || reloadKind === 'codec-swap';
    }
    // Pause/play or fully reload the Twitch player, preserving quality/volume settings
    function doTwitchPlayerTask(isPausePlay, isReload, reloadKind) {
        const playerAndState = getPlayerAndState();
        if (!playerAndState) {
            console.log('Could not find react root');
            return;
        }
        const player = playerAndState.player;
        const playerState = playerAndState.state;
        if (!player) {
            console.log('Could not find player');
            return;
        }
        if (!playerState) {
            console.log('Could not find player state');
            return;
        }
        const wasPaused = player.isPaused() || player.core?.paused;
        // A player that stopped with an error counts as paused; 'error-recovery' exists to replace exactly that one.
        if (wasPaused && !(isReload && reloadKind === 'error-recovery')) {
            // User deliberately paused — respect their intent, don't auto-resume
            if (playerBufferState.userPauseIntent) {
                if (!playerBufferState.loggedPauseIntent) {
                    playerBufferState.loggedPauseIntent = true;
                    console.log('[AD DEBUG] Respecting user pause intent — skipping auto-resume');
                }
                return;
            }
            // If WE recently called pause/play and player is still paused, retry play (stuck from autoplay policy or ad-state interference)
            if (playerBufferState.weJustPaused && (Date.now() - playerBufferState.weJustPaused) < 10000) {
                try { player.play()?.catch?.(() => {}); } catch {}
            }
            // Fork diagnostic: a reload request that arrives while the player is paused is dropped here,
            // which used to be silent (field log: the 'early' reload right after a failed soft reload).
            if (isReload && Date.now() - (playerBufferState.lastDroppedReloadLogAt || 0) > 5000) {
                playerBufferState.lastDroppedReloadLogAt = Date.now();
                console.log('[AD DEBUG] Reload request (' + (reloadKind || 'no kind') + ') ignored — player is paused');
            }
            return;
        }
        if (!wasPaused) {
            playerBufferState.weJustPaused = 0;
        }
        playerBufferState.lastFixTime = Date.now();
        playerBufferState.numSame = 0;
        if (isPausePlay) {
            player.pause();
            player.play()?.catch?.(() => {});
            playerBufferState.weJustPaused = Date.now();
            return;
        }
        if (isReload && document.pictureInPictureElement) {
            // Downgrade to pause/play to preserve PiP — setSrc exits PiP
            player.pause();
            player.play()?.catch?.(() => {});
            console.log('[AD DEBUG] Downgraded reload to pause/play to preserve PiP');
            return;
        }
        // Recovery reloads must replace a healthy player (the player itself is the problem), so they skip this check.
        if (isReload && !isRecoveryReloadKind(reloadKind)) {
            // Skip reload if the player is already healthy — avoids disrupting smooth playback.
            // But if we're way behind live edge (e.g. after a long ad break), proceed with reload to reset latency.
            const video = player.getHTMLVideoElement?.();
            if (video && video.readyState >= 3 && !video.paused && !video.ended) {
                let latencySec = 0;
                let latencyKnown = false;
                try {
                    if (video.seekable && video.seekable.length > 0) {
                        const seekableEnd = video.seekable.end(video.seekable.length - 1);
                        if (Number.isFinite(seekableEnd)) {
                            const calc = Math.max(0, seekableEnd - video.currentTime);
                            // Sanity cap: values >1h indicate garbage from the Media Source API
                            // (seen right after a reload while the seekable range is in a transient state).
                            if (calc < 3600) {
                                latencySec = calc;
                                latencyKnown = true;
                            }
                        }
                    }
                } catch (e) {}
                if (!latencyKnown) {
                    console.log('[AD DEBUG] Latency unknown (seekable unavailable) — proceeding with reload');
                } else if (latencySec > 7) {
                    console.log('[AD DEBUG] Player playing but ' + latencySec.toFixed(1) + 's behind live — proceeding with reload to reset latency');
                } else {
                    console.log('[AD DEBUG] Skipping reload — player healthy (readyState=' + video.readyState + ', playing, latency=' + latencySec.toFixed(1) + 's)');
                    postTwitchWorkerMessage('ReloadSkipped');
                    return;
                }
            }
        }
        if (isReload) {
            const lsKeyQuality = 'video-quality';
            const lsKeyMuted = 'video-muted';
            const lsKeyVolume = 'volume';
            const lsKeyLowLatency = 'lowLatencyModeEnabled';// Preserve user's low-latency toggle across reloads (TTV-AB parity)
            const lsKeyPersistence = 'persistenceEnabled';// Preserve autoplay/persistence toggle across reloads (TTV-AB parity)
            let currentQualityLS = null;
            let currentMutedLS = null;
            let currentVolumeLS = null;
            let currentLowLatencyLS = null;
            let currentPersistenceLS = null;
            try {
                currentQualityLS = localStorage.getItem(lsKeyQuality);
                currentMutedLS = localStorage.getItem(lsKeyMuted);
                currentVolumeLS = localStorage.getItem(lsKeyVolume);
                currentLowLatencyLS = localStorage.getItem(lsKeyLowLatency);
                currentPersistenceLS = localStorage.getItem(lsKeyPersistence);
                if (localStorageHookFailed && player?.core?.state) {
                    localStorage.setItem(lsKeyMuted, JSON.stringify({default:player.core.state.muted}));
                    localStorage.setItem(lsKeyVolume, player.core.state.volume);
                }
                if (player?.core?.state?.quality?.group && isFixedQualityPreference(currentQualityLS)) {
                    localStorage.setItem(lsKeyQuality, JSON.stringify({default:player.core.state.quality.group}));
                }
            } catch {}
            playerBufferState.lastReloadAt = Date.now();
            playerBufferState.adStallStartAt = 0;// clear stale stall timer so post-reload readyState=0 isn't attributed to pre-reload stall
            playerBufferState.userPauseIntent = false;
            playerBufferState.loggedPauseIntent = false;
            // playerForMonitoringBuffering re-acquired fresh every tick — no manual invalidation needed
            // Hard reload for 'early' (mid-break escape — fresh session gets new ad-decision bucket).
            // Soft reload for 'post-ad' (smooth transition, no black screen teardown).
            // Apple touch devices: force soft — a new media instance needs a user tap to resume (black-screen + play icon).
            // Recovery reloads need a new media player instance: it constructs a new (hooked) worker and
            // requests the master playlist again.
            const hardReload = (reloadKind === 'early' || isRecoveryReloadKind(reloadKind)) && !iosSoftReload;
            // Decoupled from hardReload on purpose. The iOS downgrade below exists to keep the
            // media element user-gesture-blessed, which only requires skipping the new media
            // instance — not the token refresh. An 'early' reload after an autoplay commit
            // depends on refreshAccessToken to leave the autoplay-scoped 360p variant ladder;
            // without it an iOS user stays pinned at 360p, since 'early' is always downgraded
            // here and 'post-ad' is soft by definition, so nothing refreshes the token again.
            const refreshToken = reloadKind === 'early' || isRecoveryReloadKind(reloadKind);
            if ((reloadKind === 'early' || isRecoveryReloadKind(reloadKind)) && iosSoftReload) {
                console.log('[AD DEBUG] iOS/iPadOS: downgrading hard reload to soft — keeps media element user-gesture-blessed (avoids black-screen + play-icon stall); access-token refresh is retained, so Source quality can still be restored. Opt-out: twitchAdSolutions_iosSoftReload=false');
            }
            playerBufferState.lastReloadDesc = (hardReload ? 'hard' : 'soft') + ', ' + (reloadKind || 'no kind');
            console.log('[AD DEBUG] Reloading Twitch player' + (hardReload ? ' (hard)' : ' (soft)') + (reloadKind ? ' — ' + reloadKind : ''));
            // Pre-mute through hard reload to hide the MediaSource-teardown audio click.
            // New MSE initialization crosses a discontinuity boundary that produces an
            // audible pop on first frames. Restored on `canplay` (audio decodable) with a
            // 1500ms safety cap. Skipped if user was already muted (preserves intent).
            // Existing 3000ms LS-restore timer below acts as ultimate backstop.
            if (hardReload) {
                try {
                    const v = getPlayerVideoElement();
                    const wasInitiallyUnmuted = v && !v.muted;
                    // Issue #200 fix: also set up restore+backstop when the element is already
                    // muted IF vaft has successfully unmuted at any point earlier this session.
                    // Strong signal of Twitch's silent re-mute pattern (confirmed via v633
                    // diagnostic logs) rather than user-initiated mute. Without this, AFK
                    // users come back to persistently-muted streams (Tgod1991 on v635). First-
                    // session-mute users have vaftEverUnmuted=false → backstop never engages
                    // → mute respected. Disabled by twitchAdSolutions_recoverFromSilentMute=
                    // false for users who deliberately mute mid-session.
                    // A mute the user set (tracked by trackUserMuteIntent) is never "recovered": without
                    // this, a deliberate mid-session mute was undone by the 5500ms backstop on the next
                    // post-ad hard reload, because vaftEverUnmuted was already true.
                    const shouldRecover = playerBufferState.vaftEverUnmuted && RecoverFromSilentMute && !playerBufferState.userMuteIntent;
                    if (v && v.muted && !wasInitiallyUnmuted && playerBufferState.vaftEverUnmuted && RecoverFromSilentMute && playerBufferState.userMuteIntent) {
                        console.log('[AD DEBUG] Hard reload: player muted by the user — keeping it muted (no silent re-mute recovery)');
                    }
                    if (v && (wasInitiallyUnmuted || shouldRecover)) {
                        if (wasInitiallyUnmuted) {
                            playerBufferState.lastOwnMuteAt = Date.now();
                            v.muted = true;
                        }
                        // setSrc({isNewMediaPlayerInstance:true}) replaces the <video> element,
                        // so a listener on the original `v` never fires — events fire on the
                        // new element. Listen on document (capture phase) instead so we catch
                        // them regardless of which <video> Twitch attaches the new MediaSource
                        // to. Three event triggers are wired up because Edge dispatches
                        // `loadeddata` / `playing` independently of `canplay` and any of them
                        // is sufficient signal that the new element is ready for unmute.
                        // First-fired wins via the idempotent `done` guard.
                        let done = false;
                        const restore = () => {
                            if (done) return;
                            done = true;
                            document.removeEventListener('canplay', listener, true);
                            document.removeEventListener('playing', listener, true);
                            document.removeEventListener('loadeddata', listener, true);
                            try {
                                const cur = getPlayerVideoElement();
                                if (cur) {
                                    cur.muted = false;
                                    playerBufferState.vaftEverUnmuted = true;
                                }
                                // Undo OUR pre-mute if it landed on a different element than `cur`.
                                // `cur` is whichever <video> is first in the DOM — not necessarily the one
                                // we muted, now that Twitch renders extra <video> elements for side/chat
                                // ads (#249), and Firefox's PiP is browser-native so the
                                // document.pictureInPictureElement reload guard never fires there (#248).
                                // Gated on wasInitiallyUnmuted so it only ever clears a mute we set —
                                // it can never unmute an ad video. No-op on a normal hard reload, where
                                // the old element is disconnected.
                                if (v && v !== cur && v.isConnected && v.muted && wasInitiallyUnmuted) {
                                    v.muted = false;
                                    console.log('[AD DEBUG] Restore — cleared leaked pre-mute on the original element (cur resolved to a different <video>) — issue #248');
                                }
                            } catch {}
                        };
                        const listener = (e) => {
                            if (e.target && e.target.tagName === 'VIDEO') restore();
                        };
                        document.addEventListener('canplay', listener, true);
                        document.addEventListener('playing', listener, true);
                        document.addEventListener('loadeddata', listener, true);
                        setTimeout(restore, 4000);// Bumped 2500ms → 4000ms for Edge slow-init slack — issue #200 follow-up reports muted state on hard reloads where MSE init exceeded 2500ms.
                        // Final backstop: if the player ends up muted at 5500ms despite our
                        // restore (Twitch's own LS-restore at ~3000ms can re-mute if the
                        // captured pre-reload muted snapshot was true), force one more
                        // unmute. Idempotent — no-op if already unmuted. Skipped if the user
                        // explicitly muted (`weJustPaused` paths preserve user-mute intent;
                        // checking `playerBufferState.userPauseIntent` here is a cheap proxy
                        // — pause+mute are conceptually correlated by Twitch's player code).
                        setTimeout(() => {
                            try {
                                const cur = getPlayerVideoElement();
                                if (cur && cur.muted) {
                                    if (playerBufferState.userPauseIntent) {
                                        console.log('[AD DEBUG] Hard reload backstop SKIPPED — element muted at 5500ms but userPauseIntent set (likely false-positive pause event during MSE teardown — issue #200 follow-up)');
                                    } else {
                                        cur.muted = false;
                                        playerBufferState.vaftEverUnmuted = true;
                                        console.log('[AD DEBUG] Hard reload backstop unmute fired — element was still muted at 5500ms (initial: ' + (wasInitiallyUnmuted ? 'unmuted, we pre-muted' : 'already-muted on entry — recovering from silent Twitch re-mute') + ')');
                                    }
                                }
                                // Same leaked-pre-mute catch as in restore(), at the backstop — see #248.
                                if (v && v !== cur && v.isConnected && v.muted && wasInitiallyUnmuted
                                    && !playerBufferState.userPauseIntent) {
                                    v.muted = false;
                                    console.log('[AD DEBUG] Backstop — cleared leaked pre-mute on the original element (cur resolved to a different <video>) — issue #248');
                                }
                            } catch {}
                        }, 5500);
                    }
                } catch {}
            }
            // Set weJustPaused so the pause-listener filters out the MSE-teardown
            // pause event that Twitch dispatches on the old <video> during setSrc.
            // Without this, userPauseIntent would falsely flip to true during the
            // reload window, blocking the 5500ms backstop's unmute on stuck-muted
            // recovery (issue #200 follow-up). Reuses the existing 2s pause-listener
            // guard.
            // refreshToken as well as hardReload: a token refresh swaps the source even when
            // the media instance is reused (the iOS downgrade), so Twitch can still dispatch
            // the teardown pause. Unarmed, that reads as userPauseIntent and suppresses the
            // unmute backstop — muted stream on exactly the devices this path targets.
            if (hardReload || refreshToken) {
                playerBufferState.weJustPaused = Date.now();
            }
            const videoBeforeReload = getPlayerVideoElement();
            const reloadedAt = Date.now();
            playerState.setSrc({ isNewMediaPlayerInstance: hardReload, refreshAccessToken: refreshToken });
            postTwitchWorkerMessage('TriggeredPlayerReload');
            player.play()?.catch?.(() => {});
            // Fork (68.20.3): after a hard reload, jump to the live edge as soon as the new <video> has data instead
            // of after a fixed 3000ms: until then the player plays video from behind live that the backup already
            // showed (field log v127: 13.2s behind, 3s replayed). The 3000ms check below stays as the fallback.
            let liveEdgeDone = false;
            const liveEdgeTimer = hardReload ? setInterval(() => {
                try {
                    const cur = getPlayerVideoElement();
                    if (cur && cur !== videoBeforeReload) {
                        liveEdgeDone = correctPostReloadDrift(cur, hardReload, reloadedAt, false);
                    }
                } catch {}
                if (liveEdgeDone || Date.now() - reloadedAt > 2800) {
                    clearInterval(liveEdgeTimer);
                }
            }, PostReloadLiveEdgePollMs) : null;
            // Always restore muted/volume state after reload — Chrome autoplay policy can force muted.
            // Block must always run: if Twitch hasn't written LS values yet (fresh session, private mode,
            // cleared cache), the video still needs unmute after Chrome's autoplay mute on reload.
            {
                setTimeout(() => {
                    try {
                        if (currentQualityLS) {
                            localStorage.setItem(lsKeyQuality, currentQualityLS);
                        }
                        if (currentMutedLS) {
                            localStorage.setItem(lsKeyMuted, currentMutedLS);
                        }
                        if (currentVolumeLS) {
                            localStorage.setItem(lsKeyVolume, currentVolumeLS);
                        }
                        if (currentLowLatencyLS !== null) {
                            localStorage.setItem(lsKeyLowLatency, currentLowLatencyLS);
                        }
                        if (currentPersistenceLS !== null) {
                            localStorage.setItem(lsKeyPersistence, currentPersistenceLS);
                        }
                        const videos = document.getElementsByTagName('video');
                        // Respect user's mute intent: only force-unmute if LS didn't say mute.
                        // Twitch writes video-muted as '{"default":true}' when user muted via UI;
                        // Chrome autoplay policy can mute even if user didn't (no LS signal).
                        const userIntendedMute = currentMutedLS && currentMutedLS.includes('"default":true');
                        if (videos.length > 0 && videos[0].muted && !userIntendedMute) {
                            videos[0].muted = false;
                        }
                        // Correct live drift after reload (correctPostReloadDrift). Fork (68.20.3): skipped when the
                        // early live-edge check above already acted.
                        if (liveEdgeTimer) {
                            clearInterval(liveEdgeTimer);
                        }
                        if (videos.length > 0 && !liveEdgeDone) {
                            correctPostReloadDrift(videos[0], hardReload, reloadedAt, true);
                        }
                    } catch {}
                }, 3000);
            }
            return;
        }
    }
    // Live drift after a reload. For a hard reload with large drift (>5s), hard-seek to the live edge to flush
    // any A/V timestamp desync from strip+BLANK_MP4+recovery activity (drift correction at 1.1x would take
    // minutes to catch up 30-60s). For a soft reload or small drift, gradual catch-up. Fork (68.20.3): also
    // polled right after a hard reload (final = false: only the seek, so the 3000ms check still corrects a
    // small drift); returns whether it acted or found nothing to do.
    function correctPostReloadDrift(video, hardReload, reloadedAt, final) {
        if (!video || video.buffered.length === 0 || video.readyState < 3) {
            return false;
        }
        const liveEdge = video.buffered.end(video.buffered.length - 1);
        const drift = liveEdge - video.currentTime;
        if (hardReload && drift > 5 && Number.isFinite(liveEdge) && liveEdge < 3600) {
            console.log('[AD DEBUG] Post-hard-reload seek to live — ' + drift.toFixed(1) + 's behind ' + ((Date.now() - reloadedAt) / 1000).toFixed(1) + 's after the reload, jumping to live edge to flush A/V drift');
            video.currentTime = liveEdge;
            return true;
        }
        if (!final) {
            return false;
        }
        if (drift > 2) {
            console.log('[AD DEBUG] Post-reload live drift correction: ' + drift.toFixed(1) + 's behind');
            startDriftCorrection(video);
        }
        return true;
    }
    window.reloadTwitchPlayer = () => {
        doTwitchPlayerTask(false, true);
    };
    function postTwitchWorkerMessage(key, value) {
        twitchWorkers.forEach((worker) => {
            worker.postMessage({key: key, value: value});
        });
    }
    async function handleWorkerFetchRequest(fetchRequest) {
        // 5s AbortController timeout. The worker uses this path for GQL requests
        // (access tokens + ad-spoof beacons). Without a timeout, a hung GQL endpoint
        // would block the worker's backup-search loop indefinitely (until browser's
        // ~30s default), turning a slow-network blip into a multi-second player
        // freeze during the ad break. 5s is well above normal Twitch GQL response
        // (<1s) but bounds worst-case wait. AbortError flows through the existing
        // catch + FailedBackupPlayerTypes lockout naturally.
        const controller = new AbortController();
        const timeoutMs = 5000;
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await window.realFetch(fetchRequest.url, {
                ...fetchRequest.options,
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            const responseBody = await response.text();
            const responseObject = {
                id: fetchRequest.id,
                status: response.status,
                statusText: response.statusText,
                ok: response.ok,
                redirected: response.redirected,
                type: response.type,
                url: response.url,
                headers: Object.fromEntries(response.headers.entries()),
                body: responseBody
            };
            return responseObject;
        } catch (error) {
            clearTimeout(timeoutId);
            return {
                id: fetchRequest.id,
                error: error.name === 'AbortError' ? 'GQL fetch timeout (' + (timeoutMs / 1000) + 's)' : error.message
            };
        }
    }
    // Hook fetch() in the window scope to capture auth headers and modify player type requests
    function hookFetch() {
        console.log('[AD DEBUG] Window fetch hook installed');
        let hasLoggedHeaders = false;
        const realFetch = window.fetch;
        window.realFetch = realFetch;
        window.fetch = maskAsNative(function(url, init) {
            if (typeof url === 'string') {
                if (url.includes('gql')) {
                    let deviceId = init.headers['X-Device-Id'];
                    if (typeof deviceId !== 'string') {
                        deviceId = init.headers['Device-ID'];
                    }
                    if (typeof deviceId === 'string' && GQLDeviceID != deviceId) {
                        GQLDeviceID = deviceId;
                        postTwitchWorkerMessage('UpdateDeviceId', GQLDeviceID);
                    }
                    if (typeof init.headers['Client-Version'] === 'string' && init.headers['Client-Version'] !== ClientVersion) {
                        postTwitchWorkerMessage('UpdateClientVersion', ClientVersion = init.headers['Client-Version']);
                    }
                    if (typeof init.headers['Client-Session-Id'] === 'string' && init.headers['Client-Session-Id'] !== ClientSession) {
                        postTwitchWorkerMessage('UpdateClientSession', ClientSession = init.headers['Client-Session-Id']);
                    }
                    if (typeof init.headers['Client-Integrity'] === 'string' && init.headers['Client-Integrity'] !== ClientIntegrityHeader) {
                        postTwitchWorkerMessage('UpdateClientIntegrityHeader', ClientIntegrityHeader = init.headers['Client-Integrity']);
                    }
                    if (typeof init.headers['Authorization'] === 'string' && init.headers['Authorization'] !== AuthorizationHeader) {
                        postTwitchWorkerMessage('UpdateAuthorizationHeader', AuthorizationHeader = init.headers['Authorization']);
                    }
                    if (!hasLoggedHeaders && GQLDeviceID && AuthorizationHeader) {
                        hasLoggedHeaders = true;
                        console.log('[AD DEBUG] GQL headers captured — DeviceId: ' + (GQLDeviceID ? 'yes' : 'no') + ', Auth: ' + (AuthorizationHeader ? 'yes' : 'no') + ', Integrity: ' + (ClientIntegrityHeader ? 'yes' : 'no'));
                    }
                    // Get rid of mini player above chat - TODO: Reject this locally instead of having server reject it
                    if (init && typeof init.body === 'string' && init.body.includes('PlaybackAccessToken') && init.body.includes('picture-by-picture')) {
                        init.body = '';
                    }
                    if (ForceAccessTokenPlayerType && typeof init.body === 'string' && init.body.includes('PlaybackAccessToken')) {
                        let replacedPlayerType = '';
                        const newBody = JSON.parse(init.body);
                        if (Array.isArray(newBody)) {
                            for (let i = 0; i < newBody.length; i++) {
                                if (newBody[i]?.variables?.playerType && newBody[i]?.variables?.playerType !== ForceAccessTokenPlayerType) {
                                    replacedPlayerType = newBody[i].variables.playerType;
                                    newBody[i].variables.playerType = ForceAccessTokenPlayerType;
                                }
                            }
                        } else {
                            if (newBody?.variables?.playerType && newBody?.variables?.playerType !== ForceAccessTokenPlayerType) {
                                replacedPlayerType = newBody.variables.playerType;
                                newBody.variables.playerType = ForceAccessTokenPlayerType;
                            }
                        }
                        if (replacedPlayerType) {
                            console.log(`[AD DEBUG] Replaced '${replacedPlayerType}' player type with '${ForceAccessTokenPlayerType}' player type`);
                            init.body = JSON.stringify(newBody);
                        }
                    }
                }
                if (url.includes('edge.ads.twitch.tv')) {
                    const csaiType = url.includes('bp=midroll') ? 'midroll' : url.includes('bp=preroll') ? 'preroll' : 'unknown';
                    countCsaiRequest(csaiType, 'fetch');
                }
            }
            // After the CSAI counter on purpose, so a replay page still reports its tally (68.22.0)
            if (shouldBlockVodAdRequest(url, 'fetch')) {
                return Promise.reject(new TypeError('Failed to fetch'));
            }
            return realFetch.apply(this, arguments);
        }, 'fetch');
    }
    // Fork (68.19.1, ported from ryanbr 68.5.24-68.5.27, ryanbr/TwitchAdSolutions#245): the page's real visibility.
    // FrankerFaceZ Enhancing overrides document.hidden on the document itself (Object.defineProperty) and reports
    // "visible" for a few seconds after the tab is left, then sends its own visibilitychange; reading the getter
    // from Document.prototype bypasses that. Falls back to document.hidden. Main thread; never throws.
    // Fork (68.21.3, from ryanbr 68.5.31): hidden and not in picture-in-picture, i.e. the browser may not be presenting video
    // frames at all. Main thread only.
    function isVideoPresentationHidden() {
        return isDocumentHidden() && !(typeof document !== 'undefined' && document.pictureInPictureElement);
    }
    function isDocumentHidden() {
        if (isDocumentHidden.read === undefined) {
            isDocumentHidden.read = null;
            try {
                const proto = typeof Document !== 'undefined' && Document.prototype;
                const desc = proto && Object.getOwnPropertyDescriptor(proto, 'hidden');
                const wdesc = proto && Object.getOwnPropertyDescriptor(proto, 'webkitHidden');
                const g = (desc && desc.get) || (document.__lookupGetter__ && document.__lookupGetter__('hidden'));
                const wg = (wdesc && wdesc.get) || (document.__lookupGetter__ && document.__lookupGetter__('webkitHidden'));
                if (g || wg) {
                    isDocumentHidden.read = function() {
                        if (g && g.call(document) === true) {
                            return true;
                        }
                        if (wg && wg.call(document) === true) {
                            return true;
                        }
                        return false;
                    };
                }
            } catch {}
        }
        if (isDocumentHidden.read) {
            try {
                return isDocumentHidden.read();
            } catch {}
        }
        return typeof document !== 'undefined' && !!document.hidden;
    }
    // Set up visibility overrides and localStorage hooks to preserve player state across reloads
    function onContentLoaded() {
        if (document.getElementById('seventv-extension')) {
            console.log('[AD DEBUG] Warning: 7TV extension detected — may cause black screen or buffering issues. If you experience problems, try disabling 7TV.');
        }
        // Resume the player on tab focus if Twitch paused it during an ad on a hidden tab.
        // Previously also spoofed document.hidden / visibilityState / hasFocus and swallowed
        // the events on the capture phase. That broke other extensions that key off real
        // visibility (e.g. BetterTTV "Mute Invisible Player"). Resume-on-focus alone is
        // enough to keep playback alive across hidden→visible transitions during ads.
        // Sync'd with TTV-AB v6.5.0.
        // Fork (68.19.1, from ryanbr 68.5.24-68.5.27, ryanbr/TwitchAdSolutions#245; field report #51: a VOD paused
        // on purpose started playing on a tab switch with FrankerFaceZ Enhancing). A resume needs evidence: vaft
        // must have SEEN the tab go hidden (real visibility, isDocumentHidden) while the video was playing. The old
        // `true` default resumed a paused video it had never seen playing whenever the hidden event was missed or
        // faked. userPauseIntent is not consulted: Twitch's own ad pause sets it too, and that pause is the one this
        // handler exists to undo, so it is cleared instead. getPlayerVideoElement(), not the first <video> on the
        // page, which can be a side or chat ad element.
        let sawHidden = false;
        let wasVideoPlaying = false;
        const visibilityChange = () => {
            const video = getPlayerVideoElement();
            if (!video) return;
            if (isDocumentHidden()) {
                sawHidden = true;
                wasVideoPlaying = !video.paused && !video.ended;
                return;
            }
            if (!playerBufferState.hasStreamStarted) {
                playerBufferState.hasStreamStarted = true;
            }
            if (sawHidden && wasVideoPlaying && !video.ended && video.paused) {
                playerBufferState.userPauseIntent = false;
                video.play()?.catch?.(() => {});
            }
            // Fork (68.21.2, #61): 1s after the resume above, since doTwitchPlayerTask ignores a paused player
            const deferredReloadKind = takeDeferredEndOfBreakReload(playerBufferState.inAdBreak, Date.now());
            if (deferredReloadKind) {
                setTimeout(() => doTwitchPlayerTask(false, true, deferredReloadKind), 1000);
            }
        };
        document.addEventListener('visibilitychange', visibilityChange);
        // Hooks for preserving volume / resolution
        try {
            const keysToCache = [
                'video-quality',
                'video-muted',
                'volume',
                'lowLatencyModeEnabled',// Low Latency
                'persistenceEnabled',// Mini Player
            ];
            const cachedValues = new Map();
            for (let i = 0; i < keysToCache.length; i++) {
                cachedValues.set(keysToCache[i], localStorage.getItem(keysToCache[i]));
            }
            const realSetItem = localStorage.setItem;
            localStorage.setItem = maskAsNative(function(key, value) {
                if (cachedValues.has(key)) {
                    cachedValues.set(key, value);
                }
                realSetItem.apply(this, arguments);
            }, 'setItem');
            const realGetItem = localStorage.getItem;
            localStorage.getItem = maskAsNative(function(key) {
                if (cachedValues.has(key)) {
                    return cachedValues.get(key);
                }
                return realGetItem.apply(this, arguments);
            }, 'getItem');
            if (localStorage.getItem === realGetItem) {
                // These hooks are useful to preserve player state on player reload
                // Firefox doesn't allow hooking of localStorage functions but chrome does
                localStorageHookFailed = true;
            }
        } catch (err) {
            console.log('localStorageHooks failed ' + err)
            localStorageHookFailed = true;
        }
    }
    declareOptions(window);
    try {
        const lsReloadAfterAd = localStorage.getItem('twitchAdSolutions_reloadPlayerAfterAd');
        if (lsReloadAfterAd !== null) {
            ReloadPlayerAfterAd = lsReloadAfterAd === 'true';
        }
        const lsReloadCooldown = parseInt(localStorage.getItem('twitchAdSolutions_reloadCooldownSeconds'));
        if (!isNaN(lsReloadCooldown) && lsReloadCooldown >= 0) {
            ReloadCooldownSeconds = lsReloadCooldown;
        }
        const lsDisableReloadCap = localStorage.getItem('twitchAdSolutions_disableReloadCap');
        if (lsDisableReloadCap !== null) {
            DisableReloadCap = lsDisableReloadCap === 'true';
        }
        const lsDriftRate = parseFloat(localStorage.getItem('twitchAdSolutions_driftCorrectionRate'));
        if (!isNaN(lsDriftRate) && lsDriftRate >= 0) {
            DriftCorrectionRate = lsDriftRate;
        }
        const lsEarlyReload = parseInt(localStorage.getItem('twitchAdSolutions_earlyReloadPollThreshold'));
        if (!isNaN(lsEarlyReload) && lsEarlyReload >= 0) {
            EarlyReloadPollThreshold = lsEarlyReload;
        }
        const lsPlayerType = localStorage.getItem('twitchAdSolutions_playerType');
        if (lsPlayerType !== null) {
            ForceAccessTokenPlayerType = lsPlayerType;
        }
        const lsPinBackup = localStorage.getItem('twitchAdSolutions_pinBackupPlayerType');
        if (lsPinBackup !== null) {
            PinBackupPlayerType = lsPinBackup === 'true';
        }
        const lsPreferLow = localStorage.getItem('twitchAdSolutions_preferLowQualityBackup');
        if (lsPreferLow === 'false') {
            PreferLowQualityBackup = false;
            console.log('[AD DEBUG] PreferLowQualityBackup disabled via localStorage — sticky CSAI path only, no autoplay fallback or escape hatch');
        }
        const lsFastAutoplay = localStorage.getItem('twitchAdSolutions_fastAutoplayFirstTry');
        if (lsFastAutoplay === 'false') {
            FastAutoplayFirstTry = false;
            console.log('[AD DEBUG] FastAutoplayFirstTry disabled via localStorage — full Source-tier probe on every break (no autoplay fast-path)');
        }
        const lsLowQualityFirst = localStorage.getItem('twitchAdSolutions_lowQualityFirst');
        if (lsLowQualityFirst === 'false') {
            LowQualityFirst = false;
            console.log('[AD DEBUG] LowQualityFirst disabled via localStorage — Source types probed before autoplay (360p)');
        }
        if (localStorage.getItem('twitchAdSolutions_deferHiddenReload') === 'false') {
            hiddenReloadState.enabled = false;
            console.log('[AD DEBUG] DeferHiddenReload disabled via localStorage — end-of-break reloads run in a hidden tab too');
        }
        if (localStorage.getItem('twitchAdSolutions_errorRecovery') === 'false') {
            playerErrorState.enabled = false;
            console.log('[AD DEBUG] Player error recovery disabled via localStorage — no reload when Twitch shows an error after a vaft reload');
        }
        if (localStorage.getItem('twitchAdSolutions_disableVodAdBlock') === 'true') {
            vodAdBlockState.enabled = false;
            console.log('[AD DEBUG] Replay (VOD) ad blocking disabled via localStorage');
        }
        const lsUntrackedReload = localStorage.getItem('twitchAdSolutions_untrackedReload');
        if (lsUntrackedReload === 'false') {
            UntrackedReload = false;
            console.log('[AD DEBUG] UntrackedReload disabled via localStorage — no player reload when an untracked playlist carries ads');
        }
        if (localStorage.getItem('twitchAdSolutions_staggeredBackupSessions') === 'false') {
            StaggeredBackupSessions = false;
            console.log('[AD DEBUG] StaggeredBackupSessions disabled via localStorage — every ad-laden backup session is replaced after ' + Math.round(BackupSessionMaxAdAgeMs / 1000) + 's of ads');
        }
        if (localStorage.getItem('twitchAdSolutions_sitePs4Backup') === 'false') {
            SitePs4Backup = false;
            console.log('[AD DEBUG] SitePs4Backup disabled via localStorage — site-PS4 is not probed on prerolls');
        }
        if (localStorage.getItem('twitchAdSolutions_warmBackup') === 'true') {
            WarmBackup = true;
            console.log('[AD DEBUG] WarmBackup enabled via localStorage (test) — a 360p backup session is kept alive in the background');
        }
        if (localStorage.getItem('twitchAdSolutions_keepBackupSessions') === 'false') {
            KeepBackupSessions = false;
            console.log('[AD DEBUG] KeepBackupSessions disabled via localStorage — an ad-laden backup gets a new access token on every poll');
        }
        if (localStorage.getItem('twitchAdSolutions_backupTokensSignedOut') === 'false') {
            BackupTokensSignedOut = false;
            console.log('[AD DEBUG] Signed-out backup tokens disabled via localStorage — backup streams are requested with your login, session and device headers');
        }
        if (localStorage.getItem('twitchAdSolutions_switchBackupLogin') === 'false') {
            SwitchBackupLogin = false;
            console.log('[AD DEBUG] SwitchBackupLogin disabled via localStorage — backups stay signed out even when every signed-out backup has ads');
        }
        if (localStorage.getItem('twitchAdSolutions_liveMarkerBreakEnd') === 'false') {
            LiveMarkerBreakEnd = false;
            console.log('[AD DEBUG] LiveMarkerBreakEnd disabled via localStorage — a break ends when its leftover ad markers are gone (~20-30s after the ad)');
        }
        if (localStorage.getItem('twitchAdSolutions_androidBackups') === 'false') {
            AndroidBackups = false;
            console.log('[AD DEBUG] AndroidBackups disabled via localStorage — site-android and picture-by-picture-android are not requested');
        }
        if (localStorage.getItem('twitchAdSolutions_pictureByPictureBackup') === 'false') {
            PictureByPictureBackup = false;
            console.log('[AD DEBUG] PictureByPictureBackup disabled via localStorage — picture-by-picture is not tried when every other backup type carries ads');
        }
        const lsAlignBackupSequence = localStorage.getItem('twitchAdSolutions_alignBackupSequence');
        if (lsAlignBackupSequence === 'false') {
            AlignBackupSequence = false;
            console.log('[AD DEBUG] AlignBackupSequence disabled via localStorage — backup playlists keep their own media sequence numbers');
        }
        const lsBackupSwapFirst = localStorage.getItem('twitchAdSolutions_backupSwapFirst');
        if (lsBackupSwapFirst === 'false') {
            BackupSwapFirst = false;
            console.log('[AD DEBUG] BackupSwapFirst disabled via localStorage — using sticky CSAI path (strip on native stream)');
        }
        const lsDisableAdSpoofing = localStorage.getItem('twitchAdSolutions_disableAdSpoofing');
        if (lsDisableAdSpoofing === 'false') {
            DisableAdSpoofing = false;
            console.log('[AD DEBUG] AdSpoofing enabled via localStorage opt-in — firing GQL ad-tracking beacons on ad detect');
        }
        const lsRecoverFromSilentMute = localStorage.getItem('twitchAdSolutions_recoverFromSilentMute');
        if (lsRecoverFromSilentMute === 'false') {
            RecoverFromSilentMute = false;
            console.log('[AD DEBUG] RecoverFromSilentMute disabled via localStorage — hard-reload backstop respects already-muted state, mid-session manual mutes preserved across reloads');
        }
        const lsSoftReloadNoStrip = localStorage.getItem('twitchAdSolutions_softReloadNoStrip');
        if (lsSoftReloadNoStrip === 'false') {
            SoftReloadNoStrip = false;
            console.log('[AD DEBUG] SoftReloadNoStrip disabled via localStorage — post-ad reload always hard, even on no-strip CSAI breaks (issue #129)');
        }
        const lsDisablePostBreakWedge = localStorage.getItem('twitchAdSolutions_disablePostBreakWedge');
        if (lsDisablePostBreakWedge === 'true') {
            DisablePostBreakWedge = true;
            console.log('[AD DEBUG] Post-break video-wedge recovery DISABLED via localStorage — audio-alive/video-frozen after a break will not be auto-recovered');
        }
        const lsHideAdOverlay = localStorage.getItem('twitchAdSolutions_hideAdOverlay');
        if (lsHideAdOverlay === 'true') {
            const style = document.createElement('style');
            style.textContent = '.tas-adblock-overlay { display: none !important; }';
            (document.head || document.documentElement).appendChild(style);
        }
    } catch {}
    console.log('[AD DEBUG] Config: ReloadPlayerAfterAd = ' + ReloadPlayerAfterAd + ', ForceAccessTokenPlayerType = ' + ForceAccessTokenPlayerType + ', PinBackupPlayerType = ' + PinBackupPlayerType);
    // Fork (68.16.1): update notice. uBlock Origin reloads its resource only now and then, so a uBlock user can stay
    // on an old version without noticing (Tampermonkey/Violentmonkey update on their own). At most once a day the
    // tiny vaft/version.json is fetched (never awaited, every error ignored, no credentials); the result is cached
    // in localStorage so each page load can show the notice. Opt-out: twitchAdSolutions_updateCheck=false
    const UpdateCheckUrl = 'https://raw.githubusercontent.com/Helli24/TwitchAdSolutions/master/vaft/version.json';
    const UpdateCheckIntervalMs = 24 * 60 * 60 * 1000;
    const UpdateCheckCacheKey = 'twitchAdSolutions_updateCheckCache';
    // Fork (68.18.0, from ryanbr 68.5.103 / ryanbr#342, as TTV-AB does): whether the saved video-quality preference
    // names a fixed quality. Only then is the playing rendition saved before a reload so it survives it; under Auto
    // Twitch saves {"default":"auto"}, and overwriting that pinned the reloaded player to whatever Auto had picked.
    function isFixedQualityPreference(raw) {
        try {
            if (typeof raw !== 'string' || !raw) {
                return false;
            }
            const parsed = JSON.parse(raw);
            const group = parsed && typeof parsed === 'object' ? parsed.default : parsed;
            return typeof group === 'string' && group.trim() !== '' && group.trim().toLowerCase() !== 'auto';
        } catch {
            return false;
        }
    }
    function updateNoticeFor(latest, ourVersion) {
        if (!latest || !Number.isFinite(latest.internal) || latest.internal <= ourVersion) {
            return null;
        }
        return '[AD DEBUG] Update available: vaft v' + latest.internal + (latest.version ? ' (' + latest.version + ')' : '') + ' — this is v' + ourVersion + '. Userscript: check for updates in Tampermonkey/Violentmonkey. uBlock Origin: https://github.com/Helli24/TwitchAdSolutions#updating-the-ublock-origin-version';
    }
    async function checkForUpdate() {
        try {
            if (localStorage.getItem('twitchAdSolutions_updateCheck') === 'false') {
                return;
            }
            let cached = null;
            try {
                cached = JSON.parse(localStorage.getItem(UpdateCheckCacheKey) || 'null');
            } catch {}
            if (!cached || !(Date.now() - cached.checkedAt < UpdateCheckIntervalMs)) {
                const response = await (window.realFetch || fetch)(UpdateCheckUrl, { cache: 'no-store', credentials: 'omit' });
                if (response.status !== 200) {
                    return;
                }
                const data = await response.json();
                cached = { checkedAt: Date.now(), internal: Number(data.internal), version: String(data.version || '') };
                localStorage.setItem(UpdateCheckCacheKey, JSON.stringify(cached));
            }
            const notice = updateNoticeFor(cached, ourTwitchAdSolutionsVersion);
            if (notice) {
                console.log(notice);
            }
        } catch {}
    }
    // User mute intent: a mute/unmute of the player <video> within 1.5s of input aimed at the player (click,
    // drag or wheel on the player, or a key pressed outside a text field: Twitch's mute button, volume slider,
    // "m") is the user's choice; changes without such input are Twitch's own (autoplay policy, silent re-mute
    // after a reload, volume restore on a new media element). Typing in chat does not count, and neither does
    // vaft's own pre-mute during a hard reload: either would mark a Twitch re-mute as the user's and switch
    // off its recovery. Media events do not bubble, so listen in the capture phase on document.
    function trackUserMuteIntent() {
        const inPlayer = (el) => !!el && typeof el.closest === 'function' && !!el.closest('.video-player, [data-a-target="video-player"]');
        const isTextField = (el) => !!el && (el.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ''));
        const markPointer = (e) => { if (inPlayer(e.target)) playerBufferState.lastUserInputAt = Date.now(); };
        document.addEventListener('pointerdown', markPointer, true);
        document.addEventListener('pointerup', markPointer, true);
        document.addEventListener('pointermove', (e) => { if (e.buttons) markPointer(e); }, true);// volume slider drag
        document.addEventListener('wheel', markPointer, { capture: true, passive: true });
        document.addEventListener('keydown', (e) => { if (!isTextField(e.target)) playerBufferState.lastUserInputAt = Date.now(); }, true);
        document.addEventListener('volumechange', (e) => {
            try {
                const target = e.target;
                if (!(target instanceof HTMLVideoElement) || target !== getPlayerVideoElement()) return;
                if (target.muted && Date.now() - playerBufferState.lastOwnMuteAt < 1000) return;
                if (Date.now() - playerBufferState.lastUserInputAt > 1500) return;
                if (playerBufferState.userMuteIntent !== target.muted) {
                    playerBufferState.userMuteIntent = target.muted;
                    console.log('[AD DEBUG] User ' + (target.muted ? 'muted' : 'unmuted') + ' the player — ' + (target.muted ? 'reloads will keep it muted' : 'silent re-mute recovery active again'));
                }
            } catch {}
        }, true);
    }
    trackUserMuteIntent();
    hookWindowWorker();
    hookFetch();
    // Hook XHR to detect CSAI ad requests that bypass fetch
    const realXHROpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = maskAsNative(function(method, url) {
        if (typeof url === 'string' && url.includes('edge.ads.twitch.tv')) {
            const csaiType = url.includes('bp=midroll') ? 'midroll' : url.includes('bp=preroll') ? 'preroll' : 'unknown';
            countCsaiRequest(csaiType, 'xhr');
        }
        if (shouldBlockVodAdRequest(url, 'xhr')) {
            // .invalid never resolves, so the request fails with an ordinary network error (68.22.0)
            arguments[1] = 'https://blocked-vod-ad.invalid/';
        }
        return realXHROpen.apply(this, arguments);
    }, 'open');
    if (PlayerBufferingFix) {
        monitorPlayerBuffering();
    }
    if (document.readyState === "complete" || document.readyState === "interactive") {
        onContentLoaded();
    } else {
        window.addEventListener("DOMContentLoaded", function() {
            onContentLoaded();
        });
    }
    window.simulateAds = (depth) => {
        if (depth === undefined || depth < 0) {
            console.log('Ad depth parameter required (0 = no simulated ad, 1+ = use backup player for given depth)');
            return;
        }
        postTwitchWorkerMessage('SimulateAds', depth);
    };
    window.allSegmentsAreAdSegments = () => {
        postTwitchWorkerMessage('AllSegmentsAreAdSegments');
    };
})();
