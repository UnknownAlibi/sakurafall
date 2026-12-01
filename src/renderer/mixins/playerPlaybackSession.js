/**
 * 播放会话指标 mixin（Playback Session：首帧 / 卡顿 / 播放时长的本机采样）
 *
 * 从 VideoPlayer.vue 抽出的「播放会话」职责（体积棘轮要求新代码先拆职责）：
 *  - 一次媒体加载对应一个 playbackSession（generation + url 标识）
 *  - 记录首帧耗时、卡顿次数与时长、意外暂停次数、帧数与丢帧增量
 *  - 播放满 15 秒上报一次 sustained 检查点，会话结束时补报最终样本
 *
 * 依赖宿主组件提供：
 *  - data：mediaLoadGeneration / playbackIntent / currentVideo / playbackTotalFrames /
 *    playbackDroppedFrames / playbackWidth / playbackHeight / sourceFrameRate
 *  - methods：trackTimer / getCurrentQualitySnapshot / getCurrentSourceId / ensureSakuraRouteSession
 *  - 模板里的 $refs.videoElement（读取 seeking 状态）
 */
export default {
    data() {
        return {
            playbackSession: null
        };
    },
    methods: {
        beginPlaybackSession(generation, url) {
            const now = Date.now();
            this.ensureSakuraRouteSession();
            this.playbackSession = {
                generation,
                url,
                sourceId: this.getCurrentSourceId(),
                providerId: this.currentVideo?.anime?.providerId || this.currentVideo?.providerId || '',
                lineId: this.currentVideo?.lineId || this.currentVideo?.episode?.lineId || '',
                loadStartedAt: now,
                firstFrameAt: 0,
                lastPlayStartedAt: 0,
                playedMs: 0,
                stallStartedAt: 0,
                stallCount: 0,
                stallMs: 0,
                intentionalSeekUntil: 0,
                unexpectedPauseCount: 0,
                startTotalFrames: 0,
                startDroppedFrames: 0,
                checkpointTimer: null,
                checkpointReported: false,
                reported: false
            };
        },

        markPlaybackSessionPlaying(firstFrame = true) {
            const session = this.playbackSession;
            if (!session || session.generation !== this.mediaLoadGeneration) return;
            const now = Date.now();
            if (firstFrame && !session.firstFrameAt) {
                session.firstFrameAt = now;
                session.startTotalFrames = this.playbackTotalFrames || 0;
                session.startDroppedFrames = this.playbackDroppedFrames || 0;
            }
            if (session.stallStartedAt) {
                session.stallMs += Math.max(0, now - session.stallStartedAt);
                session.stallStartedAt = 0;
            }
            if (session.firstFrameAt && this.playbackIntent && !session.lastPlayStartedAt) {
                session.lastPlayStartedAt = now;
            }
            this.schedulePlaybackSessionCheckpoint();
        },

        pausePlaybackSession() {
            const session = this.playbackSession;
            if (!session) return;
            const now = Date.now();
            if (session.lastPlayStartedAt) {
                session.playedMs += Math.max(0, now - session.lastPlayStartedAt);
                session.lastPlayStartedAt = 0;
            }
        },

        markPlaybackSessionStall() {
            const session = this.playbackSession;
            if (!session?.firstFrameAt || session.stallStartedAt || !this.playbackIntent) return;
            if (Date.now() < session.intentionalSeekUntil || this.$refs.videoElement?.seeking) return;
            this.pausePlaybackSession();
            session.stallCount += 1;
            session.stallStartedAt = Date.now();
        },

        markIntentionalSeek() {
            const session = this.playbackSession;
            if (!session?.firstFrameAt) return;
            this.pausePlaybackSession();
            session.intentionalSeekUntil = Date.now() + 3000;
        },

        currentPlaybackSessionPlayedMs(session = this.playbackSession, now = Date.now()) {
            if (!session) return 0;
            return session.playedMs + (session.lastPlayStartedAt
                ? Math.max(0, now - session.lastPlayStartedAt)
                : 0);
        },

        buildPlaybackSessionMetrics(session, now = Date.now()) {
            const totalFrames = Math.max(0, (this.playbackTotalFrames || 0) - session.startTotalFrames);
            const droppedFrames = Math.max(0, (this.playbackDroppedFrames || 0) - session.startDroppedFrames);
            const quality = this.getCurrentQualitySnapshot() || {};
            const playedMs = this.currentPlaybackSessionPlayedMs(session, now);
            const stallMs = session.stallMs + (session.stallStartedAt
                ? Math.max(0, now - session.stallStartedAt)
                : 0);
            return {
                metrics: {
                    startupMs: Math.max(0, session.firstFrameAt - session.loadStartedAt),
                    playedMs: Math.round(playedMs),
                    stallCount: session.stallCount,
                    stallMs: Math.round(stallMs),
                    unexpectedPauseCount: session.unexpectedPauseCount,
                    totalFrames,
                    droppedFrames,
                    width: this.playbackWidth || 0,
                    height: this.playbackHeight || quality.height || 0,
                    bitrate: quality.bitrate || 0,
                    frameRate: this.sourceFrameRate || quality.frameRate || 0,
                    sustained: playedMs >= 15000
                },
                quality
            };
        },

        reportPlaybackSessionSample(session, reason) {
            if (!session?.firstFrameAt) return;
            const { metrics, quality } = this.buildPlaybackSessionMetrics(session);
            const payload = { sample: 'session', success: true, reason, metrics, quality, lineId: session.lineId || '' };
            const providerId = session.providerId || (session.sourceId ? `cms:${session.sourceId}` : '');
            if (providerId && window.electronAPI?.sourceProviderReportPlayback) {
                window.electronAPI.sourceProviderReportPlayback(providerId, payload).catch(() => {});
            } else if (session.sourceId && window.electronAPI?.cmsReportSourcePlayback) {
                window.electronAPI.cmsReportSourcePlayback(session.sourceId, payload).catch(() => {});
            }
        },

        schedulePlaybackSessionCheckpoint() {
            const session = this.playbackSession;
            if (!session?.firstFrameAt || session.checkpointReported || session.checkpointTimer) return;
            const playedMs = this.currentPlaybackSessionPlayedMs(session);
            const delay = Math.max(500, 15000 - playedMs);
            session.checkpointTimer = this.trackTimer(setTimeout(() => {
                if (this.playbackSession !== session || session.reported) return;
                session.checkpointTimer = null;
                if (this.currentPlaybackSessionPlayedMs(session) >= 15000) {
                    this.reportPlaybackSessionSample(session, 'sustained-checkpoint');
                    session.checkpointReported = true;
                } else if (this.playbackIntent) {
                    this.schedulePlaybackSessionCheckpoint();
                }
            }, delay));
        },

        finalizePlaybackSession(reason = 'closed') {
            const session = this.playbackSession;
            if (!session || session.reported) return;
            if (session.checkpointTimer) {
                clearTimeout(session.checkpointTimer);
                session.checkpointTimer = null;
            }
            this.pausePlaybackSession();
            const now = Date.now();
            if (session.stallStartedAt) {
                session.stallMs += Math.max(0, now - session.stallStartedAt);
                session.stallStartedAt = 0;
            }
            session.reported = true;
            this.playbackSession = null;
            if (!session.checkpointReported) this.reportPlaybackSessionSample(session, reason);
        }
    }
};
