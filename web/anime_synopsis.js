const SYNOPSIS_CACHE_PREFIX = "animeav_meta_es_v3:";
const META_MEM = new Map();
const META_TTL_MS = 1000 * 60 * 60 * 24 * 7;

function decodeHtmlEntities(str = "") {
    const el = document.createElement("textarea");
    el.innerHTML = String(str || "");
    return el.value;
}

function cleanDescription(raw = "") {
    const decoded = decodeHtmlEntities(String(raw || ""))
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\(Source:[^)]*\)/gi, "")
        .replace(/\[[^\]]*\]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    if (!decoded) return "";
    if (decoded.length <= 520) return decoded;

    const slice = decoded.slice(0, 520);
    const lastPunct = Math.max(
        slice.lastIndexOf(". "),
        slice.lastIndexOf("! "),
        slice.lastIndexOf("? "),
        slice.lastIndexOf("。")
    );
    if (lastPunct > 180) {
        return slice.slice(0, lastPunct + 1).trim();
    }
    const lastSpace = slice.lastIndexOf(" ");
    return `${(lastSpace > 120 ? slice.slice(0, lastSpace) : slice).trim()}…`;
}

function looksSpanish(text = "") {
    const t = ` ${String(text || "").toLowerCase()} `;
    const esHits = [" el ", " la ", " los ", " las ", " una ", " un ", " que ", " por ", " con ", " mundo ", " historia ", " tras "];
    const enHits = [" the ", " and ", " with ", " from ", " into ", " world ", " young ", " his ", " her ", " after "];
    const esScore = esHits.reduce((n, w) => n + (t.includes(w) ? 1 : 0), 0);
    const enScore = enHits.reduce((n, w) => n + (t.includes(w) ? 1 : 0), 0);
    return esScore >= 2 && esScore >= enScore;
}

export function mapMediaFormatLabel(rawFormat = "", title = "") {
    const f = String(rawFormat || "").toUpperCase();
    const t = String(title || "").toLowerCase();
    if (f.includes("MOVIE") || /\b(movie|pel[ií]cula|film)\b/i.test(t)) return "Película";
    if (f.includes("ONA") || /\bona\b/i.test(t)) return "ONA";
    if (f.includes("OVA") || /\bova\b/i.test(t)) return "OVA";
    if (f.includes("SPECIAL") || /\b(special|especial)\b/i.test(t)) return "Especial";
    if (f.includes("TV")) return "TV Anime";
    return "Anime";
}

async function translateToSpanish(text = "") {
    const clean = cleanDescription(text);
    if (!clean || looksSpanish(clean)) return clean;

    const chunks = [];
    const maxChunk = 420;
    let i = 0;
    while (i < clean.length) {
        let end = Math.min(clean.length, i + maxChunk);
        if (end < clean.length) {
            const space = clean.lastIndexOf(" ", end);
            if (space > i + 120) end = space;
        }
        const part = clean.slice(i, end).trim();
        if (part) chunks.push(part);
        i = end;
    }

    const translatedParts = [];
    for (const part of chunks) {
        let donePart = part;
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 3200);
            let res;
            try {
                res = await fetch(
                    `https://api.mymemory.translated.net/get?q=${encodeURIComponent(part)}&langpair=en|es`,
                    { signal: controller.signal }
                );
            } finally { clearTimeout(timer); }
            if (res.ok) {
                const data = await res.json();
                const tr = cleanDescription(data?.responseData?.translatedText || "");
                if (tr && !/MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(tr)) {
                    donePart = tr;
                }
            }
        } catch (_) {}
        translatedParts.push(donePart);
    }

    return cleanDescription(translatedParts.join(" "));
}

function readMetaCache(key) {
    const now = Date.now();
    const mem = META_MEM.get(key);
    if (mem && now - mem.ts < META_TTL_MS) return mem.data;
    try {
        const raw = localStorage.getItem(SYNOPSIS_CACHE_PREFIX + key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || now - parsed.ts >= META_TTL_MS) {
            localStorage.removeItem(SYNOPSIS_CACHE_PREFIX + key);
            return null;
        }
        META_MEM.set(key, parsed);
        return parsed.data || null;
    } catch (_) {
        return null;
    }
}

function writeMetaCache(key, data) {
    const entry = { ts: Date.now(), data };
    META_MEM.set(key, entry);
    try {
        localStorage.setItem(SYNOPSIS_CACHE_PREFIX + key, JSON.stringify(entry));
    } catch (_) {}
}

