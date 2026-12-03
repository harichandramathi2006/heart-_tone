import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { usePlayerStore } from "../store/playerStore";
import { useQueueStore } from "../store/queueStore";
import { logHistory, getAutoplaySongs } from "../api/backend";
import { bestImg, getArtists } from "../lib/helpers";
import { normalizeSongs } from "../utils/normalizeSong";
import {
  registerMediaControls,
  updateMediaMetadata,
  clearMediaMetadata,
  updatePositionState,
} from "../capacitor/musicControls";
import { getBestAudioUrl, getBestImageUrl } from "../utils/getBestAudioUrl";
import {
  initBackgroundAudio,
  registerPlayerGetters,
} from "../capacitor/lifecycle";
import { Capacitor } from "@capacitor/core";
import { isNative } from "../utils/platform";
import { analytics } from "../services/analytics";
import { useDuo } from "../duo/useDuo";
import { useDuoStore } from "../duo/duoStore";
import { getOfflineBlob } from "../utils/offlineDB";
import toast from "react-hot-toast";

interface PlayerContextType {
  audioRef: React.RefObject<HTMLAudioElement>;
  handleSeek: (time: number) => void;
  duo: {
    createSession: (name: string) => Promise<string | null>;
    joinSession: (code: string, name: string) => Promise<boolean>;
    endSession: () => void;
    sendMessage: (payload: string | { text?: string; audio?: string; type?: "text" | "voice"; duration?: number }) => void;
  };
}

const LIVE_BACKEND_URL = "https://heart-tone-l4h3.onrender.com";
function getBackendUrl(): string {
  const raw = import.meta.env.VITE_BACKEND_URL || "";
  return (
    isNative() && (!raw || raw.includes("localhost"))
      ? LIVE_BACKEND_URL
      : raw || LIVE_BACKEND_URL
  ).replace(/\/$/, "");
}

const PlayerContext = createContext<PlayerContextType | null>(null);

