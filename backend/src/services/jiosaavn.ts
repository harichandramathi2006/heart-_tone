import { decryptJioSaavnMediaUrl } from "../utils/desDecrypt.js";

// ════════════════════════════════════════════════════════════════
// JIOSAAVN SERVICE — Load-Balanced Multi-Mirror + Direct API + DES Decryption
// ════════════════════════════════════════════════════════════════
// Mirrors (jiosavan-api2.vercel.app removed after 402 DEPLOYMENT_DISABLED).
// Direct www.jiosaavn.com/api.php + DES-ECB decrypt acts as primary/fallback everywhere.
const DEFAULT_MIRRORS = [
  process.env.JIOSAAVN_API,
  process.env.JIOSAAVN_API_PRIMARY,
  "https://saavn.sumit.co/api",
  process.env.JIOSAAVN_API_FALLBACK,
].filter((m): m is string => typeof m === "string" && m.length > 0 && !m.includes("jiosavan-api2.vercel.app"));

export const JIOSAAVN_MIRRORS = Array.from(new Set(DEFAULT_MIRRORS));
const JIOSAAVN_BASE = JIOSAAVN_MIRRORS[0] || "https://saavn.sumit.co/api";
const JIOSAAVN_DIRECT = "https://www.jiosaavn.com/api.php";
const REQUEST_TIMEOUT = 4500;

// ── Load Balancer & Circuit Breaker State ───────────────────────────────────
interface MirrorHealth {
  breakerUntil: number;
  ewmaLatencyMs: number;
  failures: number;
  successes: number;
}
const mirrorHealth = new Map<string, MirrorHealth>();
let rrCounter = 0;

function getMirrorHealth(base: string): MirrorHealth {
  let h = mirrorHealth.get(base);
  if (!h) {
    h = { breakerUntil: 0, ewmaLatencyMs: 300, failures: 0, successes: 0 };
    mirrorHealth.set(base, h);
  }
  return h;
}

function recordMirrorSuccess(base: string, latencyMs: number) {
  const h = getMirrorHealth(base);
  h.failures = 0;
  h.successes++;
  h.breakerUntil = 0;
  h.ewmaLatencyMs = h.ewmaLatencyMs * 0.7 + latencyMs * 0.3;
}

function recordMirrorFailure(base: string, status?: number) {
  const h = getMirrorHealth(base);
  h.failures++;
  // Dead deployment / hard block -> trip circuit breaker for 10 min
  if (status === 402 || status === 403 || status === 404) {
    h.breakerUntil = Date.now() + 10 * 60 * 1000;
  } else if (status === 429 || (status && status >= 500) || h.failures >= 2) {
    h.breakerUntil = Date.now() + 45 * 1000;
  }
}

function getOrderedHealthyMirrors(): string[] {
  const now = Date.now();
  const healthy = JIOSAAVN_MIRRORS.filter((m) => getMirrorHealth(m).breakerUntil <= now);
  if (healthy.length === 0) return [...JIOSAAVN_MIRRORS];
  if (healthy.length === 1) return healthy;

  // Sort by lowest latency, then rotate slightly for load distribution
  healthy.sort((a, b) => getMirrorHealth(a).ewmaLatencyMs - getMirrorHealth(b).ewmaLatencyMs);
  const start = rrCounter++ % healthy.length;
  return [...healthy.slice(start), ...healthy.slice(0, start)];
}

// ── In-Flight Coalescing + Fast In-Memory Response Cache ────────────────────
const inFlightCache = new Map<string, Promise<any>>();
const memoryCache = new Map<string, { data: any; expiresAt: number }>();

function getMemCache<T = any>(key: string): T | null {
  const hit = memoryCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    memoryCache.delete(key);
    return null;
  }
  return hit.data as T;
}

function setMemCache(key: string, data: any, ttlMs: number) {
  if (memoryCache.size > 600) {
    const keys = Array.from(memoryCache.keys()).slice(0, 100);
    for (const k of keys) memoryCache.delete(k);
  }
  memoryCache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

async function coalesce<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlightCache.get(key);
  if (existing) return existing as Promise<T>;
  const promise = fn().finally(() => {
    inFlightCache.delete(key);
  });
  inFlightCache.set(key, promise);
  return promise;
}

// ── Single-API fetchSafe with Load Balancing & Circuit Breaker ──────────────
const fetchSafe = async (urlOrPath: string, attempts = 1): Promise<any> => {
  let subpath = urlOrPath;
  const knownBases = [
    "https://jiosavan-api2.vercel.app/api",
    "https://saavn.sumit.co/api",
    ...JIOSAAVN_MIRRORS,
  ];
  for (const base of knownBases) {
    if (subpath.startsWith(base)) {
      subpath = subpath.slice(base.length);
      break;
    }
  }
  if (!subpath.startsWith("/")) subpath = "/" + subpath;

  const cacheTtl = subpath.startsWith("/songs") ? 10 * 60 * 1000 : 45 * 1000;
  const memHit = getMemCache(`safe:${subpath}`);
  if (memHit) return memHit;

  return coalesce(`safe:${subpath}`, async () => {
    const mirrors = getOrderedHealthyMirrors();
    for (let mIdx = 0; mIdx < mirrors.length; mIdx++) {
      const base = mirrors[mIdx];
      if (getMirrorHealth(base).breakerUntil > Date.now()) {
        continue;
      }
      const fullUrl = `${base}${subpath}`;
      const started = Date.now();
      const res = await fetchWithRetry(fullUrl, mIdx === 0 ? attempts : 1, base);
      if (res && res.success !== false) {
        recordMirrorSuccess(base, Date.now() - started);
        setMemCache(`safe:${subpath}`, res, cacheTtl);
        return res;
      }
    }
    return null;
  });
};

