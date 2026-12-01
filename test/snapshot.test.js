import { test } from "node:test";
import assert from "node:assert/strict";
import { createClanDb } from "../src/service/clan/db.js";
import { buildSnapshotRow, upsertSnapshot, runSnapshot, backfillTurf, hasSnapshotForDay, latestSnapshotDay, snapshotMissingMembers, firstSeenInClanDay, backfillTurfHistory } from "../src/service/clan/snapshot.js";

// ========================= //
// = Copyright (c) NullDev = //
// ========================= //

const PROFILE = {
    player_id: 7610743, player_name: "NulPing", player_score: 19450609, player_kills: 159522, player_deaths: 117807,
    player_wins: 4835, player_games_played: 15613, player_timeplayed: 2164119300, ranked_rank: 0, online: 1,
    player_datenew: "2019-11-14 09:07:10", player_stats: { n: 16 },
};

test("buildSnapshotRow maps a profile and roster entry", () => {
    const row = buildSnapshotRow(PROFILE, { rank: 3, s7: 306910 }, 207, 5);
    assert.deepEqual(row, {
        player_id: 7610743, day: 207, taken_at: 5, player_name: "NulPing", in_clan: 1, clan_role: 3, s7: 306910,
        score: 19450609, kills: 159522, deaths: 117807, wins: 4835, games: 15613, timeplayed: 2164119300, nukes: 16,
        ranked_rank: 0, online: 1, created_at_game: "2019-11-14 09:07:10",
    });
    const off = buildSnapshotRow({ ...PROFILE, player_stats: {} }, null, 207, 5);
    assert.equal(off.in_clan, 0);
    assert.equal(off.clan_role, null);
    assert.equal(off.nukes, 0);
});

test("runSnapshot writes roster members and linked players, skips failures", async() => {
    const db = createClanDb(":memory:");
    db.prepare("insert into players (guild_id, discord_id, player_id, player_name, linked_at, source) values ('g', 'd', 999, 'Linked', 1, 'verify')").run();
    const api = {
        getPlayer: async name => {
            if (name === "Broken") throw new Error("boom");
            if (name === "Linked") return { ...PROFILE, player_id: 999, player_name: "Linked" };
            return { ...PROFILE, player_name: name };
        },
    };
    const roster = { members: [
        { playerId: 7610743, playerName: "NulPing", rank: 3, s7: 1 },
        { playerId: 5, playerName: "Broken", rank: 0, s7: 0 },
    ] };
    const res = await runSnapshot(db, api, roster, { guildId: "g", day: 207, now: 9 });
    assert.deepEqual(res, { ok: 2, failed: ["Broken"] });
    assert.equal(db.prepare("select count(*) as c from snapshots where day = 207").get().c, 2);
    assert.equal(db.prepare("select in_clan from snapshots where player_id = 999").get().in_clan, 0);
    assert.equal(hasSnapshotForDay(db, 207), true);
    assert.equal(latestSnapshotDay(db), 207);
});

test("upsertSnapshot replaces the same day", () => {
    const db = createClanDb(":memory:");
    upsertSnapshot(db, buildSnapshotRow(PROFILE, null, 1, 1));
    upsertSnapshot(db, buildSnapshotRow({ ...PROFILE, player_score: 5 }, null, 1, 2));
    assert.equal(db.prepare("select score from snapshots").get().score, 5);
});

test("backfillTurf writes one row per player and day", async() => {
    const db = createClanDb(":memory:");
    const api = { getTurfPlayers: async(clanId, day) => [{ player_id: 1, player_name: "A", kills: day, deaths: 1, games: 2 }] };
    const n = await backfillTurf(db, api, 561461, 205, 207);
    assert.equal(n, 3);
    assert.equal(db.prepare("select kills from turf_days where player_id = 1 and day = 206").get().kills, 206);
});

