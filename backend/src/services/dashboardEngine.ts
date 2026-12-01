import mongoose from "mongoose";
import { ListeningHistory } from "../models/ListeningHistory.js";
import { Playlist } from "../models/Playlist.js";
import { User } from "../models/User.js";
import { fetchSongById, searchSongs, normalizeSongsToCanonical, Song } from "./jiosaavn.js";
import { redisGet, redisSet, redisDel } from "./redis.js";
import {
  getTasteProfile,
  generateSeedAnchoredBatch,
  getTasteProfileBatch,
  getLanguageAwareNewReleases,
  getIndustryNewReleases,
} from "./recommendationEngine.js";

// ─── TYPES ───────────────────────────────────────────────────────────────────
export interface DashboardResponse {
  greeting: string;
  subtitle: string;
  recentlyPlayed: Song[];
  newReleases: { title: string; songs: Song[] };
  likedSongs: Song[];
  playlists: any[];
  madeForYou: { title: string; songs: Song[] };
  generatedAt: number;
  guestNewReleases?: { title: string; songs: Song[] }[];
}

const INDIAN_LANGS = new Set([
  "hindi",
  "tamil",
  "telugu",
  "punjabi",
  "malayalam",
  "kannada",
  "marathi",
  "bengali",
  "bhojpuri",
  "gujarati",
  "assamese",
  "rajasthani",
  "haryanvi",
  "harianvi",
  "odiya",
]);

function isIndianSong(song: Song): boolean {
  if (!song) return false;
  const lang = (song.language || "").toLowerCase().trim();
  if (INDIAN_LANGS.has(lang)) return true;

  const text = `${song.name || ""} ${song.primaryArtists || ""} ${song.album || ""}`;
  if (/[\u0900-\u097F\u0B80-\u0BFF\u0C00-\u0C7F\u0A00-\u0A7F\u0D00-\u0D7F]/.test(text)) {
    return true;
  }
  return false;
}

// ─── TIME-AWARE GREETING ─────────────────────────────────────────────────────
function getGreeting(name: string): {
  greeting: string;
  subtitle: string;
} {
  const hr = new Date().getHours();
  let greeting: string, subtitle: string;

  if (hr >= 5 && hr < 12) {
    greeting = `Good morning, ${name}`;
    subtitle = "Start your day with great music";
  } else if (hr >= 12 && hr < 17) {
    greeting = `Good afternoon, ${name}`;
    subtitle = "Perfect tunes for the afternoon";
  } else if (hr >= 17 && hr < 21) {
    greeting = `Good evening, ${name}`;
    subtitle = "Wind down with your favourites";
  } else {
    greeting = `Good night, ${name}`;
    subtitle = "Late night vibes, just for you";
  }

  return { greeting, subtitle };
}

// ─── IN-MEMORY + REDIS FAST CACHES ───────────────────────────────────────────
const SHARED_CHARTS_KEY = "dashboard:charts:v2";
const SHARED_CHARTS_TTL_MS = 30 * 60 * 1000;
const AUTH_DASH_TTL_MS = 90 * 1000; // 90s for logged-in personalized home

type ChartsCacheEntry = { data: { title: string; songs: Song[] }[]; cachedAt: number };
let sharedChartsMem: ChartsCacheEntry | null = null;
let sharedChartsInFlight: Promise<{ title: string; songs: Song[] }[]> | null = null;

const dashboardMemCache = new Map<string, { data: DashboardResponse; cachedAt: number }>();

export function invalidateDashboardMemoryCache(userId: string): void {
  dashboardMemCache.delete(`dashboard:${userId}`);
}

