import Log from "../../util/log.js";
import { listLinks, rememberName } from "./identity.js";

// ========================= //
// = Copyright (c) NullDev = //
// ========================= //

/**
 * Build a snapshots row from a profile
 *
 * @param {any} profile
 * @param {{ rank: number, s7: number } | null} rosterMember
 * @param {number} day
 * @param {number} now
 * @return {Record<string, any>}
 */
export const buildSnapshotRow = function(profile, rosterMember, day, now){
    return {
        player_id: profile.player_id,
        day,
        taken_at: now,
        player_name: profile.player_name,
        in_clan: rosterMember ? 1 : 0,
        clan_role: rosterMember ? rosterMember.rank : null,
        s7: rosterMember ? rosterMember.s7 : null,
        score: Number(profile.player_score) || 0,
        kills: Number(profile.player_kills) || 0,
        deaths: Number(profile.player_deaths) || 0,
        wins: Number(profile.player_wins) || 0,
        games: Number(profile.player_games_played) || 0,
        timeplayed: Number(profile.player_timeplayed) || 0,
        nukes: Number(profile.player_stats?.n) || 0,
        ranked_rank: Number(profile.ranked_rank) || 0,
        online: profile.online ? 1 : 0,
        created_at_game: profile.player_datenew ?? null,
    };
};

/** Last day a player was snapshotted outside the clan, -1 when never: their current stay started after it */
export const LAST_NON_MEMBER_DAY = "coalesce((select max(day) from snapshots where player_id = @id and in_clan = 0), -1)";

const SNAPSHOT_COLUMNS = ["player_id", "day", "taken_at", "player_name", "in_clan", "clan_role", "s7", "score", "kills", "deaths", "wins", "games", "timeplayed", "nukes", "ranked_rank", "online", "created_at_game"];

/**
 * Insert or replace a snapshot row
 *
 * @param {import("better-sqlite3").Database} db
 * @param {Record<string, any>} row
 */
export const upsertSnapshot = function(db, row){
    const cols = SNAPSHOT_COLUMNS.join(", ");
    const marks = SNAPSHOT_COLUMNS.map(() => "?").join(", ");
    const updates = SNAPSHOT_COLUMNS.filter(c => c !== "player_id" && c !== "day").map(c => `${c} = excluded.${c}`).join(", ");
    db.prepare(`insert into snapshots (${cols}) values (${marks}) on conflict (player_id, day) do update set ${updates}`)
        .run(...SNAPSHOT_COLUMNS.map(c => row[c] ?? null));
};

/**
 * Insert or replace a turf day row
 *
 * @param {import("better-sqlite3").Database} db
 * @param {{ playerId: number, day: number, kills: number, deaths: number, games: number }} row
 */
export const upsertTurfDay = function(db, { playerId, day, kills, deaths, games }){
    db.prepare("insert into turf_days (player_id, day, kills, deaths, games) values (?, ?, ?, ?, ?) on conflict (player_id, day) do update set kills = excluded.kills, deaths = excluded.deaths, games = excluded.games")
        .run(playerId, day, kills, deaths, games);
};

/**
 * Snapshot every roster member and every linked player
 *
 * @param {import("better-sqlite3").Database} db
 * @param {import("./krunkerApi.js").KrunkerApi} api
 * @param {{ members: Array<{ playerId: number, playerName: string, rank: number, s7: number }> }} roster
 * @param {{ guildId: string, day: number, now?: number }} options
 * @return {Promise<{ ok: number, failed: string[] }>}
 */