// JioSaavnSong definition used by other files that import it
export interface JioSaavnSong {
  id: string;
  name: string;
  type: string;
  year: string;
  duration: number;
  language: string;
  image: { quality: string; url: string }[];
  downloadUrl: { quality: string; url: string }[];
  artists: {
    primary: {
      id: string;
      name: string;
      image: { quality: string; url: string }[];
    }[];
    featured: { id: string; name: string }[];
    all: { id: string; name: string; role: string }[];
  };
  album: { id: string; name: string; url: string };
  url: string;
  hasLyrics: boolean;
  label: string;
  artist_map?: {
    primary_artists: { id: string; name: string; url: string; image: any[] }[];
    featured_artists: any[];
    artists: any[];
  };
}

// Tracks active user queries to prioritize user searches over background tasks/warmups
let activeUserQueries = 0;
export function markUserQueryStart() {
  activeUserQueries++;
}
export function markUserQueryEnd() {
  activeUserQueries = Math.max(0, activeUserQueries - 1);
}
export function hasActiveUserQueries() {
  return activeUserQueries > 0;
}

// ── HTML Entity Decoder ────────────────────────────────────────
export function decodeHtmlEntities(text: string): string {
  if (!text) return "";
  const entities: Record<string, string> = {
    "&quot;": '"',
    "&amp;": "&",
    "&#039;": "'",
    "&lt;": "<",
    "&gt;": ">",
    "&nbsp;": " ",
  };
  return text.replace(
    /&quot;|&amp;|&#039;|&lt;|&gt;|&nbsp;/g,
    (match) => entities[match] || match,
  );
}

// ── Shared fetcher with Retry & Breaker awareness ───────────────────────────
async function fetchWithRetry(
  url: string,
  attempts = 2,
  mirrorBase?: string,
  timeout = REQUEST_TIMEOUT,
): Promise<any> {
  const isUserQuery = hasActiveUserQueries();
  const delay = (ms: number) => new Promise((res) => setTimeout(res, ms));

  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      i === 0 ? timeout : timeout + 1000,
    );

    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
      });
      clearTimeout(timer);

      if (res.status === 402 || res.status === 403 || res.status === 404) {
        if (mirrorBase) recordMirrorFailure(mirrorBase, res.status);
        return null;
      }

      if (res.status === 429) {
        if (mirrorBase) recordMirrorFailure(mirrorBase, 429);
        if (i < attempts - 1) {
          const wait = isUserQuery ? 400 : 1000;
          await delay(wait);
          continue;
        }
        return null;
      }

      if (!res.ok) {
        if (mirrorBase) recordMirrorFailure(mirrorBase, res.status);
        if (res.status >= 500 && i < attempts - 1) {
          await delay(300 * (i + 1));
          continue;
        }
        return null;
      }

      const txt = await res.text();
      try {
        return JSON.parse(txt);
      } catch {
        if (mirrorBase) recordMirrorFailure(mirrorBase, 502);
        return null;
      }
    } catch {
      clearTimeout(timer);
      if (mirrorBase) recordMirrorFailure(mirrorBase, 504);
      if (i < attempts - 1) continue;
      return null;
    }
  }
  return null;
}

// ── Direct jiosaavn.com fetcher (with coalescing + memory cache) ────────────
async function fetchDirect(url: string, timeout = 3500): Promise<any> {
  const memHit = getMemCache(`direct:${url}`);
  if (memHit) return memHit;

  return coalesce(`direct:${url}`, async () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Referer: "https://www.jiosaavn.com/",
          Accept: "application/json, text/plain, */*",
          "Accept-Language": "en-IN,en;q=0.9,hi;q=0.8",
        },
      });
      clearTimeout(t);
      if (!res.ok) return null;
      const text = await res.text();
      if (text.length < 2) return null;
      try {
        const parsed = JSON.parse(text);
        if (parsed) {
          setMemCache(`direct:${url}`, parsed, url.includes("song.getDetails") ? 10 * 60 * 1000 : 60 * 1000);
        }
        return parsed;
      } catch {
        return null;
      }
    } catch {
      clearTimeout(t);
      return null;
    }
  });
}