export const PlayerProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // Fine-grained selectors so high-frequency currentTime ticks NEVER re-render the app shell
  const currentSong = usePlayerStore((s) => s.currentSong);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const volume = usePlayerStore((s) => s.volume);
  const isMuted = usePlayerStore((s) => s.isMuted);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const autoplay = usePlayerStore((s) => s.autoplay);
  const duration = usePlayerStore((s) => s.duration);
  const setCurrentTime = usePlayerStore((s) => s.setCurrentTime);
  const setDuration = usePlayerStore((s) => s.setDuration);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const playSong = usePlayerStore((s) => s.playSong);
  const pause = usePlayerStore((s) => s.pause);
  const resume = usePlayerStore((s) => s.resume);
  const seekTo = usePlayerStore((s) => s.seekTo);
  const setIsPlaying = usePlayerStore((s) => s.setIsPlaying);
  const setIsBuffering = usePlayerStore((s) => s.setIsBuffering);
  const sleepTimerActive = usePlayerStore((s) => s.sleepTimerActive);
  const hasSleepTimerSeconds = usePlayerStore((s) => s.sleepTimerSecondsLeft !== null);
  const sleepTimerEndOnTrack = usePlayerStore((s) => s.sleepTimerEndOnTrack);

  const next = useQueueStore((s) => s.next);
  const prev = useQueueStore((s) => s.prev);
  const queue = useQueueStore((s) => s.queue);
  const queueIndex = useQueueStore((s) => s.queueIndex);
  const addLast = useQueueStore((s) => s.addLast);

  // ── Refs & Synchronization Flags ──────────────────────────────────
  const isRemoteActionRef = useRef(false);
  // Tracks src transitions — browser fires spurious 'pause' events when src changes.
  // We must ignore those to avoid consuming isRemoteActionRef and falsely setting isPlaying=false.
  const srcJustChangedRef = useRef(false);
  // Safety timer: clear srcJustChangedRef after a timeout so pause isn't blocked forever
  const srcChangedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Stall & error recovery: automatically fall back to lower bitrate / fresh backend stream URL
  const stallRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stallRecoveryAttemptsRef = useRef(0);
  const errorRecoveryAttemptsRef = useRef(0);
  const lastErrorSongIdRef = useRef<string | null>(null);
  // Separate flag for remote song changes so the song-sync effect doesn't echo them back.
  const isRemoteSongChangeRef = useRef(false);

  // Stable actions for useDuo to call
  const playSongRef = useRef<
    ((song: any, queue: any[], fromDuo?: boolean) => void) | null
  >(null);
  useEffect(() => {
    playSongRef.current = (song) => {
      playSong(song);
    };
  }, [playSong]);

  const currentSongRef = useRef(currentSong);
  useEffect(() => {
    currentSongRef.current = currentSong;
  }, [currentSong]);

  const queueRef = useRef(queue);
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  const isPlayingRef = useRef(isPlaying);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const addToast = useCallback((msg: string, type: string = "info") => {
    if (type === "success") toast.success(msg);
    else if (type === "error") toast.error(msg);
    else toast(msg);
  }, []);

  const duo = useDuo({
    playSongRef,
    audioRef: audioRef as React.RefObject<HTMLAudioElement>,
    currentSongRef,
    queueRef,
    setIsPlaying,
    setCurrentTime,
    addToast,
    isRemoteActionRef,
    isPlayingRef,
    isRemoteSongChangeRef,
  });

  // ── Flag: has the very first audio source been loaded yet? ────────
  // This prevents syncing the initial empty/null state to partner.
  const hasEverLoadedRef = useRef(false);

  // ── Log play history + bust dashboard cache on every new song ────────
  const loggedSongRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentSong) return;
    if (loggedSongRef.current === currentSong.id) return; // already logged this song
    if (currentSong._isOffline || currentSong.id?.startsWith("local_")) return;
    loggedSongRef.current = currentSong.id;

    // Log to backend — invalidates Redis dashboard cache server-side
    logHistory({
      songId: currentSong.id,
      title: currentSong.name || "",
      artist: getArtists(currentSong),
      artistId: (currentSong.artists as any)?.primary?.[0]?.id || currentSong.artist_map?.primary_artists?.[0]?.id || "",
      albumArt: bestImg(currentSong.image) || "",
      duration: Number(currentSong.duration) || 0,
      source: "player",
      language: currentSong.language || "",
    }).catch(() => {});

    // Bust frontend sessionStorage dashboard cache so HomePage re-fetches
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key?.startsWith("ss_dashboard")) sessionStorage.removeItem(key);
      }
    } catch {}
  }, [currentSong?.id]);

  // ── Seek handler: updates BOTH audio element AND state ──────────────
  const handleSeek = useCallback(
    (time: number) => {
      if (audioRef.current) {
        audioRef.current.currentTime = time;
      }
      seekTo(time);
      duo.syncSeek(time);
    },
    [seekTo, duo],
  );

  // ── consolidated Audio & Source Control ─────────────────────────
  // Fixes the "image only changed" race condition by ensuring play()
  // is only called after src is set and ready.
  useEffect(() => {
    if (!audioRef.current || !currentSong) return;

    let isCancelled = false;

    const resolveAndHandle = async () => {
      let targetSrc = "";
      if (currentSong._isOffline || currentSong.id?.startsWith("local_")) {
        // For downloaded/local songs, try to load the blob from IndexedDB first
        const blob = await getOfflineBlob(currentSong.id);
        if (blob) {
          targetSrc = URL.createObjectURL(blob);
        } else {
          // Fallback to the known URL if fetching the blob failed
          const rawUrl = currentSong.downloadUrl?.[0]?.url || "";
          if (rawUrl && (rawUrl.startsWith("file://") || rawUrl.startsWith("content://") || rawUrl.startsWith("/"))) {
            targetSrc = Capacitor.convertFileSrc(rawUrl);
          } else {
            targetSrc = rawUrl;
          }
        }
      } else {
        // ── Priority order for instant playback (no blocking network round-trips) ──
        // 1. Best quality from downloadUrl array (320kbps → 160kbps → …)
        // 2. streamUrl (pre-resolved by backend search)
        // 3. Backend re-fetch via /api/search/stream-url (only if both above are missing)
        const bestFromDownload = getBestAudioUrl(currentSong.downloadUrl);
        if (bestFromDownload) {
          targetSrc = bestFromDownload;
        } else if (
          currentSong.streamUrl &&
          typeof currentSong.streamUrl === "string" &&
          currentSong.streamUrl.startsWith("http")
        ) {
          targetSrc = currentSong.streamUrl;
        }

        // Fallback: if no URL available (expired or missing), re-fetch from API
        if (
          !targetSrc &&
          (currentSong.id || currentSong.name) &&
          !currentSong.id?.startsWith("local_")
        ) {
          try {
            const BACKEND = getBackendUrl();
            const qs = new URLSearchParams({
              id: currentSong.id || "",
              title: currentSong.name || "",
              artist: getArtists(currentSong) || "",
            });
            const resp = await fetch(
              `${BACKEND}/api/search/stream-url?${qs.toString()}`,
              { credentials: "include" },
            );
            if (resp.ok) {
              const data = await resp.json();
              if (data.streamUrl) {
                targetSrc = data.streamUrl.replace(/&amp;/g, "&");
              } else if (data.downloadUrl?.length) {
                targetSrc = getBestAudioUrl(data.downloadUrl) || "";
              }
              // Hydrate downloadUrl cleanly without re-triggering playSong reset
              if (data.downloadUrl?.length || data.streamUrl) {
                usePlayerStore.setState((s) =>
                  s.currentSong?.id === currentSong.id
                    ? {
                        currentSong: {
                          ...s.currentSong,
                          ...(data.streamUrl ? { streamUrl: data.streamUrl } : {}),
                          ...(data.downloadUrl?.length ? { downloadUrl: data.downloadUrl } : {}),
                        },
                      }
                    : {},
                );
              }
            }
          } catch (e) {
            console.warn("[Player] Stream URL re-fetch failed:", e);
          }
        }
      }

      if (isCancelled) return;

      // Safety net: decode any remaining HTML entities
      if (targetSrc && targetSrc.includes("&amp;")) {
        targetSrc = targetSrc.replace(/&amp;/g, "&");
      }

      // Only update src if it's actually different (avoid unnecessary reloads)
      if (audioRef.current!.src !== targetSrc) {
        // Mark that we're swapping src — the browser will fire a spurious
        // 'pause' event that must NOT update isPlaying or consume isRemoteActionRef.
        srcJustChangedRef.current = true;
        // Safety net: clear the flag after 3s in case loadedmetadata never fires
        if (srcChangedTimerRef.current)
          clearTimeout(srcChangedTimerRef.current);
        srcChangedTimerRef.current = setTimeout(() => {
          srcJustChangedRef.current = false;
          srcChangedTimerRef.current = null;
        }, 3000);

        // Clear any pending stall recovery when we swap src
        if (stallRecoveryTimerRef.current) {
          clearTimeout(stallRecoveryTimerRef.current);
          stallRecoveryTimerRef.current = null;
        }
        stallRecoveryAttemptsRef.current = 0;

        audioRef.current!.removeAttribute("crossOrigin");
        audioRef.current!.src = targetSrc;
      } else {
        // Src didn't change — any pause() below is intentional, not spurious.
        // Clear the flag so onPause can properly sync the pause event.
        srcJustChangedRef.current = false;
        if (srcChangedTimerRef.current) {
          clearTimeout(srcChangedTimerRef.current);
          srcChangedTimerRef.current = null;
        }
      }

      // Check fresh store state to avoid closure staleness on rapid clicks
      const currentState = usePlayerStore.getState();
      if (
        currentState.isPlaying &&
        currentState.currentSong?.id === currentSong.id
      ) {
        // We use catch() to handle "interrupted by new request" errors gracefully
        audioRef.current!.play().catch(() => {});
      } else {
        audioRef.current!.pause();
      }

      hasEverLoadedRef.current = true;
    };

    resolveAndHandle();

    return () => {
      isCancelled = true;
    };
  }, [currentSong?.id, isPlaying]);

  // ── Consolidated SoulLink Sync ────────────────────────────────────
  // Prevents infinite loops by checking isRemoteActionRef.

  // 1. DEDUPLICATED: Sync Play/Pause state is now handled natively via the <audio> element's onPlay/onPause events (bottom of file)
  // to avoid React state race conditions.

  // 2. Sync Song/Queue changes — only for locally-initiated changes
  useEffect(() => {
    const isDuoActive = useDuoStore.getState().active;
    if (!isDuoActive) return;

    // If this song change was triggered by the partner (remote), skip the echo.
    if (isRemoteSongChangeRef.current) {
      isRemoteSongChangeRef.current = false;
      return;
    }

    if (currentSong) {
      const q = queue.length ? queue : [currentSong];
      const idx = Math.max(
        q.findIndex((s) => s.id === currentSong.id),
        0,
      );
      duo.syncSongChange(currentSong, q, idx);
    }
  }, [currentSong?.id, queue, duo]);

  // ── Volume & Media Controls ──────────────────────────────────────
  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = isMuted ? 0 : volume;
  }, [volume, isMuted]);

  useEffect(() => {
    registerMediaControls({
      onPlay: resume,
      onPause: pause,
      onNext: () => {
        const n = next(repeatMode);
        if (n) {
          analytics.track("song_skip", { direction: "next", from_song_id: currentSong?.id, to_song_id: n.id });
          playSong(n);
        }
      },
      onPrev: () => {
        const p = prev();
        if (p) {
          analytics.track("song_skip", { direction: "prev", from_song_id: currentSong?.id, to_song_id: p.id });
          playSong(p);
        }
      },
      onSeek: (v) => {
        if (audioRef.current) audioRef.current.currentTime = v;
        seekTo(v);
      },
    });
  }, [resume, pause, next, prev, repeatMode, playSong, seekTo, currentSong?.id]);

  useEffect(() => {
    if (currentSong) {
      updateMediaMetadata(currentSong, isPlaying);
      if (duration) {
        updatePositionState(usePlayerStore.getState().currentTime, duration);
      }
    } else {
      clearMediaMetadata();
    }
  }, [currentSong?.id, isPlaying, duration]);

  useEffect(() => {
    if (!isNative()) return;
    registerPlayerGetters(
      () => usePlayerStore.getState().currentSong,
      () => usePlayerStore.getState().isPlaying,
    );
    initBackgroundAudio();
  }, []);

  // Pre-fetch autoplay suggestions when approaching the end of the queue (remaining <= 4)
  const lastAutoplayFetchedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoplay || !currentSong) return;
    if (currentSong._isOffline || currentSong.id?.startsWith("local_")) return;

    const remaining = queue.length - queueIndex - 1;
    if (remaining <= 4 && queue.length > 0) {
      const targetAnchorSong = queue[queue.length - 1] || currentSong;
      if (!targetAnchorSong || targetAnchorSong._isOffline || targetAnchorSong.id?.startsWith("local_")) return;

      const fetchKey = `${targetAnchorSong.id}_${queue.length}`;
      if (lastAutoplayFetchedRef.current === fetchKey) return;
      lastAutoplayFetchedRef.current = fetchKey;

      const queueIds = queue.map((s: any) => s.id).filter(Boolean);

      const fetchWithRetry = (retriesLeft = 1) => {
        getAutoplaySongs(targetAnchorSong.id, "similar", queueIds)
          .then((data) => {
            const songs: any[] = data?.songs ?? [];
            if (!songs.length) {
              lastAutoplayFetchedRef.current = null;
              return;
            }
            const normalized = normalizeSongs(songs);
            const existingIds = new Set(useQueueStore.getState().queue.map((s: any) => s.id));
            const newSongs = normalized.filter((s: any) => s.id && !existingIds.has(s.id));
            newSongs.forEach((s: any) => addLast(s));
          })
          .catch((err) => {
            lastAutoplayFetchedRef.current = null;
            if (retriesLeft > 0) {
              console.warn("[Player] Autoplay pre-fetch failed, retrying in 2s...", err);
              setTimeout(() => fetchWithRetry(retriesLeft - 1), 2000);
            } else {
              console.warn("[Player] Autoplay pre-fetch failed after retry:", err);
            }
          });
      };

      fetchWithRetry();
    }
  }, [autoplay, currentSong?.id, queue, queueIndex, addLast]);

  // ── Sleep Timer Countdown Logic ────────────────────────────────────
  useEffect(() => {
    if (!sleepTimerActive || sleepTimerEndOnTrack || !hasSleepTimerSeconds) {
      return;
    }

    const timer = setInterval(() => {
      const {
        sleepTimerActive: active,
        sleepTimerSecondsLeft: seconds,
        sleepTimerEndOnTrack: endOnTrack,
        setSleepTimer: updateTimer,
        pause: pausePlayer,
      } = usePlayerStore.getState();

      if (!active || endOnTrack || seconds === null) return;

      if (seconds <= 1) {
        pausePlayer();
        updateTimer(null);
        toast("Sleep timer finished — playback stopped 🌙");
      } else {
        updateTimer(seconds - 1, false);
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [sleepTimerActive, sleepTimerEndOnTrack, hasSleepTimerSeconds]);

  // ── Audio Element Handlers ──────────────────────────────────────
  const handleTimeUpdate = () => {
    if (audioRef.current) setCurrentTime(audioRef.current.currentTime);
  };

  // canplay: audio has enough data to start playing — clear buffering spinner
  const handleCanPlay = () => {
    setIsBuffering(false);
    // On Android/iOS the browser may not auto-play after a src change — force it
    if (usePlayerStore.getState().isPlaying && audioRef.current?.paused) {
      audioRef.current.play().catch(() => {});
    }
  };

  // waiting/stalled: audio is waiting for more data — show buffering spinner
  // After 6s of stalling, attempt to recover by re-fetching a fresh CDN URL.
  const handleWaiting = () => {
    setIsBuffering(true);
    const song = usePlayerStore.getState().currentSong;
    if (!song || song._isOffline || song.id?.startsWith("local_")) return;
    if (stallRecoveryTimerRef.current) return; // recovery already scheduled

    stallRecoveryTimerRef.current = setTimeout(async () => {
      stallRecoveryTimerRef.current = null;
      if (!audioRef.current) return;
      const currentState = usePlayerStore.getState();
      if (!currentState.isPlaying || currentState.currentSong?.id !== song.id) return;
      if (stallRecoveryAttemptsRef.current >= 2) return; // max 2 retries
      stallRecoveryAttemptsRef.current++;

      try {
        const BACKEND = getBackendUrl();
        const qs = new URLSearchParams({
          id: song.id || "",
          title: song.name || "",
          artist: getArtists(song) || "",
        });
        const resp = await fetch(`${BACKEND}/api/search/stream-url?${qs.toString()}`, { credentials: "include" });
        if (resp.ok) {
          const data = await resp.json();
          const freshUrl = (data.streamUrl || getBestAudioUrl(data.downloadUrl) || "").replace(/&amp;/g, "&");
          if (freshUrl && freshUrl !== audioRef.current.src) {
            const savedTime = audioRef.current.currentTime;
            srcJustChangedRef.current = true;
            audioRef.current.removeAttribute("crossOrigin");
            audioRef.current.src = freshUrl;
            audioRef.current.currentTime = savedTime;
            audioRef.current.play().catch(() => {});
          }
        }
      } catch {}
    }, 2500);
  };

  const handleStalled = () => {
    // stalled = network stopped delivering data, trigger same recovery path
    handleWaiting();
  };

  const handleLoadedMetadata = () => {
    // New src is now loaded — any future pause events are real user actions.
    srcJustChangedRef.current = false;
    if (srcChangedTimerRef.current) {
      clearTimeout(srcChangedTimerRef.current);
      srcChangedTimerRef.current = null;
    }
    // Audio loaded — cancel any pending stall recovery
    if (stallRecoveryTimerRef.current) {
      clearTimeout(stallRecoveryTimerRef.current);
      stallRecoveryTimerRef.current = null;
    }
    stallRecoveryAttemptsRef.current = 0;
    setIsBuffering(false);
    if (audioRef.current) {
      const dur = audioRef.current.duration;
      if (dur && isFinite(dur)) setDuration(dur);
    }
  };

  const handleEnded = () => {
    if (currentSong) {
      analytics.track("song_complete", {
        song_id: currentSong.id,
        song_title: currentSong.name,
        artist: getArtists(currentSong),
      });
    }

    const {
      sleepTimerActive: timerActive,
      sleepTimerEndOnTrack: endTrack,
      setSleepTimer: updateTimer,
    } = usePlayerStore.getState();

    if (timerActive && endTrack) {
      pause();
      updateTimer(null);
      toast("Sleep timer finished — playback stopped 🌙");
      return;
    }

    if (repeatMode === "one") {
      if (audioRef.current) {
        audioRef.current.currentTime = 0;
        audioRef.current.play();
      }
    } else {
      const n = next(repeatMode);
      if (n) {
        playSong(n);
      } else {
        // Queue exhausted — fetch autoplay suggestions if enabled
        const { autoplay: ap, currentSong: song } = usePlayerStore.getState();
        if (ap && song && !song._isOffline && !song.id?.startsWith("local_")) {
          toast("Finding similar songs...");
          const fetchWithRetry = (retriesLeft = 1) => {
            getAutoplaySongs(song.id)
              .then((data) => {
                const songs: any[] = data?.songs ?? [];
                if (!songs.length) { pause(); return; }
                songs.forEach((s) => addLast(s));
                // Advance past the now-extended queue
                const nextSong = useQueueStore.getState().next(repeatMode);
                if (nextSong) playSong(nextSong);
                else pause();
              })
              .catch((err) => {
                if (retriesLeft > 0) {
                  console.warn("[Player] Queue exhausted autoplay fetch failed, retrying in 2.5s...", err);
                  setTimeout(() => fetchWithRetry(retriesLeft - 1), 2500);
                } else {
                  console.error("[Player] Queue exhausted autoplay fetch failed after retry:", err);
                  toast.error("Couldn't load more songs — check your connection");
                  pause();
                }
              });
          };

          fetchWithRetry();
        } else {
          pause();
        }
      }
    }
  };

  // ── FIX: prevent random pauses from buffering/browser events ──────
  const handlePause = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (srcJustChangedRef.current) return;
    const shouldBePlaying = usePlayerStore.getState().isPlaying;
    if (shouldBePlaying && !audio.ended && !audio.seeking) {
      setIsBuffering(true);
      return;
    }
    if (!audio.seeking && !audio.ended) {
      setIsPlaying(false);
      if (currentSong) {
        analytics.track("song_pause", {
          song_id: currentSong.id,
          song_title: currentSong.name,
          current_time: usePlayerStore.getState().currentTime,
        });
      }
    }
  };

  const handlePlay = () => {
    setIsPlaying(true);
    if (currentSong) {
      analytics.track("song_play", {
        song_id: currentSong.id,
        song_title: currentSong.name,
        artist: getArtists(currentSong),
        duration: currentSong.duration,
      });
    }
  };

  const handleError = async () => {
    const song = usePlayerStore.getState().currentSong;
    const songId = song?.id || null;
    if (lastErrorSongIdRef.current !== songId) {
      lastErrorSongIdRef.current = songId;
      errorRecoveryAttemptsRef.current = 0;
    }

    // Attempt seamless recovery (lower bitrate fallback or fresh backend decrypted URL)
    if (
      song &&
      !song._isOffline &&
      !songId?.startsWith("local_") &&
      errorRecoveryAttemptsRef.current < 2 &&
      audioRef.current
    ) {
      errorRecoveryAttemptsRef.current++;
      const currentSrc = audioRef.current.src || "";

      // Step 1: Try next lower quality URL in downloadUrl array (e.g. 160kbps -> 96kbps)
      const candidates = (song.downloadUrl || [])
        .map((d: any) => String(d?.url || d?.link || "").replace(/&amp;/g, "&"))
        .filter((u: string) => u.startsWith("http") && u !== currentSrc);

      if (errorRecoveryAttemptsRef.current === 1 && candidates.length > 0) {
        srcJustChangedRef.current = true;
        audioRef.current.removeAttribute("crossOrigin");
        audioRef.current.src = candidates[candidates.length > 1 ? 1 : 0];
        audioRef.current.play().catch(() => {});
        return;
      }

      // Step 2: Re-resolve fresh CDN URL from backend (Direct JioSaavn + DES decrypt + mirror fallback)
      try {
        const BACKEND = getBackendUrl();
        const qs = new URLSearchParams({
          id: song.id || "",
          title: song.name || "",
          artist: getArtists(song) || "",
        });
        const resp = await fetch(`${BACKEND}/api/search/stream-url?${qs.toString()}`, {
          credentials: "include",
        });
        if (resp.ok) {
          const data = await resp.json();
          const freshUrl = String(data.streamUrl || getBestAudioUrl(data.downloadUrl) || "").replace(/&amp;/g, "&");
          if (freshUrl && freshUrl !== currentSrc && usePlayerStore.getState().currentSong?.id === songId) {
            srcJustChangedRef.current = true;
            audioRef.current.removeAttribute("crossOrigin");
            audioRef.current.src = freshUrl;
            audioRef.current.play().catch(() => {});
            usePlayerStore.setState((s) =>
              s.currentSong?.id === songId
                ? {
                    currentSong: {
                      ...s.currentSong,
                      streamUrl: freshUrl,
                      ...(data.downloadUrl?.length ? { downloadUrl: data.downloadUrl } : {}),
                    },
                  }
                : {},
            );
            return;
          }
        }
      } catch {}
    }

    console.error("[AudioEngine] Playback error for:", song?.name);
    analytics.logError(`Playback error for ${song?.name || "Unknown"}`, false, {
      song_id: song?.id,
    });
    setIsPlaying(false);
    // Auto-skip on error after 2s delay
    setTimeout(() => {
      if (repeatMode !== "one") {
        const n = next(repeatMode);
        if (n) playSong(n);
      }
    }, 2000);
  };

  const contextValue = useMemo(
    () => ({
      audioRef: audioRef as React.RefObject<HTMLAudioElement>,
      handleSeek,
      duo: {
        createSession: duo.createSession,
        joinSession: duo.joinSession,
        endSession: duo.endSession,
        sendMessage: duo.sendMessage,
      },
    }),
    [handleSeek, duo.createSession, duo.joinSession, duo.endSession, duo.sendMessage],
  );

  return (
    <PlayerContext.Provider value={contextValue}>
      {children}
      <audio
        ref={audioRef}
        onTimeUpdate={handleTimeUpdate}
        onEnded={handleEnded}
        onLoadedMetadata={handleLoadedMetadata}
        onPlay={(e) => {
          handlePlay();
          const isDuoActive = useDuoStore.getState().active;
          if (isDuoActive) {
            if (isRemoteActionRef.current) {
              isRemoteActionRef.current = false; // Consume the remote action
            } else {
              duo.syncPlay(e.currentTarget.currentTime, currentSong?.id || "");
            }
          }
        }}
        onPause={(e) => {
          // Skip spurious pause events fired by the browser during src changes
          if (srcJustChangedRef.current) return;
          handlePause();
          const isDuoActive = useDuoStore.getState().active;
          if (isDuoActive) {
            if (isRemoteActionRef.current) {
              isRemoteActionRef.current = false; // Consume the remote action
            } else {
              duo.syncPause(e.currentTarget.currentTime);
            }
          }
        }}
        className="hidden"
        preload="auto"
        onCanPlay={handleCanPlay}
        onCanPlayThrough={handleCanPlay}
        onWaiting={handleWaiting}
        onStalled={handleStalled}
        onError={handleError}
      />
    </PlayerContext.Provider>
  );
};

export const usePlayer = () => {
  const context = useContext(PlayerContext);
  if (!context) throw new Error("usePlayer must be used within PlayerProvider");
  return context;
};
