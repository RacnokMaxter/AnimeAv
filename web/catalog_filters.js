export const CATEGORIES = [
    { id: "all", label: "Todos", slugs: [], keywords: [] },
    { id: "action", label: "Acción", slugs: ["accion", "action"], keywords: ["action", "accion", "battle", "fight", "war", "sword", "blade", "slayer", "strike"] },
    { id: "adventure", label: "Aventura", slugs: ["aventura", "adventure"], keywords: ["adventure", "aventura", "journey", "quest", "expedition", "voyage"] },
    { id: "comedy", label: "Comedia", slugs: ["comedia", "comedy"], keywords: ["comedy", "comedia", "gag", "parody", "school", "satou"] },
    { id: "drama", label: "Drama", slugs: ["drama"], keywords: ["drama", "tear", "family", "memories", "tragedy"] },
    { id: "fantasy", label: "Fantasía", slugs: ["fantasia", "fantasy"], keywords: ["fantasy", "fantasia", "magic", "magia", "dragon", "demon", "elf", "guild"] },
    { id: "isekai", label: "Isekai", slugs: ["isekai"], keywords: ["isekai", "tensei", "reincarn", "otherworld", "summon", "maou"] },
    { id: "mystery", label: "Misterio", slugs: ["misterio", "mystery"], keywords: ["mystery", "misterio", "detective", "noir", "case", "enigma"] },
    { id: "romance", label: "Romance", slugs: ["romance"], keywords: ["romance", "love", "suki", "senpai", "bride", "shoujo"] },
    { id: "scifi", label: "Sci-Fi", slugs: ["sci-fi", "ciencia-ficcion", "mecha"], keywords: ["sci-fi", "cyber", "space", "mecha", "robot", "android", "futur"] },
    { id: "slice", label: "Slice of Life", slugs: ["slice-of-life", "recuentos-de-la-vida"], keywords: ["slice", "iyashikei", "cafe", "camp", "club", "daily"] },
    { id: "sports", label: "Deportes", slugs: ["deportes", "sports"], keywords: ["sport", "deporte", "soccer", "basketball", "volleyball", "baseball", "run"] },
    { id: "horror", label: "Terror", slugs: ["terror", "horror"], keywords: ["horror", "terror", "curse", "ghost", "night", "shadow", "gore"] },
    { id: "music", label: "Música", slugs: ["musica", "music"], keywords: ["music", "musica", "idol", "band", "song", "live", "stage"] },
];

function normalizeText(value) {
    return String(value || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
}

function getTodayKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function parseClockMinutes(clock) {
    const m = String(clock || "").match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!m) return -1;
    return Number(m[1]) * 60 + Number(m[2]);
}

export function extractTodayRelease(item) {
    const timeFields = [
        item?.release_time,
        item?.time,
        item?.hour,
        item?.hora,
        item?.episode_time,
        item?.slot,
        item?.schedule_time,
    ];

    for (const raw of timeFields) {
        const match = String(raw || "").trim().match(/\b([01]?\d|2[0-3]):[0-5]\d\b/);
        if (match) {
            const clock = match[0].padStart(5, "0");
            const isExplicitlyOtherDay = item?.is_today === false || item?.today === false;
            return {
                isToday: !isExplicitlyOtherDay && (Boolean(item?.is_today) || Boolean(item?.today) || Boolean(item?.from_today_api) || !item?.date),
                time: clock,
                minutes: parseClockMinutes(clock),
            };
        }
    }

    const dateFields = [item?.published_at, item?.updated_at, item?.created_at, item?.date, item?.fecha, item?.release_date];
    for (const rawDate of dateFields) {
        if (!rawDate) continue;
        const rawStr = String(rawDate).trim();
        if (/^(hoy|today)$/i.test(rawStr)) {
            return { isToday: true, time: "Hoy", minutes: 0 };
        }
        const d = new Date(rawStr);
        if (Number.isNaN(d.getTime())) continue;
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        if (key === getTodayKey()) {
            const hasClock = /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(rawStr);
            const clock = hasClock
                ? `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
                : "Hoy";
            return { isToday: true, time: clock, minutes: hasClock ? d.getHours() * 60 + d.getMinutes() : 0 };
        }
    }

    if (item?.is_today === true || item?.today === true || item?.from_today_api === true) {
        return { isToday: true, time: "Hoy", minutes: 0 };
    }

    return { isToday: false, time: "", minutes: -1 };
}

function collectItemGenres(item) {
    const raw = [
        ...(Array.isArray(item?.genres) ? item.genres : []),
        ...(Array.isArray(item?.genre) ? item.genre : []),
        ...(Array.isArray(item?.tags) ? item.tags : []),
        ...(Array.isArray(item?.categories) ? item.categories : []),
        typeof item?.genre === "string" ? item.genre : "",
        typeof item?.genres === "string" ? item.genres : "",
    ];
    return raw.map(normalizeText).filter(Boolean);
}

export function itemMatchesCategory(item, category) {
    if (!category || category.id === "all") return true;

    const genres = collectItemGenres(item);
    const targets = [...(category.slugs || []), normalizeText(category.label)];
    if (genres.length) {
        const hitGenre = genres.some((g) => targets.some((t) => g === t || g.includes(t)));
        if (hitGenre) return true;
    }

    const hay = normalizeText(`${item?.title || ""} ${item?.synopsis || ""} ${item?.description || ""} ${item?.url || ""}`);
    return (category.keywords || []).some((kw) => hay.includes(normalizeText(kw)));
}

export function filterItemsByCategory(items, categoryIndex, { strict = true, prioritizeToday = false } = {}) {
    const list = Array.isArray(items) ? items.slice() : [];
    const cat = CATEGORIES[categoryIndex % CATEGORIES.length] || CATEGORIES[0];

    let result = cat.id === "all"
        ? list
        : list.filter((item) => itemMatchesCategory(item, cat));

    if (!strict && cat.id !== "all" && !result.length) {
        result = list;
    }

    if (prioritizeToday && cat.id === "all") {
        const todayEntries = [];
        const rest = [];
        for (const item of result) {
            const rel = extractTodayRelease(item);
            if (rel.isToday) todayEntries.push({ item, rel });
            else rest.push(item);
        }
        todayEntries.sort((a, b) => b.rel.minutes - a.rel.minutes);
        return [...todayEntries.map((e) => e.item), ...rest];
    }

    return result;
}

export async function fetchCategoryFromBridge(apiBase, category, page = 1) {
    if (!category || category.id === "all") return [];
    const endpoints = [
        `${apiBase}/api/bridge/animeav1?page=${page}&genre=${encodeURIComponent(category.slugs[0] || category.id)}`,
        `${apiBase}/api/anime/search?provider=animeav1&q=${encodeURIComponent(category.label)}`,
    ];

    for (const url of endpoints) {
        try {
            const res = await fetch(url);
            if (!res.ok) continue;
            const data = await res.json().catch(() => null);
            const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
            if (items.length) return items;
        } catch (_) {}
    }
    return [];
}