// ───────────────────────────────────────────────────────────────
// HYBRID SEARCH — Parallel Direct JioSaavn + Healthy Mirror Race
// ───────────────────────────────────────────────────────────────
export async function searchSongsHybrid(
  query: string,
  limit = 20,
  knownArtist?: string | null,
): Promise<any[]> {
  const q = query.trim();
  if (!q) return [];

  const n = Math.min(limit, 50);

  const [directSettled, wrapperSettled] = await Promise.allSettled([
    fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=search.getResults&_format=json&_marker=0&ctx=web6dot0` +
        `&n=${n}&p=1&q=${encodeURIComponent(q)}`,
      3500,
    ),
    fetchSafe(
      `${JIOSAAVN_BASE}/search/songs?query=${encodeURIComponent(q)}&limit=${n}`,
      1,
    ),
  ]);

  const rawDirect: any[] =
    directSettled.status === "fulfilled"
      ? directSettled.value?.results || []
      : [];
  const rawWrapper: any[] =
    wrapperSettled.status === "fulfilled"
      ? wrapperSettled.value?.data?.results || wrapperSettled.value?.results || []
      : [];

  if (rawDirect.length > 0) {
    const wrapperMap = new Map<string, any>();
    for (const s of rawWrapper) {
      const id = String(s.id || "");
      if (id) wrapperMap.set(id, s);
    }

    for (const d of rawDirect) {
      const id = String(d.id || "");
      const w = wrapperMap.get(id);
      if (w) {
        if (Array.isArray(w.downloadUrl) && w.downloadUrl.length > 0) {
          d.downloadUrl = w.downloadUrl;
        }
        if (w.image) {
          d.image = w.image;
        }
      }
    }

    const seen = new Set<string>(rawDirect.map((s: any) => String(s.id || "")));
    const combined = [...rawDirect];
    for (const s of rawWrapper) {
      const id = String(s.id || "");
      if (id && !seen.has(id)) {
        seen.add(id);
        combined.push(s);
      }
    }
    return normalizeSongsToCanonical(combined).slice(0, limit);
  }

  if (rawWrapper.length > 0) {
    return normalizeSongsToCanonical(rawWrapper).slice(0, limit);
  }

  if (knownArtist) {
    const directEnriched = await fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=search.getResults&_format=json&_marker=0&ctx=web6dot0&n=30&p=1&q=${encodeURIComponent(`${q} ${knownArtist}`)}`,
      3500,
    );
    const directRows = directEnriched?.results || [];
    if (directRows.length > 0) return normalizeSongsToCanonical(directRows).slice(0, limit);

    const enriched = (await fetchSafe(
      `${JIOSAAVN_BASE}/search/songs?query=${encodeURIComponent(`${q} ${knownArtist}`)}&limit=30`,
    )) as any;
    const raws = enriched?.data?.results || enriched?.results || [];
    return normalizeSongsToCanonical(raws).slice(0, limit);
  }

  return [];
}

// Resilient song search: wrapper + direct jiosaavn.com fallback (returns canonical stream-ready songs)
export async function searchSongs(
  query: string,
  limit = 50,
  page = 1,
): Promise<any[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(limit, 50);

  const [directRes, wrapperRes] = await Promise.allSettled([
    fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=search.getResults&_format=json&_marker=0&ctx=web6dot0&n=${n}&p=${page}&q=${encodeURIComponent(q)}`,
      3500,
    ),
    fetchSafe(
      `${JIOSAAVN_BASE}/search/songs?query=${encodeURIComponent(q)}&limit=${n}&page=${page}`,
      1,
    ),
  ]);

  const directResults: any[] =
    directRes.status === "fulfilled" ? directRes.value?.results || [] : [];
  const wrapperResults: any[] =
    wrapperRes.status === "fulfilled"
      ? wrapperRes.value?.data?.results || wrapperRes.value?.results || []
      : [];

  const merged: any[] = [];
  const seen = new Set<string>();
  for (const s of [...directResults, ...wrapperResults]) {
    const id = String(s?.id || s?.songId || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(s);
  }

  return merged.map((song: any) => {
    const norm = normalizeSongToCanonical(song);
    return norm || {
      ...song,
      name: decodeHtmlEntities(song.name || song.title || song.song),
      album:
        typeof song.album === "object"
          ? { ...song.album, name: decodeHtmlEntities(song.album?.name) }
          : decodeHtmlEntities(song.album || ""),
    };
  });
}

export async function searchAlbums(query: string, limit = 50): Promise<any[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(limit, 40);

  const [directRes, wrapperRes] = await Promise.allSettled([
    fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=search.getAlbumResults&_format=json&_marker=0&ctx=web6dot0&n=${n}&p=1&q=${encodeURIComponent(q)}`,
      3500,
    ),
    fetchSafe(
      `${JIOSAAVN_BASE}/search/albums?query=${encodeURIComponent(q)}&limit=${n}`,
      1,
    ),
  ]);

  const directResults: any[] =
    directRes.status === "fulfilled" ? directRes.value?.results || [] : [];
  const wrapperResults: any[] =
    wrapperRes.status === "fulfilled"
      ? wrapperRes.value?.data?.results || wrapperRes.value?.results || []
      : [];

  const seen = new Set<string>();
  const combined: any[] = [];
  for (const a of [...wrapperResults, ...directResults]) {
    const id = String(a?.id || a?.albumid || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    combined.push({ ...a, id });
  }

  return combined.map((album: any) => {
    const rawImg = album.image;
    const image =
      typeof rawImg === "string"
        ? rawImg.replace(/\b(50|150|175)x\1\b/g, "500x500")
        : rawImg;
    return {
      ...album,
      image,
      language: String(album.language || album.more_info?.language || "").toLowerCase(),
      year: String(
        album.year ||
          (album.releaseDate ? String(album.releaseDate).slice(0, 4) : "") ||
          album.more_info?.year ||
          "",
      ),
      name: decodeHtmlEntities(album.name || album.title || album.text || ""),
      primaryArtists: decodeHtmlEntities(
        album.primaryArtists ||
          album.primary_artists ||
          (typeof album.artist === "string" ? album.artist : "") ||
          (Array.isArray(album.artists?.primary)
            ? album.artists.primary.map((x: any) => x.name).join(", ")
            : "") ||
          album.music ||
          album.subtitle ||
          "Various Artists",
      ),
    };
  });
}

