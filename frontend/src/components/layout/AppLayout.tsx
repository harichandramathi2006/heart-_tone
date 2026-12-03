import { useState, useEffect, useCallback, useMemo, lazy, Suspense } from "react";
import { Outlet, useNavigate, useLocation } from "react-router-dom";
import { AnimatePresence } from "framer-motion";
import { Search, Music2, Heart, ChevronLeft, WifiOff, Download } from "lucide-react";
import { useNetwork } from "../../providers/NetworkProvider";
import { usePlayerStore } from "../../store/playerStore";
import { useQueueStore } from "../../store/queueStore";
import { useUIStore } from "../../store/uiStore";
import { Sidebar } from "./Sidebar";
import { MobileNav } from "./MobileNav";
import { PlayerBar } from "../player";
import { AuthGateModal } from "../ui/AuthGateModal";
import { checkForUpdate, UpdateInfo } from "../../utils/updateChecker";

// Lazy-load heavy overlays so initial AppLayout parse & paint stays super fast on mobile
const NowPlayingView = lazy(() =>
  import("../player/NowPlayingView").then((m) => ({ default: m.NowPlayingView })),
);
const QueuePanel = lazy(() =>
  import("../player/QueuePanel").then((m) => ({ default: m.QueuePanel })),
);
const ContextMenu = lazy(() =>
  import("../ui/ContextMenu").then((m) => ({ default: m.ContextMenu })),
);
const AIPlaylistModal = lazy(() =>
  import("../ui/AIPlaylistModal").then((m) => ({ default: m.AIPlaylistModal })),
);
const AnnouncementModal = lazy(() =>
  import("../ui/AnnouncementModal").then((m) => ({ default: m.AnnouncementModal })),
);
const AnnouncementPanel = lazy(() =>
  import("../ui/AnnouncementPanel").then((m) => ({ default: m.AnnouncementPanel })),
);
const UpdatePopup = lazy(() =>
  import("../UpdatePopup").then((m) => ({ default: m.UpdatePopup })),
);
import { AppContext } from "../../context/AppContext";
import { useAuthGate } from "../../hooks/useAuthGate";
import { useLikedSongs } from "../../hooks";
import { usePlayer } from "../../providers/PlayerProvider";
import {
  bestImg,
  extractColor,
  hashColor,
  getArtists,
} from "../../lib/helpers";
import * as api from "../../api/backend";
import { normalizeSongs } from "../../utils/normalizeSong";
import toast from "react-hot-toast";
import { useAnnouncements } from "../../hooks/useAnnouncements";

