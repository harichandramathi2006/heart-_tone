import { memo } from "react";
import { Play, Pause, Heart, MoreHorizontal } from "lucide-react";
import { EqBars } from "../ui/EqBars";
import { bestImg, onImgErr } from "../../lib/helpers";
import { FALLBACK_IMG } from "../../lib/constants";
import { useUIStore } from "../../store/uiStore";
import { useApp } from "../../context/AppContext";
import { ArtistLinks } from "../ui/ArtistLinks";

interface SongCardProps {
  song: any;
  isCurrent: boolean;
  isPlaying: boolean;
  onPlay: () => void;
}

export const SongCard = memo(({
  song,
  isCurrent,
  isPlaying,
  onPlay,
}: SongCardProps) => {
  const { likedSongs, handleLike } = useApp();
  const img = bestImg(song.image) || FALLBACK_IMG;
  const isLiked = !!likedSongs[song.id];

  return (
    <div
      onClick={onPlay}
      onContextMenu={(e) => {
        e.preventDefault();
        useUIStore.getState().showContextMenu(e.clientX, e.clientY, song);
      }}
      className={`flex-shrink-0 w-[8.75rem] sm:w-[10.5rem] p-2 sm:p-3 rounded-2xl cursor-pointer transition-colors duration-200 group md:hover:-translate-y-1 ${
        isCurrent
          ? "bg-sp-green/[0.06] border border-sp-green/20"
          : "bg-white/[0.02] hover:bg-white/[0.06] border border-transparent hover:border-white/[0.06]"
      }`}
    >
      <div className="relative mb-2 sm:mb-3 rounded-xl overflow-hidden bg-white/[0.04]">
        <img
          src={img}
          alt={song.name || ""}
          onError={onImgErr}
          loading="lazy"
          decoding="async"
          className="w-full aspect-square object-cover transition-transform duration-300 md:group-hover:scale-105 md:group-hover:brightness-50"
        />
        <div
          className="hidden md:block absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-200"
        />
        {/* Like + More buttons on hover (desktop) */}
        <div
          className="hidden md:flex absolute top-1.5 right-1.5 gap-1 z-20 opacity-0 group-hover:opacity-100 transition-opacity duration-200"
        >
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleLike(song);
            }}
            className="w-7 h-7 rounded-full bg-black/75 flex items-center justify-center hover:bg-black/90 transition-colors"
            aria-label="Like"
          >
            <Heart
              size={12}
              className={isLiked ? "text-red-500 fill-red-500" : "text-white"}
            />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              useUIStore.getState().showContextMenu(e.clientX, e.clientY, song);
            }}
            className="w-7 h-7 rounded-full bg-black/75 flex items-center justify-center hover:bg-black/90 transition-colors"
            aria-label="More"
          >
            <MoreHorizontal size={12} className="text-white" />
          </button>
        </div>
        <div
          className={`absolute inset-0 flex items-center justify-center pointer-events-none transition-opacity duration-200 ${
            isCurrent && isPlaying ? "opacity-100" : "opacity-0 md:group-hover:opacity-100"
          }`}
        >
          {isCurrent && isPlaying ? (
            <EqBars size="lg" />
          ) : (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onPlay();
              }}
              className="w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-sp-green flex items-center justify-center md:hover:scale-110 transition-transform duration-200 pointer-events-auto"
              style={{ boxShadow: "0 6px 20px rgba(29,185,84,0.45)" }}
              aria-label="Play"
            >
              <Play size={16} className="text-black fill-black ml-0.5" />
            </button>
          )}
        </div>
      </div>
      <p
        className={`text-[12px] sm:text-[13px] font-semibold truncate leading-tight ${isCurrent ? "text-sp-green" : "text-white"}`}
      >
        {song.name}
      </p>
      <p className="text-[10px] sm:text-[11px] text-sp-sub/70 truncate mt-0.5 sm:mt-1">
        <ArtistLinks song={song} />
      </p>
      {song.reason && (
        <p className="text-[9px] text-white/40 font-medium truncate mt-0.5">
          {song.reason}
        </p>
      )}
    </div>
  );
});
SongCard.displayName = "SongCard";