export function rankArtists(query: string, artists: any[]): any[] {
  if (!Array.isArray(artists) || artists.length <= 1) return artists || [];
  const qLower = (query || "").trim().toLowerCase();
  if (!qLower) return artists;

  const scoreArtist = (a: any): number => {
    const rawName = decodeHtmlEntities(a.name || a.title || "").trim();
    const nameLower = rawName.toLowerCase();
    let score = 0;

    const isCombined =
      /[|/&,]|\b(feat|ft|featuring)\b/i.test(rawName) ||
      /\s+x\s+/i.test(rawName);

    const firstSegment = rawName
      .split(/[|/&,]|\s+(?:feat|ft|featuring|x)\s+/i)[0]
      .trim()
      .toLowerCase();

    if (nameLower === qLower) {
      score += 100;
    } else if (firstSegment === qLower) {
      score += 70;
    } else if (nameLower.startsWith(qLower)) {
      score += 40;
    } else if (nameLower.includes(qLower)) {
      score += 20;
    }

    if (isCombined) {
      score -= 80;
    }

    return score;
  };

  return [...artists].sort((a, b) => scoreArtist(b) - scoreArtist(a));
}

export async function searchArtists(query: string, limit = 10): Promise<any[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(limit, 20);

  const [directRes, wrapperRes] = await Promise.allSettled([
    fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=search.getArtistResults&_format=json&_marker=0&ctx=web6dot0&n=${n}&p=1&q=${encodeURIComponent(q)}`,
      3500,
    ),
    fetchSafe(
      `${JIOSAAVN_BASE}/search/artists?query=${encodeURIComponent(q)}&limit=${n}`,
      1,
    ),
  ]);

  const directResults: any[] =
    directRes.status === "fulfilled" ? directRes.value?.results || [] : [];
  const wrapperResults: any[] =
    wrapperRes.status === "fulfilled"
      ? wrapperRes.value?.data?.results || wrapperRes.value?.results || []
      : [];

  const seen = new Set<string>();
  const combined: any[] = [];
  for (const a of [...wrapperResults, ...directResults]) {
    const id = String(a?.id || a?.artistid || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const img =
      typeof a.image === "string"
        ? a.image.replace(/\b(50|150|175)x\1\b/g, "500x500")
        : a.image;
    combined.push({
      ...a,
      id,
      image: img,
      name: decodeHtmlEntities(a.name || a.title || ""),
    });
  }

  return rankArtists(query, combined);
}

export async function searchPlaylists(query: string, limit = 10): Promise<any[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(limit, 20);

  const [directRes, wrapperRes] = await Promise.allSettled([
    fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=search.getPlaylistResults&_format=json&_marker=0&ctx=web6dot0&n=${n}&p=1&q=${encodeURIComponent(q)}`,
      3500,
    ),
    fetchSafe(
      `${JIOSAAVN_BASE}/search/playlists?query=${encodeURIComponent(q)}&limit=${n}`,
      1,
    ),
  ]);

  const directResults: any[] =
    directRes.status === "fulfilled" ? directRes.value?.results || [] : [];
  const wrapperResults: any[] =
    wrapperRes.status === "fulfilled"
      ? wrapperRes.value?.data?.results || wrapperRes.value?.results || []
      : [];

  const seen = new Set<string>();
  const combined: any[] = [];
  for (const p of [...wrapperResults, ...directResults]) {
    const id = String(p?.id || p?.listid || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawImg = p.image;
    const image =
      typeof rawImg === "string"
        ? rawImg.replace(/\b(50|150|175)x\1\b/g, "500x500")
        : rawImg;
    combined.push({
      ...p,
      id,
      image,
      language: String(p.language || "").toLowerCase(),
      songCount: Number(p.songCount || p.count || p.list_count || 0),
      name: decodeHtmlEntities(p.name || p.title || p.listname || ""),
    });
  }
  return combined;
}

export async function getPlaylistSongs(playlistId: string): Promise<any[]> {
  const pl = await getPlaylistDetails(playlistId);
  return pl?.songs || pl?.list || [];
}

export async function getPlaylistDetails(playlistId: string): Promise<any> {
  const data = (await fetchSafe(
    `${JIOSAAVN_BASE}/playlists?id=${playlistId}`,
  )) as any;
  const wrapperPl = data?.data || data;
  if (wrapperPl && (Array.isArray(wrapperPl.songs) || wrapperPl.name || wrapperPl.title)) {
    return wrapperPl;
  }

  // Fallback directly to www.jiosaavn.com/api.php
  const direct = await fetchDirect(
    `${JIOSAAVN_DIRECT}?__call=playlist.getDetails&_format=json&_marker=0&ctx=web6dot0&listid=${encodeURIComponent(playlistId)}`,
    4000,
  );
  if (!direct || (!direct.listid && !direct.songs)) return null;
  const rawImg = direct.image;
  return {
    ...direct,
    id: String(direct.listid || playlistId),
    name: decodeHtmlEntities(direct.listname || direct.title || "Featured Playlist"),
    description: decodeHtmlEntities(direct.subtitle_desc?.[0] || direct.H2 || direct.subheading || ""),
    image: typeof rawImg === "string" ? rawImg.replace(/\b(50|150|175)x\1\b/g, "500x500") : rawImg,
    songs: normalizeSongsToCanonical(direct.songs || direct.list || []),
  };
}