async function queryAniList(searchTitle) {
    const query = `
        query ($search: String) {
            Media(search: $search, type: ANIME) {
                format
                description(asHtml: false)
                coverImage { extraLarge large }
            }
        }
    `;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3800);
    try {
        const res = await fetch("https://graphql.anilist.co", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            signal: controller.signal,
            body: JSON.stringify({ query, variables: { search: searchTitle } }),
        });
        if (!res.ok) return null;
        const json = await res.json();
        const media = json?.data?.Media;
        if (!media) return null;
        return {
            synopsis: media.description || "",
            cover: media.coverImage?.extraLarge || media.coverImage?.large || "",
            format: mapMediaFormatLabel(media.format, searchTitle),
        };
    } catch (_) {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function queryJikan(searchTitle) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3800);
    try {
        const res = await fetch(
            `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(searchTitle)}&limit=1`,
            { signal: controller.signal }
        );
        if (!res.ok) return null;
        const json = await res.json();
        const item = Array.isArray(json?.data) ? json.data[0] : null;
        if (!item) return null;
        return {
            synopsis: item.synopsis || "",
            cover: item.images?.jpg?.large_image_url || item.images?.webp?.large_image_url || "",
            format: mapMediaFormatLabel(item.type, searchTitle),
        };
    } catch (_) {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export async function fetchAnimeMetadata(title = "") {
    const cleanTitle = String(title || "").trim();
    if (!cleanTitle) return { synopsis: "", cover: "", format: "Anime" };

    const key = cleanTitle.toLowerCase();
    const cached = readMetaCache(key);
    if (cached && (cached.synopsis || cached.cover)) return cached;

    let rawMeta = await queryAniList(cleanTitle);
    if (!rawMeta || (!rawMeta.synopsis && !rawMeta.cover)) {
        const jikanMeta = await queryJikan(cleanTitle);
        rawMeta = {
            synopsis: rawMeta?.synopsis || jikanMeta?.synopsis || "",
            cover: rawMeta?.cover || jikanMeta?.cover || "",
            format: rawMeta?.format || jikanMeta?.format || "Anime",
        };
    }

    const synopsisEs = rawMeta.synopsis ? await translateToSpanish(rawMeta.synopsis) : "";
    const result = {
        synopsis: synopsisEs,
        cover: rawMeta.cover || "",
        format: rawMeta.format || "Anime",
    };

    if (result.synopsis || result.cover) writeMetaCache(key, result);
    return result;
}

export async function fetchAnimeSynopsis(title = "") {
    const meta = await fetchAnimeMetadata(title);
    return meta.synopsis || "";
}

function hydrateDetailPosterIfBroken(container, coverUrl, title, apiBase = "") {
    if (!container || !coverUrl) return;
    const imgs = Array.from(container.querySelectorAll("img"));
    const posterImg = imgs.find((img) => img.id !== "logo-home" && !img.closest(".navbar"));
    if (!posterImg) return;

    const proxied = apiBase
        ? `${apiBase}/api/proxy?url=${encodeURIComponent(coverUrl)}`
        : coverUrl;

    const applyCover = () => {
        posterImg.referrerPolicy = "no-referrer";
        posterImg.alt = title || posterImg.alt || "";
        posterImg.style.objectFit = "cover";
        posterImg.src = proxied;
    };

    if (!posterImg.complete || posterImg.naturalWidth === 0) {
        applyCover();
    }
}

export function attachAnimeSynopsisToDetail(title = "", apiBase = "") {
    const container =
        document.getElementById("anime-detail-view") ||
        document.querySelector(".anime-detail-view, #detail-view");
    if (!container) return;

    let box = document.getElementById("av-anime-synopsis");
    if (!box) {
        box = document.createElement("p");
        box.id = "av-anime-synopsis";
        box.style.cssText =
            "margin:10px 0 14px;padding:12px 14px;border-radius:12px;background:rgba(15,23,42,0.78);border:1px solid rgba(148,163,184,0.22);color:#e2e8f0;font-size:13.5px;line-height:1.55;max-height:190px;overflow-y:auto;";
        const anchor =
            container.querySelector("h1, h2, .detail-title, .anime-detail-title") ||
            container.firstElementChild;
        if (anchor?.insertAdjacentElement) anchor.insertAdjacentElement("afterend", box);
        else container.prepend(box);
    }

    box.textContent = "Cargando sinopsis en español...";

    fetchAnimeMetadata(title)
        .then((meta) => {
            if (!document.body.contains(box)) return;
            if (meta.cover) {
                hydrateDetailPosterIfBroken(container, meta.cover, title, apiBase || window.location.origin);
            }
            box.textContent =
                meta.synopsis ||
                `Sinopsis no registrada todavía para ${title || "este título"}.`;
        })
        .catch(() => {
            if (document.body.contains(box)) {
                box.textContent = `Sinopsis no disponible por ahora para ${title || "este título"}.`;
            }
        });
}