export const runSnapshot = async function(db, api, roster, { guildId, day, now = Date.now() }){
    /** @type {Map<number, { playerName: string, member: { rank: number, s7: number } | null }>} */
    const targets = new Map();
    for (const m of roster.members) targets.set(m.playerId, { playerName: m.playerName, member: { rank: m.rank, s7: m.s7 } });
    for (const link of listLinks(db, guildId).values()){
        if (!targets.has(link.playerId)) targets.set(link.playerId, { playerName: link.playerName, member: null });
    }

    let ok = 0;
    const failed = [];
    for (const [, { playerName, member }] of targets){
        try {
            const profile = await api.getPlayer(playerName);
            if (!profile?.player_id) throw new Error("not found");
            upsertSnapshot(db, buildSnapshotRow(profile, member, day, now));
            rememberName(db, profile.player_id, profile.player_name, now);
            ok++;
        }
        catch (e){
            failed.push(playerName);
            Log.warn(`[CLAN] Snapshot of ${playerName} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    return { ok, failed };
};

/**
 * Fetch and store turf rows for a day range (inclusive)
 *
 * @param {import("better-sqlite3").Database} db
 * @param {import("./krunkerApi.js").KrunkerApi} api
 * @param {number} clanId
 * @param {number} fromDay
 * @param {number} toDay
 * @return {Promise<number>} rows written
 */
export const backfillTurf = async function(db, api, clanId, fromDay, toDay){
    let n = 0;
    for (let day = fromDay; day <= toDay; day++){
        const rows = await api.getTurfPlayers(clanId, day).catch(e => {
            Log.warn(`[CLAN] Turf day ${day} failed: ${e instanceof Error ? e.message : String(e)}`);
            return [];
        });
        for (const r of rows){
            upsertTurfDay(db, { playerId: r.player_id, day, kills: r.kills, deaths: r.deaths, games: r.games });
            rememberName(db, r.player_id, r.player_name);
            n++;
        }
    }
    return n;
};

/**
 * Walk the turf history of a clan backwards towards the season start (day 0), a bounded number of days per call.
 * Progress is stored per clan, and a day that fails stops the walk so it is retried next time instead of being skipped.
 * Every request goes through the spaced, rate-limit aware client; pauseMs adds extra room on top, since nothing waits on this.
 *
 * @param {import("better-sqlite3").Database} db
 * @param {import("./krunkerApi.js").KrunkerApi} api
 * @param {number} clanId
 * @param {{ startDay: number, maxDays?: number, pauseMs?: number, sleep?: (ms: number) => Promise<void> }} options
 *   startDay: first day that is already covered by the nightly window, the walk begins the day before
 * @return {Promise<{ days: number, rows: number, oldestDay: number, done: boolean }>}
 */
export const backfillTurfHistory = async function(db, api, clanId, { startDay, maxDays = 100, pauseMs = 800, sleep = ms => new Promise(r => setTimeout(r, ms)) }){
    let oldest = db.prepare("select oldest_day from turf_backfill where clan_id = ?").get(clanId)?.oldest_day ?? startDay;
    const save = db.prepare("insert into turf_backfill (clan_id, oldest_day) values (?, ?) on conflict (clan_id) do update set oldest_day = excluded.oldest_day");
    let days = 0;
    let rows = 0;
    while (oldest > 0 && days < maxDays){
        const day = oldest - 1;
        let players;
        try {
            players = await api.getTurfPlayers(clanId, day);
        }
        catch (e){
            Log.warn(`[CLAN] Turf history day ${day} failed, resuming there next run: ${e instanceof Error ? e.message : String(e)}`);
            break;
        }
        for (const r of players){
            upsertTurfDay(db, { playerId: r.player_id, day, kills: r.kills, deaths: r.deaths, games: r.games });
            rememberName(db, r.player_id, r.player_name);
            rows++;
        }
        oldest = day;
        days++;
        save.run(clanId, oldest);
        if (pauseMs > 0 && oldest > 0) await sleep(pauseMs);
    }
    return { days, rows, oldestDay: oldest, done: oldest <= 0 };
};

/**
 * Re-read the two last completed turf days before a review, so it never scores a day the nightly run saw half-played
 *
 * @param {import("better-sqlite3").Database} db
 * @param {import("./krunkerApi.js").KrunkerApi} api
 * @param {number} clanId
 * @param {number} day today's turf day
 * @return {Promise<number>} rows written
 */
export const refreshRecentTurf = function(db, api, clanId, day){
    return backfillTurf(db, api, clanId, day - 2, day - 1).catch(() => 0);
};

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} day
 * @return {boolean}
 */
export const hasSnapshotForDay = function(db, day){
    return !!db.prepare("select 1 from snapshots where day = ? limit 1").get(day);
};

/**
 * @param {import("better-sqlite3").Database} db
 * @return {number | null}
 */
export const latestSnapshotDay = function(db){
    return db.prepare("select max(day) as d from snapshots").get()?.d ?? null;
};

/**
 * First turf day of a player's current stay in the clan (snapshotted as a member, after the last non-member snapshot), or null
 *
 * @param {import("better-sqlite3").Database} db
 * @param {number} playerId
 * @return {number | null}
 */
export const firstSeenInClanDay = function(db, playerId){
    return db.prepare(`select min(day) as d from snapshots where player_id = @id and in_clan = 1 and day > ${LAST_NON_MEMBER_DAY}`).get({ id: playerId })?.d ?? null;
};

/**
 * Earliest day with any snapshot, or null
 *
 * @param {import("better-sqlite3").Database} db
 * @return {number | null}
 */
export const earliestSnapshotDay = function(db){
    return db.prepare("select min(day) as d from snapshots").get()?.d ?? null;
};

/**
 * Snapshot roster members that have no snapshot as a member of their current stay (joined after the last nightly run),
 * so reviews never score fake zeros and know the join day
 *
 * @param {import("better-sqlite3").Database} db
 * @param {import("./krunkerApi.js").KrunkerApi} api
 * @param {{ members: Array<{ playerId: number, playerName: string, rank: number, s7: number }> }} roster
 * @param {{ day: number, now?: number }} options
 * @return {Promise<{ added: number, failed: string[] }>}
 */
export const snapshotMissingMembers = async function(db, api, roster, { day, now = Date.now() }){
    // "as a member since they last were not one": a linked applicant already has non-member snapshots, and without a member
    // snapshot from today the review would not know they just joined and would deny them the grace period
    const exists = db.prepare(`select 1 from snapshots where player_id = @id and in_clan = 1 and day > ${LAST_NON_MEMBER_DAY} limit 1`);
    let added = 0;
    const failed = [];
    for (const m of roster.members){
        if (exists.get({ id: m.playerId })) continue;
        try {
            const profile = await api.getPlayer(m.playerName);
            if (!profile?.player_id) throw new Error("not found");
            upsertSnapshot(db, buildSnapshotRow(profile, { rank: m.rank, s7: m.s7 }, day, now));
            rememberName(db, profile.player_id, profile.player_name, now);
            added++;
        }
        catch (e){
            failed.push(m.playerName);
            Log.warn(`[CLAN] Snapshot of new member ${m.playerName} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    return { added, failed };
};