// ── Entity Details ─────────────────────────────────────────────
export async function getAlbumDetails(albumId: string): Promise<any> {
  const data = (await fetchSafe(
    `${JIOSAAVN_BASE}/albums?id=${albumId}`,
  )) as any;
  const wrapperAlb = data?.data || data;
  if (wrapperAlb && (Array.isArray(wrapperAlb.songs) || wrapperAlb.name || wrapperAlb.title)) {
    return wrapperAlb;
  }

  const direct = await fetchDirect(
    `${JIOSAAVN_DIRECT}?__call=content.getAlbumDetails&_format=json&_marker=0&ctx=web6dot0&albumid=${encodeURIComponent(albumId)}`,
    4000,
  );
  if (!direct || (!direct.albumid && !direct.songs)) return null;
  const rawImg = direct.image;
  return {
    ...direct,
    id: String(direct.albumid || direct.id || albumId),
    name: decodeHtmlEntities(direct.title || direct.name || ""),
    primaryArtists: decodeHtmlEntities(direct.primary_artists || direct.music || ""),
    image: typeof rawImg === "string" ? rawImg.replace(/\b(50|150|175)x\1\b/g, "500x500") : rawImg,
    songs: normalizeSongsToCanonical(direct.songs || []),
  };
}

export async function getAlbumSongs(albumId: string): Promise<any[]> {
  const alb = await getAlbumDetails(albumId);
  return alb?.songs || [];
}

// ─── CANONICAL TYPE AND NORMALIZATION ───────────────────────────────────────
export interface Song {
  id: string;
  name: string;
  primaryArtists: string;
  image: string;
  album: string;
  albumId: string;
  duration: number;
  language: string;
  year: string;
  releaseDate?: string;
  streamUrl: string | null;
  downloadUrl: Array<{ quality: string; url: string }> | null;
  playCount: number;
  url: string;
}

// ─── Normalize any raw song shape (wrapper OR direct jiosaavn.com) ─
export function normalizeSongToCanonical(raw: any): Song | null {
  if (!raw?.id && !raw?.songId) return null;
  const songId = String(raw.id || raw.songId || "");
  const info = raw.more_info || {};

  // ── Artists ──────────────────────────────────────────────────
  let primaryArtists = "";
  if (typeof raw.primaryArtists === "string" && raw.primaryArtists) {
    primaryArtists = raw.primaryArtists;
  } else if (typeof raw.primary_artists === "string" && raw.primary_artists) {
    primaryArtists = raw.primary_artists;
  } else if (typeof info.primary_artists === "string" && info.primary_artists) {
    primaryArtists = info.primary_artists;
  } else if (typeof raw.singers === "string" && raw.singers) {
    primaryArtists = raw.singers;
  } else if (typeof info.singers === "string" && info.singers) {
    primaryArtists = info.singers;
  } else if (Array.isArray(raw.artists?.primary)) {
    primaryArtists = raw.artists.primary
      .map((a: any) => (typeof a === "string" ? a : a.name || ""))
      .filter(Boolean)
      .join(", ");
  } else if (typeof raw.artist === "string" && raw.artist) {
    primaryArtists = raw.artist;
  }

  // ── Stream URL & Download URLs ───────────────────────────────
  let downloadUrl: Array<{ quality: string; url: string }> | null =
    Array.isArray(raw.downloadUrl) && raw.downloadUrl.length > 0
      ? raw.downloadUrl
          .map((d: any) => ({
            quality: d.quality || "160kbps",
            url: String(d.url || d.link || "").replace(/&amp;/g, "&"),
          }))
          .filter((d: any) => d.url.startsWith("http"))
      : null;

  let streamUrl: string | null =
    typeof raw.streamUrl === "string" && raw.streamUrl.startsWith("http")
      ? raw.streamUrl.replace(/&amp;/g, "&")
      : null;

  if (!streamUrl && downloadUrl && downloadUrl.length > 0) {
    const ORDER = ["320kbps", "160kbps", "96kbps", "48kbps", "12kbps"];
    for (const q of ORDER) {
      const entry = downloadUrl.find((d) => d.quality === q);
      if (entry?.url) {
        streamUrl = entry.url;
        break;
      }
    }
    if (!streamUrl) streamUrl = downloadUrl[0]?.url || null;
  }

  // Decrypt JioSaavn direct encrypted_media_url whenever streamUrl/downloadUrl is missing
  const encUrl = raw.encrypted_media_url || info.encrypted_media_url;
  const has320 = String(raw["320kbps"] ?? info["320kbps"] ?? "true") !== "false";
  if ((!streamUrl || !downloadUrl || downloadUrl.length === 0) && encUrl && typeof encUrl === "string") {
    const decrypted = decryptJioSaavnMediaUrl(encUrl, has320);
    if (decrypted.length > 0) {
      if (!downloadUrl || downloadUrl.length === 0) {
        downloadUrl = decrypted;
      }
      if (!streamUrl) {
        streamUrl = decrypted[0].url;
      }
    }
  }

  const medUrl = raw.media_url || info.media_url;
  if (!streamUrl && medUrl && typeof medUrl === "string" && medUrl.startsWith("http")) {
    streamUrl = decodeHtmlEntities(medUrl);
  }

  // ── Image: highest quality available ─────────────────────────
  let image = "/placeholder.png";
  const imgs: any[] = Array.isArray(raw.image) ? raw.image : [];
  if (imgs.length > 0) {
    const i500 = imgs.find((i: any) => i.quality === "500x500");
    const i150 = imgs.find((i: any) => i.quality === "150x150");
    const u =
      i500?.url ||
      i500?.link ||
      i150?.url ||
      i150?.link ||
      imgs[imgs.length - 1]?.url ||
      imgs[imgs.length - 1]?.link ||
      "";
    if (u) image = u;
  } else if (typeof raw.image === "string" && raw.image) {
    image = raw.image.replace(/\b(50|150|175)x\1\b/g, "500x500");
  }

  const playCount = Math.max(
    0,
    parseInt(String(raw.play_count || raw.playCount || info.play_count || "0"), 10) || 0,
  );

  return {
    id: songId,
    name: decodeHtmlEntities(raw.name || raw.title || raw.song || "Unknown"),
    primaryArtists: decodeHtmlEntities(primaryArtists.trim()),
    image,
    album:
      typeof raw.album === "object"
        ? decodeHtmlEntities(raw.album?.name || "")
        : decodeHtmlEntities(raw.album || info.album || ""),
    albumId:
      typeof raw.album === "object" ? raw.album?.id || "" : String(raw.albumid || raw.albumId || info.album_id || ""),
    duration: Number(raw.duration || info.duration) || 0,
    language: String(raw.language || info.language || "").toLowerCase(),
    year: String(
      raw.year ||
        (raw.releaseDate ? String(raw.releaseDate).slice(0, 4) : "") ||
        (raw.release_date ? String(raw.release_date).slice(0, 4) : "") ||
        info.year ||
        "",
    ),
    releaseDate: raw.releaseDate ? String(raw.releaseDate) : raw.release_date ? String(raw.release_date) : undefined,
    streamUrl,
    downloadUrl,
    playCount,
    url: raw.url || raw.perma_url || "",
  };
}

