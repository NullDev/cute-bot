import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { KrunkerApi, KrunkerApiError, createDispatcher, turfDay, levelFromScore, TURF_EPOCH_UTC } from "../src/service/clan/krunkerApi.js";

// ========================= //
// = Copyright (c) NullDev = //
// ========================= //

/**
 * Build a fake fetch that replays the given responses in order
 *
 * @param {Array<{ status: number, body?: any, throws?: boolean, headers?: Record<string, string> }>} responses
 * @return {{ fetchFn: any, calls: string[], inits: any[] }}
 */
const fakeFetch = function(responses){
    const calls = [];
    const inits = [];
    const fetchFn = async(url, init) => {
        calls.push(url);
        inits.push(init);
        const next = responses.shift();
        if (!next) throw new Error("no more responses");
        if (next.throws) throw new Error("network down");
        return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: next.headers ?? {} });
    };
    return { fetchFn, calls, inits };
};

const noSleep = async() => {};
const GAPI = "https://gapi.svc.krunker.io";

test("turfDay counts whole UTC days since 2026-03-17", () => {
    assert.equal(turfDay(new Date(TURF_EPOCH_UTC)), 0);
    assert.equal(turfDay(new Date(Date.UTC(2026, 9, 10, 12))), 207);
});

test("levelFromScore matches the in-game formula", () => {
    assert.equal(levelFromScore(19450609), 132);
    assert.equal(levelFromScore(0), 0);
});

test("getPlayer returns data on 200 and null on 404", async() => {
    const { fetchFn, inits } = fakeFetch([
        { status: 200, body: { data: { player_id: 1, player_name: "NulPing" }, error: null } },
        { status: 404, body: { error: { code: "PLAYERS_NOT_FOUND" } } },
    ]);
    const api = new KrunkerApi({ fetchFn, sleep: noSleep });
    assert.deepEqual(await api.getPlayer("nulping"), { player_id: 1, player_name: "NulPing" });
    assert.equal(await api.getPlayer("nobody"), null);
    assert.equal(inits[0].headers["X-Developer-API-Key"], undefined, "no key on the public endpoints without one configured");
});

test("getPlayer encodes names", async() => {
    const { fetchFn, calls } = fakeFetch([{ status: 200, body: { data: {} } }, { status: 200, body: { data: {} } }]);
    const api = new KrunkerApi({ fetchFn, sleep: noSleep });
    await api.getPlayer("영구기♥동혀니");
    await api.getPlayer("YA BOI ALI-A");
    assert.equal(calls[0], `${GAPI}/players/` + encodeURIComponent("영구기♥동혀니"));
    assert.equal(calls[1], `${GAPI}/players/YA%20BOI%20ALI-A`);
});

test("network errors and 5xx are retried, then a KrunkerApiError is thrown", async() => {
    const { fetchFn, calls } = fakeFetch([
        { status: 0, "throws": true },
        { status: 503 },
        { status: 500 },
        { status: 502 },
    ]);
    const api = new KrunkerApi({ fetchFn, sleep: noSleep });
    await assert.rejects(() => api.getClan("cute"), KrunkerApiError);
    assert.equal(calls.length, 4);
});

test("a 429 is waited out, honours Retry-After, and slows the pacing afterwards", async() => {
    const slept = [];
    const { fetchFn, inits } = fakeFetch([
        { status: 429, headers: { "retry-after": "7" }, body: { error: "Rate limit exceeded. Try again later." } },
        { status: 200, body: { data: { clan_id: 1 } } },
    ]);
    const api = new KrunkerApi({ fetchFn, sleep: async ms => { slept.push(ms); }, spacingMs: 200 });
    assert.deepEqual(await api.getClan("cute"), { clan_id: 1 });
    assert.ok(slept.includes(7000), "Retry-After seconds are honoured");
    assert.notEqual(inits[0].signal, inits[1].signal, "every attempt has its own timeout, a long wait cannot abort the retry");
    assert.equal(api.spacingMs, 400, "pacing doubles after a rate limit");
});

test("repeated 429s back off exponentially and do not count as ordinary attempts", async() => {
    const slept = [];
    const { fetchFn, calls } = fakeFetch([
        { status: 429 }, { status: 429 }, { status: 429 }, { status: 429 }, { status: 429 },
        { status: 200, body: { data: { clan_id: 1 } } },
    ]);
    const api = new KrunkerApi({ fetchFn, sleep: async ms => { slept.push(ms); }, spacingMs: 200 });
    assert.deepEqual(await api.getClan("cute"), { clan_id: 1 });
    assert.equal(calls.length, 6);
    const waits = slept.filter(ms => ms >= 5000);
    assert.deepEqual(waits, [5000, 10000, 20000, 40000, 60000]);
    assert.equal(api.spacingMs, 2000, "pacing is capped");
});

test("a 429 that never clears throws KrunkerApiError with status 429", async() => {
    const { fetchFn } = fakeFetch(Array.from({ length: 6 }, () => ({ status: 429 })));
    const api = new KrunkerApi({ fetchFn, sleep: noSleep });
    await assert.rejects(() => api.getClan("cute"), err => err instanceof KrunkerApiError && err.status === 429);
});

test("getTurfPlayers passes the day as query", async() => {
    const { fetchFn, calls } = fakeFetch([{ status: 200, body: { data: [] } }]);
    const api = new KrunkerApi({ fetchFn, sleep: noSleep });
    assert.deepEqual(await api.getTurfPlayers(561461, 207), []);
    assert.equal(calls[0], `${GAPI}/territorial-wars/clan/561461/players?day=207`);
});