export function AppLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const { gate, isAuthenticated } = useAuthGate();
  useAnnouncements();

  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [showUpdatePopup, setShowUpdatePopup] = useState(false);

  // Background update check on startup
  useEffect(() => {
    const timer = setTimeout(() => {
      const dismissed = sessionStorage.getItem("dismissed_update_v");
      checkForUpdate().then((info) => {
        if (info && (info.mandatory || info.force || dismissed !== info.version)) {
          setUpdateInfo(info);
          setShowUpdatePopup(true);
        }
      });
    }, 2500);
    return () => clearTimeout(timer);
  }, []);

  const { isOnline } = useNetwork();
  const isSearchPage = location.pathname === "/search";
  const isDownloadsPage = location.pathname === "/downloads";
  const showOfflineOverlay = !isOnline && !isDownloadsPage;
  const [liveQuery, setLiveQuery] = useState("");
  const [npOpen, setNpOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [bgColor, setBgColor] = useState("#121212");

  // Close fullscreen player when navigating to a different page
  useEffect(() => {
    setNpOpen(false);
  }, [location.pathname]);

  const { handleSeek } = usePlayer();

  // Fine-grained selectors so AppLayout NEVER re-renders on currentTime (4x/sec)
  const currentSong = usePlayerStore((s) => s.currentSong);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const volume = usePlayerStore((s) => s.volume);
  const isShuffle = usePlayerStore((s) => s.isShuffle);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const duration = usePlayerStore((s) => s.duration);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat);
  const playSong = usePlayerStore((s) => s.playSong);
  const pause = usePlayerStore((s) => s.pause);
  const setPlayerExpanded = usePlayerStore((s) => s.setPlayerExpanded);

  // Sync local npOpen to store isPlayerExpanded
  useEffect(() => {
    setPlayerExpanded(npOpen);
  }, [npOpen, setPlayerExpanded]);

  const queue = useQueueStore((s) => s.queue);
  const queueIndex = useQueueStore((s) => s.queueIndex);
  const next = useQueueStore((s) => s.next);
  const prev = useQueueStore((s) => s.prev);
  const move = useQueueStore((s) => s.move);
  const remove = useQueueStore((s) => s.remove);
  const shuffle = useQueueStore((s) => s.shuffle);
  const setQueue = useQueueStore((s) => s.setQueue);
  const addLast = useQueueStore((s) => s.addLast);

  const [likedSongs, toggleLike, setAllLiked] = useLikedSongs(isAuthenticated);
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed);

  // Dynamic bg color from current song
  useEffect(() => {
    if (!currentSong) return;
    const img = bestImg(currentSong.image);
    if (img) extractColor(img).then((c) => c && setBgColor(c));
    else setBgColor(hashColor(currentSong.id));
  }, [currentSong?.id]);

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (document.activeElement as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      }
      if (e.key === "q" || e.key === "Q") setQueueOpen((p) => !p);
      if ((e.ctrlKey || e.metaKey) && e.key === "k") {
        e.preventDefault();
        navigate("/search");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [togglePlay, navigate]);

  const handleLike = useCallback(
    (song: any) => {
      gate(() => {
        const wasLiked = !!likedSongs[song.id];
        toggleLike(song);
        toast(
          wasLiked ? "Removed from Liked Songs" : "Added to Liked Songs ♥",
          {
            icon: wasLiked ? "💔" : "❤️",
            duration: 2000,
          },
        );
        if (wasLiked) api.unlikeSong(song.id).catch(() => {});
        else
          api
            .likeSong({
              songId: song.id,
              title: song.name || "",
              artist: getArtists(song),
              albumArt: bestImg(song.image) || "",
              duration: Number(song.duration) || 0,
              downloadUrl: (song.downloadUrl || song.download_url || []).map((u: any) => ({
                quality: u.quality || "",
                url: u.url || u.link || "",
              })),
            })
            .catch(() => {});
      }, "Sign in to save this song to your library");
    },
    [likedSongs, toggleLike, gate],
  );

  const handleNext = useCallback(() => {
    const n = next(repeatMode);
    if (n) {
      playSong(n);
    } else {
      const { autoplay: ap, currentSong: song } = usePlayerStore.getState();
      if (ap && song && !song._isOffline && !song.id?.startsWith("local_")) {
        toast("Finding up next...");
        api.getAutoplaySongs(song.id)
          .then((data) => {
            const songs: any[] = data?.songs ?? [];
            if (!songs.length) {
              pause();
              return;
            }
            const normalized = normalizeSongs(songs);
            if (!normalized.length) {
              pause();
              return;
            }
            normalized.forEach((s) => addLast(s));
            const nextSong = useQueueStore.getState().next(repeatMode);
            if (nextSong) {
              playSong(nextSong);
            } else {
              pause();
            }
          })
          .catch((err) => {
            console.error("[Player] Autoplay fetch failed:", err);
            pause();
          });
      } else {
        pause();
      }
    }
  }, [next, repeatMode, playSong, addLast, pause]);

  const appContextValue = useMemo(() => ({
    currentSong,
    isPlaying,
    playSong: (song: any, songs?: any[]) => {
      if (songs)
        setQueue(
          songs,
          songs.findIndex((s) => s.id === song.id),
        );
      playSong(song);
    },
    likedSongs,
    handleLike,
    setLikedSongs: setAllLiked,
    recentlyPlayed: [],
    handlePlayPause: togglePlay,
    addToQueue: (song: any) => useQueueStore.getState().addLast(song),
    playNext: (song: any) => useQueueStore.getState().addNext(song),
  }), [currentSong, isPlaying, likedSongs, handleLike, setAllLiked, setQueue, playSong, togglePlay]);

  return (
    <AppContext.Provider value={appContextValue}>
      <div className="flex h-[100dvh] bg-sp-black overflow-hidden font-sans">
        <AuthGateModal />
        <Sidebar />

        <div
          className={`flex-1 transition-all duration-300 flex flex-col overflow-hidden relative
          ${sidebarCollapsed ? "md:ml-[4.5rem]" : "md:ml-[17rem]"} 
          ${queueOpen ? "md:mr-80" : ""}`}
        >
          {/* Top Header */}
          {!isSearchPage && (
            <header
              className="pt-mobile-header flex-shrink-0 flex items-center gap-2 sm:gap-3 px-3 sm:px-6 pb-2.5 md:pb-3 sticky top-0 z-20 bg-[#08080a]/95 md:backdrop-blur-xl border-b border-white/[0.04]"
            >
              <button
                onClick={() => navigate("/")}
                className="flex items-center gap-2 flex-shrink-0 md:hidden active:scale-95 transition-transform"
              >
                <div className="w-8 h-8 rounded-xl overflow-hidden flex items-center justify-center shadow-lg shadow-pink-500/20 border border-white/[0.08] bg-black flex-shrink-0">
                  <img src="/icon.png" alt="HeartTone" className="w-full h-full object-cover" />
                </div>
                <span className="hidden min-[360px]:inline text-base sm:text-lg font-bold text-white tracking-tight flex-shrink-0">
                  HeartTone
                </span>
              </button>

              <div className="hidden md:flex gap-2">
                <button
                  onClick={() => navigate(-1)}
                  className="w-8 h-8 rounded-full bg-white/5 flex items-center justify-center hover:bg-white/10 transition-colors"
                >
                  <ChevronLeft size={18} />
                </button>
              </div>

              <div
                className="flex-1 min-w-0 relative max-w-xl cursor-text"
                onClick={() => navigate("/search")}
              >
                <Search
                  size={15}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40 pointer-events-none"
                />
                <input
                  type="text"
                  value={liveQuery}
                  onClick={() => navigate("/search")}
                  onChange={(e) => {
                    setLiveQuery(e.target.value);
                    navigate(
                      e.target.value.trim()
                        ? `/search?q=${encodeURIComponent(e.target.value)}`
                        : "/search",
                    );
                  }}
                  onFocus={() => navigate("/search")}
                  placeholder="Search songs, artists..."
                  className="w-full bg-white/[0.06] border border-white/[0.08] hover:bg-white/[0.1] focus:bg-white/[0.12] focus:border-white/20 rounded-full pl-9 pr-3.5 py-2 text-xs sm:text-sm text-white placeholder-white/35 transition-all outline-none cursor-pointer truncate"
                />
              </div>
            </header>
          )}

          {/* Main Content */}
          <main
            className={`flex-1 overflow-y-auto smooth-scroll ${!isSearchPage ? "px-4 md:px-8 pb-[calc(11.5rem+env(safe-area-inset-bottom,0px))] md:pb-24" : ""}`}
            style={{
              WebkitOverflowScrolling: "touch",
              overscrollBehaviorY: "contain",
            }}
          >
            <Outlet />
          </main>

          {/* ── Offline Overlay — covers content, NOT PlayerBar/MobileNav ── */}
          {showOfflineOverlay && (
            <div className="absolute inset-0 z-30 bg-sp-black/95 md:backdrop-blur-xl flex flex-col items-center justify-center gap-5 px-6 animate-fadeIn">
              {/* Pulse ring */}
              <div className="relative">
                <div
                  className="absolute inset-0 rounded-full bg-white/5 animate-ping"
                  style={{ animationDuration: "3s" }}
                />
                <div className="relative w-20 h-20 sm:w-24 sm:h-24 rounded-full bg-white/[0.04] border border-white/[0.06] flex items-center justify-center">
                  <WifiOff className="w-8 h-8 sm:w-10 sm:h-10 text-white/30" />
                </div>
              </div>

              <div className="text-center">
                <h2 className="text-xl sm:text-2xl font-bold text-white">
                  You're Offline
                </h2>
                <p className="text-xs sm:text-sm text-white/40 mt-2 max-w-xs mx-auto leading-relaxed">
                  No worries — your downloaded songs are still available
                </p>
              </div>

              <button
                onClick={() => navigate("/downloads")}
                className="flex items-center gap-2.5 px-6 py-3 rounded-full bg-sp-green text-black font-bold text-sm hover:scale-105 active:scale-95 transition-all duration-200 shadow-lg shadow-sp-green/20"
              >
                <Download size={18} strokeWidth={2.5} />
                Go to Downloads
              </button>

              <p className="text-[10px] text-white/20 mt-2">
                Player controls still work below ↓
              </p>
            </div>
          )}
        </div>

        {/* Overlays & Player */}
        <Suspense fallback={null}>
          {queueOpen && currentSong && (
            <QueuePanel
              queue={queue}
              queueIndex={queueIndex}
              currentSong={currentSong}
              onClose={() => setQueueOpen(false)}
              onJump={(idx) => {
                const s = queue[idx];
                if (s) {
                  setQueue(queue, idx);
                  playSong(s);
                }
              }}
              onMove={move}
              onRemove={remove}
            />
          )}
        </Suspense>

        <PlayerBar
          currentSong={currentSong}
          isPlaying={isPlaying}
          duration={duration}
          volume={volume}
          shuffle={isShuffle}
          repeat={repeatMode}
          likedSongs={likedSongs}
          onPlayPause={togglePlay}
          onSeek={handleSeek}
          onSeekStart={() => {}}
          onSeekEnd={() => {}}
          onVolume={setVolume}
          onPrev={() => {
            const p = prev();
            if (p) playSong(p);
          }}
          onNext={handleNext}
          onShuffle={toggleShuffle}
          onRepeat={cycleRepeat}
          onLike={handleLike}
          onOpenFullscreen={() => setNpOpen(true)}
          onToggleQueue={() => setQueueOpen(!queueOpen)}
          queueOpen={queueOpen}
        />

        <Suspense fallback={null}>
          <AnimatePresence>
            {currentSong && npOpen && (
              <NowPlayingView
                isOpen={npOpen}
                onOpen={() => setNpOpen(true)}
                currentSong={currentSong}
                isPlaying={isPlaying}
                duration={duration}
                volume={volume}
                shuffle={isShuffle}
                repeat={repeatMode}
                liked={!!likedSongs[currentSong.id]}
                onClose={() => setNpOpen(false)}
                onPlayPause={togglePlay}
                onSeek={handleSeek}
                onSeekStart={() => {}}
                onSeekEnd={() => {}}
                onVolume={setVolume}
                onPrev={() => {
                  const p = prev();
                  if (p) playSong(p);
                }}
                onNext={handleNext}
                onShuffle={toggleShuffle}
                onRepeat={cycleRepeat}
                onLike={handleLike}
                onPlaySong={(song) => playSong(song)}
                queue={queue}
                queueIndex={queueIndex}
                onJump={(idx) => {
                  const s = queue[idx];
                  if (s) {
                    setQueue(queue, idx);
                    playSong(s);
                  }
                }}
                onMove={move}
                onRemove={remove}
                onShuffleQueue={shuffle}
              />
            )}
          </AnimatePresence>
        </Suspense>

        <MobileNav />
        <Suspense fallback={null}>
          <ContextMenu />
          <AIPlaylistModal />
          <AnnouncementModal />
          <AnnouncementPanel />

          {showUpdatePopup && updateInfo && (
            <UpdatePopup
              data={updateInfo}
              onClose={() => {
                sessionStorage.setItem("dismissed_update_v", updateInfo.version);
                setShowUpdatePopup(false);
              }}
            />
          )}
        </Suspense>
      </div>
    </AppContext.Provider>
  );
}