test("snapshotMissingMembers only fetches members without any snapshot", async() => {
    const db = createClanDb(":memory:");
    upsertSnapshot(db, buildSnapshotRow(PROFILE, { rank: 0, s7: 1 }, 200, 1));
    const calls = [];
    const api = { getPlayer: async name => { calls.push(name); return { ...PROFILE, player_id: 555, player_name: name }; } };
    const roster = { members: [
        { playerId: 7610743, playerName: "NulPing", rank: 0, s7: 1 },
        { playerId: 555, playerName: "Newbie", rank: 0, s7: 5 },
    ] };
    const res = await snapshotMissingMembers(db, api, roster, { day: 207, now: 9 });
    assert.deepEqual(res, { added: 1, failed: [] });
    assert.deepEqual(calls, ["Newbie"]);
    assert.equal(db.prepare("select in_clan from snapshots where player_id = 555 and day = 207").get().in_clan, 1);
});


test("snapshotMissingMembers snapshots a linked applicant who joined today, so the grace period can see the join day", async() => {
    const db = createClanDb(":memory:");
    // linked while not in the clan: nightly non-member snapshots, the last one from this morning
    upsertSnapshot(db, buildSnapshotRow({ ...PROFILE, player_id: 555 }, null, 206, 1));
    upsertSnapshot(db, buildSnapshotRow({ ...PROFILE, player_id: 555 }, null, 207, 1));
    const calls = [];
    const api = { getPlayer: async name => { calls.push(name); return { ...PROFILE, player_id: 555, player_name: name }; } };
    const roster = { members: [{ playerId: 555, playerName: "Newbie", rank: 0, s7: 5 }] };
    assert.deepEqual(await snapshotMissingMembers(db, api, roster, { day: 207, now: 9 }), { added: 1, failed: [] });
    assert.equal(firstSeenInClanDay(db, 555), 207);
    assert.deepEqual(await snapshotMissingMembers(db, api, roster, { day: 207, now: 9 }), { added: 0, failed: [] }, "only once");
});

test("firstSeenInClanDay is the start of the current stay for someone who left and came back", () => {
    const db = createClanDb(":memory:");
    upsertSnapshot(db, buildSnapshotRow(PROFILE, { rank: 0, s7: 1 }, 150, 1));
    upsertSnapshot(db, buildSnapshotRow(PROFILE, null, 180, 1));
    upsertSnapshot(db, buildSnapshotRow(PROFILE, { rank: 0, s7: 1 }, 205, 1));
    upsertSnapshot(db, buildSnapshotRow(PROFILE, { rank: 0, s7: 1 }, 207, 1));
    assert.equal(firstSeenInClanDay(db, PROFILE.player_id), 205);
});

test("backfillTurfHistory walks back in slices, pauses between requests and resumes after a failure", async() => {
    const db = createClanDb(":memory:");
    const asked = [];
    const pauses = [];
    let failDay = 4;
    const api = { getTurfPlayers: async(clanId, day) => {
        asked.push(day);
        if (day === failDay) throw new Error("gapi down");
        return [{ player_id: 1, player_name: "A", kills: 10, deaths: 1, games: 1 }];
    } };
    const opts = { startDay: 10, maxDays: 3, pauseMs: 300, sleep: async ms => { pauses.push(ms); } };

    assert.deepEqual(await backfillTurfHistory(db, api, 5, opts), { days: 3, rows: 3, oldestDay: 7, done: false });
    assert.deepEqual(asked, [9, 8, 7], "starts the day before the nightly window and respects the slice size");
    assert.deepEqual(pauses, [300, 300, 300]);

    // day 4 fails: the walk stops there and does not mark it as read
    assert.deepEqual(await backfillTurfHistory(db, api, 5, opts), { days: 2, rows: 2, oldestDay: 5, done: false });
    failDay = -1;
    asked.length = 0;
    assert.deepEqual(await backfillTurfHistory(db, api, 5, { ...opts, maxDays: 100 }), { days: 5, rows: 5, oldestDay: 0, done: true });
    assert.deepEqual(asked, [4, 3, 2, 1, 0], "resumes at the failed day");
    assert.equal(db.prepare("select sum(kills) as k from turf_days where player_id = 1").get().k, 100);

    asked.length = 0;
    assert.deepEqual(await backfillTurfHistory(db, api, 5, opts), { days: 0, rows: 0, oldestDay: 0, done: true });
    assert.deepEqual(asked, [], "nothing left to read once the season start is reached");
    // another clan has its own progress
    assert.equal((await backfillTurfHistory(db, api, 6, { ...opts, maxDays: 1 })).oldestDay, 9);
});