export function normalizeSongsToCanonical(raws: any[]): Song[] {
  return (raws || [])
    .map((r) => {
      try {
        return normalizeSongToCanonical(r);
      } catch {
        return null;
      }
    })
    .filter((s): s is Song => s !== null && s.id !== "");
}

// ─── Fetch multiple songs by ID in parallel ──────────────────────────────────
export async function fetchSongsByIds(ids: string[]): Promise<Song[]> {
  if (!ids.length) return [];
  try {
    const directRes = await fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=song.getDetails&pids=${encodeURIComponent(ids.join(","))}&_format=json&_marker=0&ctx=web6dot0`,
      3800,
    );
    const directSongs = Array.isArray(directRes?.songs)
      ? directRes.songs
      : directRes && typeof directRes === "object"
      ? Object.values(directRes).filter((v: any) => v && typeof v === "object" && v.id)
      : [];
    if (directSongs.length > 0) {
      return normalizeSongsToCanonical(directSongs);
    }
  } catch {}

  const batchWrapper = await fetchSafe(`${JIOSAAVN_BASE}/songs?ids=${encodeURIComponent(ids.join(","))}`);
  const batchArr = batchWrapper?.data || batchWrapper;
  if (Array.isArray(batchArr) && batchArr.length > 0) {
    return normalizeSongsToCanonical(batchArr);
  }

  const results = await Promise.allSettled(
    ids.map((id) => fetchSafe(`${JIOSAAVN_BASE}/songs/${id}`) as Promise<any>),
  );
  const songs: Song[] = [];
  for (const r of results) {
    if (r.status !== "fulfilled" || !r.value) continue;
    const raw = Array.isArray(r.value.data) ? r.value.data[0] : r.value.data;
    const s = normalizeSongToCanonical(raw);
    if (s) songs.push(s);
  }
  return songs;
}

// ─── SEARCH ALL — songs + artists + albums in one call ───────────────────────
export async function searchAll(query: string): Promise<{
  songs: Song[];
  artists: any[];
  albums: any[];
}> {
  const q = query.trim();
  if (!q) return { songs: [], artists: [], albums: [] };

  const [wrapperRes, directRes] = await Promise.allSettled([
    fetchSafe(`${JIOSAAVN_BASE}/search?query=${encodeURIComponent(q)}`, 1),
    fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=autocomplete.get&_format=json&_marker=0&ctx=web6dot0&query=${encodeURIComponent(q)}`,
      3000,
    ),
  ]);

  const data = wrapperRes.status === "fulfilled" ? wrapperRes.value : null;
  const d = data?.data || data || {};
  const wrapperSongs = d?.songs?.results || [];
  const wrapperArtists = d?.artists?.results || [];
  const wrapperAlbums = d?.albums?.results || [];

  const ac = directRes.status === "fulfilled" ? directRes.value : null;
  const directSongs = ac?.songs?.data || [];
  const directArtists = ac?.artists?.data || [];
  const directAlbums = ac?.albums?.data || [];

  let finalSongsRaw = wrapperSongs;
  if (finalSongsRaw.length === 0 && directSongs.length > 0) {
    const pids = directSongs.map((s: any) => s.id).filter(Boolean).slice(0, 8);
    const fetched = pids.length > 0 ? await fetchSongsByIds(pids) : [];
    finalSongsRaw = fetched.length > 0 ? fetched : directSongs;
  }

  const rawArtists = wrapperArtists.length > 0 ? wrapperArtists : directArtists;
  const rawAlbums = wrapperAlbums.length > 0 ? wrapperAlbums : directAlbums;

  return {
    songs: normalizeSongsToCanonical(
      finalSongsRaw.map((s: any) => ({
        ...s,
        name: s.name || s.title,
        primaryArtists: s.primaryArtists || s.artists?.primary?.[0]?.name || s.more_info?.primary_artists || "",
      })),
    ),
    artists: rawArtists
      .slice(0, 8)
      .map((a: any) => ({
        id: String(a.id || ""),
        name: decodeHtmlEntities(a.name || a.title || a.artist || ""),
        image: Array.isArray(a.image)
          ? a.image.find((i: any) => i.quality === "500x500")?.url ||
            a.image[a.image.length - 1]?.url ||
            "/placeholder.png"
          : typeof a.image === "string"
            ? a.image.replace(/\b(50|150|175)x\1\b/g, "500x500")
            : "/placeholder.png",
        url: a.url || "",
      }))
      .filter((a: any) => a.id),
    albums: rawAlbums
      .slice(0, 10)
      .map((a: any) => ({
        id: String(a.id || ""),
        name: decodeHtmlEntities(a.name || a.title || ""),
        language: String(a.language || a.more_info?.language || "").toLowerCase(),
        image: Array.isArray(a.image)
          ? a.image.find((i: any) => i.quality === "500x500")?.url ||
            a.image[a.image.length - 1]?.url ||
            "/placeholder.png"
          : typeof a.image === "string"
            ? a.image.replace(/\b(50|150|175)x\1\b/g, "500x500")
            : "/placeholder.png",
        year: String(a.year || a.more_info?.year || ""),
        primaryArtists: decodeHtmlEntities(
          a.primaryArtists ||
          a.music ||
          a.artist ||
          (Array.isArray(a.artists?.primary) ? a.artists.primary.map((x: any) => x.name).join(", ") : "") ||
          a.subtitle ||
          a.description ||
          "Various Artists"
        ),
        url: a.url || "",
      }))
      .filter((a: any) => a.id),
  };
}