async function getSharedCharts(): Promise<{ title: string; songs: Song[] }[]> {
  if (sharedChartsMem && Date.now() - sharedChartsMem.cachedAt < SHARED_CHARTS_TTL_MS) {
    return sharedChartsMem.data;
  }

  // Try Redis before hitting JioSaavn
  try {
    const raw = await redisGet(SHARED_CHARTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ChartsCacheEntry;
      if (parsed?.data?.length && Date.now() - parsed.cachedAt < SHARED_CHARTS_TTL_MS) {
        sharedChartsMem = parsed;
        return parsed.data;
      }
    }
  } catch {}

  if (sharedChartsInFlight) return sharedChartsInFlight;

  sharedChartsInFlight = (async () => {
    try {
      const [
        rawGlobal,
        english,
        tamil,
        hindi,
        telugu,
        punjabi,
        rawLofi,
        rawWorkout,
        rawDeva,
        rawAnirudh,
        rawARRahman,
        rawYuvan,
      ] = await Promise.all([
        getIndustryNewReleases(["english", "pop", "french", "spanish", "latin"], 20),
        getIndustryNewReleases(["english"], 16),
        getIndustryNewReleases(["tamil"], 16),
        getIndustryNewReleases(["hindi"], 16),
        getIndustryNewReleases(["telugu"], 16),
        getIndustryNewReleases(["punjabi"], 16),
        searchSongs("chill lofi songs", 16).catch(() => []),
        searchSongs("gym workout songs", 16).catch(() => []),
        searchSongs("Deva Tamil hits", 16).catch(() => []),
        searchSongs("Anirudh Ravichander hits", 16).catch(() => []),
        searchSongs("A.R. Rahman Tamil hits", 16).catch(() => []),
        searchSongs("Yuvan Shankar Raja hits", 16).catch(() => []),
      ]);

      const pureGlobal = rawGlobal.filter((s) => !isIndianSong(s));
      const lofiSongs = normalizeSongsToCanonical(rawLofi).slice(0, 15);
      const workoutSongs = normalizeSongsToCanonical(rawWorkout).slice(0, 15);
      const devaSongs = normalizeSongsToCanonical(rawDeva).slice(0, 15);
      const anirudhSongs = normalizeSongsToCanonical(rawAnirudh).slice(0, 15);
      const rahmanSongs = normalizeSongsToCanonical(rawARRahman).slice(0, 15);
      const yuvanSongs = normalizeSongsToCanonical(rawYuvan).slice(0, 15);

      const sections = [
        {
          title: "Global New Releases",
          songs: (pureGlobal.length > 0 ? pureGlobal : english.filter((s) => !isIndianSong(s))).slice(0, 15),
        },
        { title: "Tamil Chartbusters", songs: tamil.slice(0, 15) },
        { title: "Best of Deva - Gaana King Hits", songs: devaSongs },
        { title: "Anirudh Musical Vibes", songs: anirudhSongs },
        { title: "A.R. Rahman Classics", songs: rahmanSongs },
        { title: "Yuvan Shankar Raja Hits", songs: yuvanSongs },
        { title: "Hindi Hits & Releases", songs: hindi.slice(0, 15) },
        { title: "Telugu Top Hits", songs: telugu.slice(0, 15) },
        { title: "Punjabi Hits & Bangers", songs: punjabi.slice(0, 15) },
        { title: "Trending English Hits", songs: english.slice(0, 15) },
        { title: "Late Night Lo-Fi & Chill", songs: lofiSongs },
        { title: "High-Energy Workout Mix", songs: workoutSongs },
      ].filter((sec) => sec.songs && sec.songs.length > 0);

      const entry: ChartsCacheEntry = { data: sections, cachedAt: Date.now() };
      sharedChartsMem = entry;
      await redisSet(SHARED_CHARTS_KEY, JSON.stringify(entry), 1800).catch(() => {});
      return sections;
    } finally {
      sharedChartsInFlight = null;
    }
  })();

  return sharedChartsInFlight;
}