test("turf status and clan standing read the turf endpoints", async() => {
    const { fetchFn, calls } = fakeFetch([
        { status: 200, body: { data: [{ map_id: 0 }] } },
        { status: 200, body: { data: { clan_id: 561461, maps: [] } } },
    ]);
    const api = new KrunkerApi({ fetchFn, sleep: noSleep });
    assert.deepEqual(await api.getTurfStatus(), [{ map_id: 0 }]);
    assert.deepEqual(await api.getTurfClan(561461), { clan_id: 561461, maps: [] });
    assert.deepEqual(calls, [`${GAPI}/territorial-wars/status`, `${GAPI}/territorial-wars/clan/561461`]);
});

test("developer endpoints send the key and stay silent without one", async() => {
    const none = fakeFetch([]);
    const keyless = new KrunkerApi({ fetchFn: none.fetchFn, sleep: noSleep });
    assert.equal(await keyless.getDevProfile("NulPing"), null);
    assert.deepEqual(await keyless.getRankedMatches("NulPing"), []);
    assert.equal(none.calls.length, 0, "no request without a key");

    const { fetchFn, calls, inits } = fakeFetch([
        { status: 200, body: { player_id: 1, hacker_tagged: false } },
        { status: 200, body: { page: 1, per_page: 10, matches: null } },
        { status: 404, body: "Not Found" },
    ]);
    const api = new KrunkerApi({ fetchFn, sleep: noSleep, apiKey: "secret" });
    assert.deepEqual(await api.getDevProfile("NulPing"), { player_id: 1, hacker_tagged: false });
    assert.deepEqual(await api.getRankedMatches("NulPing"), []);
    assert.equal(await api.getDevProfile("nobody"), null);
    assert.equal(calls[0], `${GAPI}/api/player/NulPing`);
    assert.equal(calls[1], `${GAPI}/api/player/NulPing/matches`);
    assert.equal(inits[0].headers["X-Developer-API-Key"], "secret");
});

test("concurrent calls are spaced apart", async() => {
    const sleeps = [];
    const { fetchFn } = fakeFetch([{ status: 200, body: { data: { clan_id: 1 } } }, { status: 200, body: { data: { clan_id: 2 } } }]);
    const client = new KrunkerApi({ fetchFn, sleep: async ms => { sleeps.push(ms); }, spacingMs: 200 });
    await Promise.all([client.getClan("a"), client.getClan("b")]);
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] > 0 && sleeps[0] <= 200);
});

test("proxyUrl routes requests through a proxy dispatcher", async() => {
    const direct = fakeFetch([{ status: 200, body: { data: {} } }]);
    await new KrunkerApi({ fetchFn: direct.fetchFn, sleep: noSleep }).getClan("x");
    assert.equal(direct.inits[0].dispatcher, undefined);

    const proxied = fakeFetch([{ status: 200, body: { data: {} } }]);
    await new KrunkerApi({ fetchFn: proxied.fetchFn, sleep: noSleep, proxyUrl: "http://proxy.example:3128" }).getClan("x");
    assert.ok(proxied.inits[0].dispatcher, "dispatcher set when proxyUrl is given");
    assert.equal(proxied.inits[0].dispatcher.constructor.name, "ProxyAgent");
});

/**
 * Minimal SOCKS5 server (no auth, CONNECT only) that records the destinations it was asked for
 *
 * @return {Promise<{ port: number, seen: string[], close: () => void }>}
 */
const startSocks5 = async function(){
    /** @type {string[]} */
    const seen = [];
    const server = net.createServer(client => {
        client.once("data", greeting => {
            if (greeting[0] !== 5) return client.destroy();
            client.write(Buffer.from([5, 0]));
            client.once("data", req => {
                if (req[0] !== 5 || req[1] !== 1) return client.destroy();
                let host;
                let offset;
                if (req[3] === 1){
                    host = [...req.subarray(4, 8)].join(".");
                    offset = 8;
                }
                else if (req[3] === 3){
                    const len = req[4];
                    host = req.subarray(5, 5 + len).toString();
                    offset = 5 + len;
                }
                else return client.destroy();
                const port = req.readUInt16BE(offset);
                seen.push(`${host}:${port}`);
                const upstream = net.connect(port, host, () => {
                    client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                    upstream.pipe(client);
                    client.pipe(upstream);
                });
                upstream.on("error", () => client.destroy());
                return undefined;
            });
            return undefined;
        });
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    return { port: /** @type {net.AddressInfo} */ (server.address()).port, seen, close: () => server.close() };
};

test("createDispatcher picks the agent by scheme", () => {
    assert.equal(createDispatcher(""), undefined);
    assert.equal(createDispatcher("http://proxy.example:3128")?.constructor.name, "ProxyAgent");
    assert.equal(createDispatcher("socks5://127.0.0.1:40000")?.constructor.name, "Agent");
    assert.throws(() => createDispatcher("ftp://nope"), /proxy/i);
});

test("a socks5 proxy url tunnels the request through the proxy", async() => {
    const target = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: { path: req.url } }));
    });
    await new Promise(r => target.listen(0, "127.0.0.1", r));
    const targetPort = /** @type {net.AddressInfo} */ (target.address()).port;
    const socks = await startSocks5();

    const dispatcher = createDispatcher(`socks5://127.0.0.1:${socks.port}`);
    const res = await fetch(`http://127.0.0.1:${targetPort}/players/x`, { dispatcher });
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(body, { data: { path: "/players/x" } });
    assert.deepEqual(socks.seen, [`127.0.0.1:${targetPort}`]);

    await dispatcher.close();
    socks.close();
    target.close();
});

