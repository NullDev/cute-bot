import { test } from "node:test";
import assert from "node:assert/strict";
import { turf14FromContributions, applicantRow, applicantVerdict } from "../src/service/clan/evaluatePlayer.js";
import { scoreMember, explainMember, DEFAULT_REVIEW } from "../src/service/clan/review.js";
import { buildEvaluationEmbed } from "../src/service/clan/evaluate.js";

// ========================= //
// = Copyright (c) NullDev = //
// ========================= //

const REFS = { refS7: 90625, refTurf: 296, refDelta: 1, medTurfDays: 7, medLevel: 30, medKdr: 1.5, medKpg: 7, medPaper: 0.8, medActivity: 4 };

const PROFILE = {
    player_id: 123, player_name: "Vorfw", player_clan: null, player_score: 2000000, player_kills: 20000, player_deaths: 10000,
    player_wins: 500, player_games_played: 2000, player_timeplayed: 360000000, player_datenew: "2022-01-01 00:00:00", ranked_rank: 0,
    player_stats: { n: 3, hs: 5000, h: 40000, s: 100000 },
};

test("turf14FromContributions sums the last 14 completed days, counts the days played and notes the clans", () => {
    const rows = [
        { day: 208, clan_name: "TWZY", kills: 400, games: 30 }, // today, not part of the window
        { day: 207, clan_name: "TWZY", kills: 50, games: 4 },
        { day: 207, clan_name: "TWZY", kills: 20, games: 2 }, // second map of the same day
        { day: 194, clan_name: "cute", kills: 10, games: 1 },
        { day: 193, clan_name: "cute", kills: 999, games: 9 },
    ];
    assert.deepEqual(turf14FromContributions(rows, 208), { kills: 80, games: 7, days: 2, clans: { TWZY: 6, cute: 1 } });
    assert.deepEqual(turf14FromContributions([], 208), { kills: 0, games: 0, days: 0, clans: {} });
});

test("applicantRow leaves the clan score unknown and the scorer credits it at the median", () => {
    const row = applicantRow(PROFILE, { kills: 600, games: 50, days: 8 });
    assert.equal(row.s7, null);
    assert.equal(row.clanless, true);
    assert.equal(row.turf14Days, 8);
    assert.equal(row.linked, true, "no link penalty for non-members");
    assert.equal(row.level, 42);
    assert.equal(row.kdr, 2);
    const result = scoreMember(row, REFS, DEFAULT_REVIEW);
    assert.equal(result.inactive, false);
    assert.equal(result.terms.find(t => t.name === "s7")?.value, 0, "unknown clan score gets no credit");
    const text = explainMember(row, result, REFS, DEFAULT_REVIEW).join("\n");
    assert.ok(text.includes("gets no credit"), text);
    assert.ok(text.includes("No Discord link penalty"), text);
    assert.ok(text.includes("Would-be verdict ACCEPT"), text);
    assert.ok(!text.includes("Verdict KEEP"), text);
});

test("applicantVerdict maps keep to accept and the rest to deny", () => {
    assert.deepEqual(applicantVerdict("keep"), { label: "ACCEPT", borderline: false });
    assert.deepEqual(applicantVerdict("watch"), { label: "DENY", borderline: true });
    assert.deepEqual(applicantVerdict("kick"), { label: "DENY", borderline: false });
});

test("evaluation embed shows a would-be verdict and the clans played for when not a member", () => {
    const turf14 = { kills: 600, games: 50, days: 8, clans: { TWZY: 50 } };
    const row = applicantRow({ ...PROFILE, player_clan: "TWZY" }, turf14);
    const result = scoreMember(row, REFS, DEFAULT_REVIEW);
    const clan = { discord: "g", id: 561461, name: "cute" };
    const dev = { hackerTagged: false, lastRankedMatch: "2026-11-30T01:08:40Z" };
    const embed = buildEvaluationEmbed({ clan, row, result, refs: REFS, cfg: DEFAULT_REVIEW, profile: PROFILE, turf: null, turf14, dev, member: false }).toJSON();
    assert.equal(embed.title, "🔎┃Evaluation: Vorfw for [cute]");
    assert.ok(embed.description.includes("Would-be verdict: **ACCEPT**"), embed.description);
    const recent = embed.fields.find(f => f.name === "Last 14 days")?.value ?? "";
    assert.ok(recent.includes("played for [TWZY] 50 games"), recent);
    assert.ok(recent.includes("on **8** of 14 days"), recent);
    assert.ok(recent.includes("members only"), recent);
    assert.ok(recent.includes("Last ranked match **2026-11-30** · not tagged as hacker"), recent);
});

test("evaluation embed says a clanless applicant without turf is judged on paper only", () => {
    const row = applicantRow(PROFILE, { kills: 0, games: 0, days: 0 });
    const result = scoreMember(row, REFS, DEFAULT_REVIEW);
    assert.equal(result.paperOnly, true);
    const clan = { discord: "g", id: 561461, name: "cute" };
    const embed = buildEvaluationEmbed({ clan, row, result, refs: REFS, cfg: DEFAULT_REVIEW, profile: PROFILE, turf: null, turf14: null, member: false }).toJSON();
    assert.ok(embed.description.includes("judged on paper stats only"), embed.description);
    assert.ok(!(embed.fields.find(f => f.name === "Last 14 days")?.value ?? "").includes("ranked match"), "no developer line without a key");
});

test("a high level applicant in a clan with hardly any turf is denied", () => {
    const veteran = { ...PROFILE, player_clan: "Feed", player_score: 27400000, player_kills: 232443, player_deaths: 236468, player_games_played: 36924, player_stats: { n: 6 } };
    const row = applicantRow(veteran, { kills: 25, games: 2, days: 1 });
    const result = scoreMember(row, REFS, DEFAULT_REVIEW);
    assert.equal(result.paperOnly, false);
    assert.equal(applicantVerdict(result.verdict).label, "DENY");
});