// ─── MAIN DASHBOARD BUILDER ─────────────────────────────────────────────────
export async function buildDashboard(
  userId: string,
  userName: string,
): Promise<DashboardResponse> {
  const isGuest = userId === "guest";
  const cacheKey = `dashboard:${userId}`;
  const memTtl = isGuest ? SHARED_CHARTS_TTL_MS : AUTH_DASH_TTL_MS;

  // 1. Check ultra-fast in-memory cache first
  const memHit = dashboardMemCache.get(cacheKey);
  if (memHit && Date.now() - memHit.cachedAt < memTtl) {
    return memHit.data;
  }

  // 2. Check Redis cache
  const cached = await redisGet(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached) as DashboardResponse;
      if (Date.now() - parsed.generatedAt < memTtl) {
        dashboardMemCache.set(cacheKey, { data: parsed, cachedAt: Date.now() });
        return parsed;
      }
    } catch {
      /* ignore */
    }
  }

  // Start shared charts fetch immediately in parallel with user DB queries
  const sharedChartsPromise = getSharedCharts().catch(() => []);

  // Run independent database queries in parallel
  let userDoc: any = null;
  let mixSet: any = null;
  let recentHistory: any[] = [];
  let tasteProfile: any = null;
  let playlists: any[] = [];

  if (!isGuest) {
    try {
      const userObjId = new mongoose.Types.ObjectId(userId);
      const { UserMixSet } = await import("../models/UserMixSet.js");
      const { getStartOfWeek } = await import("./mixEngine.js");
      const startOfWeek = getStartOfWeek();

      // Parallelize all non-dependent MongoDB / Taste profile calls
      const [userRes, mixRes, recentRes, tasteRes, playlistsRes] = await Promise.all([
        User.findById(userId).select("name preferences likedSongs").lean(),
        UserMixSet.findOne({ userId: userObjId, weekOf: startOfWeek }).lean(),
        ListeningHistory.find({ userId: userObjId }).sort({ playedAt: -1 }).limit(30).lean(),
        getTasteProfile(userId),
        Playlist.find({ userId }).select("name description songs coverImage").lean(),
      ]);

      userDoc = userRes;
      mixSet = mixRes;
      recentHistory = recentRes;
      tasteProfile = tasteRes;
      playlists = playlistsRes;
    } catch (err) {
      console.error("[Dashboard] Parallel database queries failed:", err);
    }
  }

  // Time-aware greeting
  const resolvedName = userDoc?.name || userName;
  const { greeting, subtitle } = getGreeting(resolvedName);
  const globalExcludeIds = new Set<string>();

  // Exclude Discovery Mix songs from dynamic Made For You to prevent duplicates
  if (!isGuest && mixSet) {
    const discoveryMix = mixSet.mixes?.find((m: any) => m.key === "discovery");
    if (discoveryMix) {
      for (const sId of discoveryMix.songIds) {
        globalExcludeIds.add(sId);
      }
    }
  }

  // A. Recently Played (Distinct, latest 12 songs)
  let recentlyPlayed: Song[] = [];
  if (!isGuest && recentHistory && recentHistory.length > 0) {
    const seen = new Set<string>();
    const uniqueRecent: any[] = [];
    for (const h of recentHistory) {
      if (!seen.has(h.songId)) {
        seen.add(h.songId);
        uniqueRecent.push(h);
      }
    }

    recentlyPlayed = uniqueRecent.slice(0, 12).map((h) => ({
      id: h.songId,
      name: h.title,
      primaryArtists: h.artist || "Unknown",
      image: h.albumArt || "",
      album: "",
      albumId: "",
      duration: h.duration || 0,
      language: h.language || "",
      year: "",
      streamUrl: null,
      downloadUrl: [],
      playCount: 0,
      url: "",
    }));

    // Add to global exclusions
    for (const s of recentlyPlayed) {
      globalExcludeIds.add(s.id);
    }
  }

  // B. New Releases from Industry (generic for preferred languages, not personalized)
  let newReleasesSongs: Song[] = [];
  let newReleasesTitle = "New Releases";
  let guestNewReleases: { title: string; songs: Song[] }[] | undefined;

  let langs: string[] = ["hindi"];
  if (userDoc?.preferences?.languages && userDoc.preferences.languages.length > 0) {
    langs = userDoc.preferences.languages;
  }

  try {
    guestNewReleases = await sharedChartsPromise;
    newReleasesTitle = `New ${langs.map((l) => l.charAt(0).toUpperCase() + l.slice(1)).join(" & ")} Releases`;
  } catch (err) {
    console.error("[Dashboard] New Releases setup error:", err);
  }

  // C. Made For You & B. New Releases (if not guest) in parallel
  let madeForYouSongs: Song[] = [];
  try {
    if (isGuest) {
      const rawMadeForYou = await getTasteProfileBatch(
        null,
        Array.from(globalExcludeIds),
        45,
        null,
        "guest"
      );
      madeForYouSongs = rawMadeForYou
        .filter((s) => !globalExcludeIds.has(s.id))
        .slice(0, 36);
    } else {
      const [rawNewReleases, rawMadeForYou] = await Promise.all([
        getIndustryNewReleases(langs, 25),
        getTasteProfileBatch(
          tasteProfile,
          Array.from(globalExcludeIds),
          45,
          userDoc?.preferences,
          userId
        ),
      ]);

      newReleasesSongs = rawNewReleases
        .filter((s) => !globalExcludeIds.has(s.id))
        .slice(0, 20);

      // If user has no specific new releases, fall back to language chart
      if (newReleasesSongs.length === 0 && guestNewReleases && guestNewReleases.length > 0) {
        newReleasesSongs = guestNewReleases[0].songs.slice(0, 20);
      }

      for (const s of newReleasesSongs) {
        globalExcludeIds.add(s.id);
      }

      madeForYouSongs = rawMadeForYou
        .filter((s) => !globalExcludeIds.has(s.id))
        .slice(0, 36);

      // If new account has few Made For You recommendations, enrich with chartbusters
      if (madeForYouSongs.length < 16 && guestNewReleases) {
        for (const sec of guestNewReleases) {
          for (const s of sec.songs) {
            if (!madeForYouSongs.some((m) => m.id === s.id) && !globalExcludeIds.has(s.id)) {
              madeForYouSongs.push(s);
              if (madeForYouSongs.length >= 36) break;
            }
          }
          if (madeForYouSongs.length >= 36) break;
        }
      }
    }

    for (const s of madeForYouSongs) {
      globalExcludeIds.add(s.id);
    }

    // Record surfaced Made For You songs in RecentlyRecommended collection
    if (!isGuest && userId && madeForYouSongs.length > 0) {
      const surfacedIds = madeForYouSongs.map((s) => s.id);
      const { recordRecentlyRecommended } = await import("./scoringUtils.js");
      recordRecentlyRecommended(userId, surfacedIds, "made_for_you").catch(() => {});
    }
  } catch (err) {
    console.error("[Dashboard] Recommendations fetches error:", err);
  }

  // Liked Songs mapping (from pre-loaded userDoc)
  let likedSongs: Song[] = [];
  if (!isGuest && userDoc) {
    const liked = userDoc.likedSongs || [];
    likedSongs = liked.map((s: any) => ({
      id: s.songId,
      name: s.title,
      primaryArtists: s.artist,
      image: s.albumArt,
      album: "",
      albumId: "",
      duration: s.duration,
      language: "",
      year: "",
      streamUrl: null,
      downloadUrl: s.downloadUrl || [],
      playCount: 0,
      url: "",
    }));
  }

  const response: DashboardResponse = {
    greeting,
    subtitle,
    recentlyPlayed,
    newReleases: {
      title: newReleasesTitle,
      songs: newReleasesSongs,
    },
    likedSongs,
    playlists,
    madeForYou: {
      title: isGuest || !tasteProfile || tasteProfile.artists.length === 0 ? "Popular Right Now" : "Made For You",
      songs: madeForYouSongs,
    },
    guestNewReleases,
    generatedAt: Date.now(),
  };

  // Cache both guest and authenticated dashboards in memory & Redis
  dashboardMemCache.set(cacheKey, { data: response, cachedAt: Date.now() });
  const redisTtl = isGuest ? 1800 : 120;
  await redisSet(cacheKey, JSON.stringify(response), redisTtl).catch(() => {});

  return response;
}