const KNOWN_ARTIST_MAP: Record<string, { name: string; image: string }> = {
  "456269": { name: "A.R. Rahman", image: "https://c.saavncdn.com/artists/A_R_Rahman_500x500.jpg" },
  "702776": { name: "Arijit Singh", image: "https://c.saavncdn.com/artists/Arijit_Singh_002_20230323062147_500x500.jpg" },
  "3799917": { name: "Taylor Swift", image: "https://c.saavncdn.com/artists/Taylor_Swift_500x500.jpg" },
  "1433699": { name: "The Weeknd", image: "https://c.saavncdn.com/artists/The_Weeknd_500x500.jpg" },
  "596989": { name: "Anirudh Ravichander", image: "https://c.saavncdn.com/artists/Anirudh_Ravichander_500x500.jpg" },
  "455663": { name: "Anirudh Ravichander", image: "https://c.saavncdn.com/artists/Anirudh_Ravichander_500x500.jpg" },
  "456863": { name: "Ilaiyaraaja", image: "https://c.saavncdn.com/artists/Ilaiyaraaja_500x500.jpg" },
  "17063328": { name: "Drake", image: "https://c.saavncdn.com/artists/Drake_500x500.jpg" },
  "929381": { name: "Ed Sheeran", image: "https://c.saavncdn.com/artists/Ed_Sheeran_500x500.jpg" },
  "16568113": { name: "Shreya Ghoshal", image: "https://c.saavncdn.com/artists/Shreya_Ghoshal_500x500.jpg" },
};

// ─── Convenience wrappers (cleaner API for search route) ─────────
export async function fetchArtistSongs(
  id: string,
  page = 1,
  pages = 5,
): Promise<Song[]> {
  const startPage = Math.max(1, page);
  const pageNums = Array.from({ length: pages }, (_, i) => startPage + i);
  const results = await Promise.allSettled(
    pageNums.map(
      (p) =>
        fetchSafe(
          `${JIOSAAVN_BASE}/artists/${id}/songs?page=${p}&sortBy=popularity&sortOrder=desc`,
        ) as Promise<any>,
    ),
  );
  const raws: any[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    const songs = r.value?.data?.songs || r.value?.songs || r.value?.data || [];
    for (const s of Array.isArray(songs) ? songs : []) {
      const sid = String(s.id || s.songId || "");
      if (sid && !seen.has(sid)) {
        seen.add(sid);
        raws.push(s);
      }
    }
  }
  let songs = normalizeSongsToCanonical(raws);

  if (songs.length < 20) {
    try {
      const directArt = await fetchDirect(
        `${JIOSAAVN_DIRECT}?__call=artist.getArtistPageDetails&_format=json&_marker=0&ctx=web6dot0&artistId=${encodeURIComponent(id)}&n_song=40&n_album=10&page=${startPage - 1}`,
        3500,
      );
      const artSongs = directArt?.topSongs?.songs || directArt?.topSongs || [];
      for (const norm of normalizeSongsToCanonical(Array.isArray(artSongs) ? artSongs : [])) {
        if (!seen.has(norm.id)) {
          seen.add(norm.id);
          songs.push(norm);
        }
      }
    } catch {}
  }

  if (songs.length < 20) {
    const known = KNOWN_ARTIST_MAP[id];
    const searchName = known?.name || id;
    try {
      const fallbackRaws = await searchSongs(searchName, 50);
      for (const s of fallbackRaws) {
        if (s?.id && !seen.has(s.id)) {
          seen.add(s.id);
          songs.push(s);
        }
      }
    } catch {}
  }

  return songs.slice(0, 50);
}

export async function fetchAlbumSongs(id: string): Promise<Song[]> {
  const alb = await getAlbumDetails(id);
  const raws = alb?.songs || [];
  return normalizeSongsToCanonical(raws);
}

export async function fetchSongById(id: string): Promise<Song | null> {
  if (!id) return null;
  const cached = getMemCache<Song>(`song:canon:${id}`);
  if (cached?.streamUrl) return cached;

  // Race Direct song.getDetails AND Wrapper /songs/:id in parallel for instant reliable playback!
  const [directSettled, wrapperSettled] = await Promise.allSettled([
    fetchDirect(
      `${JIOSAAVN_DIRECT}?__call=song.getDetails&pids=${encodeURIComponent(id)}&_format=json&_marker=0&ctx=web6dot0`,
      3800,
    ),
    fetchSafe(`${JIOSAAVN_BASE}/songs/${id}`, 1),
  ]);

  let directNorm: Song | null = null;
  if (directSettled.status === "fulfilled" && directSettled.value) {
    const dv = directSettled.value;
    const rawDirect = Array.isArray(dv.songs)
      ? dv.songs[0]
      : dv[id] || Object.values(dv).find((v: any) => v && typeof v === "object" && v.id);
    directNorm = normalizeSongToCanonical(rawDirect);
  }

  let wrapperNorm: Song | null = null;
  if (wrapperSettled.status === "fulfilled" && wrapperSettled.value) {
    const wv = wrapperSettled.value?.data || wrapperSettled.value;
    const rawWrap = Array.isArray(wv) ? wv[0] : wv;
    wrapperNorm = normalizeSongToCanonical(rawWrap);
  }

  const best = (wrapperNorm?.streamUrl ? wrapperNorm : null) || directNorm || wrapperNorm;
  if (best) setMemCache(`song:canon:${id}`, best, 10 * 60 * 1000);
  return best;
}

export async function getSuggestions(
  songId: string,
  limit = 50,
): Promise<any[]> {
  const data = (await fetchSafe(
    `${JIOSAAVN_BASE}/songs/${songId}/suggestions?limit=${limit}`,
  )) as any;
  return data?.data || [];
}

export async function getTopSearches(): Promise<any[]> {
  const data = (await fetchSafe(`${JIOSAAVN_BASE}/search/top`)) as any;
  if (data?.data?.length) return data.data;
  const direct = await fetchDirect(
    `${JIOSAAVN_DIRECT}?__call=content.getTopSearches&_format=json&_marker=0&ctx=web6dot0`,
    3000,
  );
  return Array.isArray(direct) ? direct : [];
}

export async function getArtistDetails(id: string): Promise<any> {
  try {
    const [wrapperRes, directRes] = await Promise.allSettled([
      fetchSafe(`${JIOSAAVN_BASE}/artists?id=${id}`, 1),
      fetchDirect(
        `${JIOSAAVN_DIRECT}?__call=artist.getArtistPageDetails&_format=json&_marker=0&ctx=web6dot0&artistId=${encodeURIComponent(id)}&n_song=25&n_album=10&page=0`,
        3500,
      ),
    ]);
    const wData = wrapperRes.status === "fulfilled" ? wrapperRes.value?.data || wrapperRes.value : null;
    if (wData && wData.name && wData.name !== "null") return wData;

    const dData = directRes.status === "fulfilled" ? directRes.value : null;
    if (dData && dData.name && dData.name !== "null") {
      return {
        ...dData,
        id,
        image: typeof dData.image === "string"
          ? dData.image.replace(/\b(50|150|175)x\1\b/g, "500x500")
          : dData.image,
      };
    }
  } catch {}

  const known = KNOWN_ARTIST_MAP[id];
  if (known) {
    return {
      id,
      name: known.name,
      image: [
        { quality: "500x500", link: known.image },
        { quality: "150x150", link: known.image },
      ],
      follower_count: "5000000",
      type: "artist",
    };
  }

  return { id, name: id, image: [], type: "artist" };
}

export async function getSongDetails(id: string): Promise<any> {
  const data = (await fetchSafe(`${JIOSAAVN_BASE}/songs/${id}`, 1)) as any;
  const res = data?.data || data;
  if (res) return res;

  const direct = await fetchDirect(
    `${JIOSAAVN_DIRECT}?__call=song.getDetails&pids=${encodeURIComponent(id)}&_format=json&_marker=0&ctx=web6dot0`,
    3800,
  );
  return direct?.songs?.[0] || direct?.[id] || null;
}

export async function getSongsDetailsBatch(ids: string[]): Promise<any[]> {
  if (ids.length === 0) return [];
  const data = (await fetchSafe(`${JIOSAAVN_BASE}/songs?ids=${encodeURIComponent(ids.join(","))}`, 1)) as any;
  const arr = data?.data || data;
  if (Array.isArray(arr) && arr.length > 0) return arr;

  const direct = await fetchDirect(
    `${JIOSAAVN_DIRECT}?__call=song.getDetails&pids=${encodeURIComponent(ids.join(","))}&_format=json&_marker=0&ctx=web6dot0`,
    3800,
  );
  return direct?.songs || [];
}
