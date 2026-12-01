import tls from "node:tls";
import { Agent, ProxyAgent } from "undici";
import { SocksClient } from "socks";
import { Krunker, isNotFound, turfDay as krapioTurfDay, TURF_EPOCH_UTC as KRAPIO_TURF_EPOCH_UTC } from "krapio";
import { config } from "../../../config/config.js";

// ========================= //
// = Copyright (c) NullDev = //
// ========================= //

export const TURF_EPOCH_UTC = KRAPIO_TURF_EPOCH_UTC;
const USER_AGENT = "cute-bot";

const RETRY_STATUSES = new Set([408, 500, 502, 503, 504, 522, 524]);

/**
 * undici Agent whose connections are opened through a SOCKS4/5 proxy
 *
 * @param {URL} proxy
 * @return {Agent}
 */
const socksAgent = function(proxy){
    const options = {
        host: proxy.hostname,
        port: Number(proxy.port) || 1080,
        type: /** @type {4 | 5} */ (proxy.protocol.startsWith("socks4") ? 4 : 5),
        userId: proxy.username ? decodeURIComponent(proxy.username) : undefined,
        password: proxy.password ? decodeURIComponent(proxy.password) : undefined,
    };
    return new Agent({
        connect(opts, callback){
            const destination = { host: String(opts.hostname), port: Number(opts.port) || (opts.protocol === "https:" ? 443 : 80) };
            SocksClient.createConnection({ proxy: options, command: "connect", destination })
                .then(({ socket }) => {
                    if (opts.protocol !== "https:"){
                        callback(null, socket);
                        return;
                    }
                    const secure = tls.connect({ socket, servername: String(opts.servername || opts.hostname), ALPNProtocols: ["http/1.1"] });
                    secure.once("secureConnect", () => callback(null, secure));
                    secure.once("error", err => callback(err, null));
                })
                .catch(err => callback(err, null));
        },
    });
};

/**
 * Dispatcher for an optional proxy URL: http(s) proxies use a CONNECT tunnel, socks4/socks5 a SOCKS tunnel
 *
 * @param {string} proxyUrl empty for a direct connection
 * @return {import("undici").Dispatcher | undefined}
 */
export const createDispatcher = function(proxyUrl){
    if (!proxyUrl) return undefined;
    const proxy = new URL(proxyUrl);
    if (proxy.protocol === "http:" || proxy.protocol === "https:") return new ProxyAgent(proxyUrl);
    if (/^socks(4a?|5h?):$/.test(proxy.protocol)) return socksAgent(proxy);
    throw new Error(`Unsupported proxy scheme "${proxy.protocol}" in clan.api_proxy (use http, https, socks4 or socks5)`);
};
const MAX_ATTEMPTS = 4;
const BACKOFF_MS = 300;
const RATE_LIMIT_PAUSE_MS = 5000;
const RATE_LIMIT_MAX_WAIT_MS = 60000;
const RATE_LIMIT_MAX_WAITS = 5;
const MAX_SPACING_MS = 2000;
const ATTEMPT_TIMEOUT_MS = 20000;

/**
 * Whole UTC days since the turf season epoch
 *
 * @param {Date} [date=new Date()]
 * @return {number}
 */
export const turfDay = function(date = new Date()){
    return krapioTurfDay(date);
};

/**
 * In-game level from total score
 *
 * @param {number} score
 * @return {number}
 */
export const levelFromScore = function(score){
    return Math.floor(0.03 * Math.sqrt(Math.max(0, Number(score) || 0)));
};

/**
 * Error thrown when the Krunker API does not answer with a usable status after every retry
 *
 * @class KrunkerApiError
 * @extends {Error}
 */
export class KrunkerApiError extends Error {
    /**
     * @param {string} message
     * @param {number} status
     */
    constructor(message, status){
        super(message);
        this.name = "KrunkerApiError";
        this.status = status;
    }
}

/**
 * The Krunker reads the bot needs, on top of krapio.
 * krapio builds the requests and types the replies; this class adds what a nightly run of a few hundred calls needs:
 * spacing between calls, patient retries, waiting out rate limits and the optional proxy.
 *
 * @class KrunkerApi
 */
export class KrunkerApi {
    /**
     * @param {{ fetchFn?: typeof fetch, sleep?: (ms: number) => Promise<void>, spacingMs?: number, proxyUrl?: string, apiKey?: string }} [options]
     *   proxyUrl: optional http(s) or socks proxy for every request, for hosts whose own IP is blocked by Krunker's edge
     *   apiKey: Krunker developer API key, only needed for the developer endpoints (getDevProfile, getRankedMatches)
     */
    constructor({ fetchFn = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), spacingMs = 200, proxyUrl = "", apiKey = "" } = {}){
        this.fetchFn = fetchFn;
        this.sleep = sleep;
        this.spacingMs = spacingMs;
        this.lastCall = 0;
        this.dispatcher = createDispatcher(proxyUrl);
        this.hasDevKey = !!apiKey;
        // retries live in #fetch below, so krapio sends every request exactly once
        this.krunker = new Krunker({
            apiKey: apiKey || undefined,
            userAgent: USER_AGENT,
            retries: 0,
            fetch: (input, init) => this.#fetch(input, init),
        });
    }

    #queue = Promise.resolve();

    /**
     * Wait so that calls, even concurrent ones, are at least spacingMs apart
     *
     * @return {Promise<void>}
     */
    #space(){
        const turn = this.#queue.then(async() => {
            const wait = this.lastCall + this.spacingMs - Date.now();
            if (wait > 0) await this.sleep(wait);
            this.lastCall = Date.now();
        });
        this.#queue = turn.catch(() => {});
        return turn;
    }

    /**
     * The fetch krapio sends through: spaced, retried on network errors and 5xx, patient with 429
     *
     * @param {string} url
     * @param {RequestInit} [init]
     * @return {Promise<Response>}
     */
    async #fetch(url, init = {}){
        let lastStatus = 0;
        let rateLimitWaits = 0;
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++){
            await this.#space();
            let res;
            try {
                // krapio's own timeout signal would span every retry and rate-limit wait, so each attempt gets a fresh one
                res = await this.fetchFn(url, /** @type {any} */ ({ ...init, signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS), dispatcher: this.dispatcher }));
            }
            catch {
                lastStatus = 0;
                await this.sleep(BACKOFF_MS * (2 ** attempt));
                continue;
            }
            lastStatus = res.status;
            if (res.status === 429){
                if (rateLimitWaits >= RATE_LIMIT_MAX_WAITS) break;
                const retryAfter = Number(res.headers?.get?.("retry-after")) * 1000;
                const wait = Math.min(retryAfter > 0 ? retryAfter : RATE_LIMIT_PAUSE_MS * (2 ** rateLimitWaits), RATE_LIMIT_MAX_WAIT_MS);
                rateLimitWaits++;
                this.spacingMs = Math.min(this.spacingMs * 2, MAX_SPACING_MS);
                await this.sleep(wait);
                attempt--;
                continue;
            }
            if (RETRY_STATUSES.has(res.status)){
                await this.sleep(BACKOFF_MS * (2 ** attempt));
                continue;
            }
            return res;
        }
        throw new KrunkerApiError(`Krunker API ${url} failed after ${MAX_ATTEMPTS} attempts and ${rateLimitWaits} rate-limit waits (last status ${lastStatus})`, lastStatus);
    }

    /**
     * Run a krapio call; a 404 becomes null, and the retry error of #fetch surfaces as itself instead of krapio's network error
     *
     * @template T
     * @param {() => Promise<T>} call
     * @return {Promise<T | null>}
     */
    async #read(call){
        try {
            return (await call()) ?? null;
        }
        catch (e){
            if (isNotFound(e)) return null;
            const cause = /** @type {any} */ (e)?.cause;
            if (cause instanceof KrunkerApiError) throw cause;
            throw e;
        }
    }

    /**
     * Public clan profile with its roster
     *
     * @param {string} name
     * @return {Promise<import("krapio").ClanPublicProfile | null>}
     */
    getClan(name){
        return this.#read(() => this.krunker.game.clans.byName(name));
    }

    /**
     * Player profile, case-insensitive name
     *
     * @param {string} name
     * @return {Promise<import("krapio").PlayerSocialProfile | null>}
     */
    getPlayer(name){
        return this.#read(() => this.krunker.game.players.get(name));
    }

    /**
     * Player name search
     *
     * @param {string} query
     * @param {number} [limit=5]
     * @return {Promise<import("krapio").PlayerSearchResult[]>}
     */
    async searchPlayers(query, limit = 5){
        return (await this.#read(() => this.krunker.game.players.search(query, limit))) ?? [];
    }

    /**
     * Turf rows of a clan for one day, all maps summed
     *
     * @param {number} clanId
     * @param {number} day
     * @return {Promise<import("krapio").TurfPlayerRow[]>}
     */
    async getTurfPlayers(clanId, day){
        return (await this.#read(() => this.krunker.game.turf.clanPlayers(clanId, { day }))) ?? [];
    }

    /**
     * Season turf payouts of a clan
     *
     * @param {number} clanId
     * @return {Promise<import("krapio").TurfPayouts>}
     */
    async getTurfPayouts(clanId){
        return (await this.#read(() => this.krunker.game.turf.clanPayouts(clanId))) ?? { payouts: [], total: 0 };
    }

    /**
     * Turf profile of a player, resolves an id to the current name
     *
     * @param {number} playerId
     * @return {Promise<import("krapio").TurfPlayer | null>}
     */
    getTurfPlayer(playerId){
        return this.#read(() => this.krunker.game.turf.player(playerId));
    }

    /**
     * Turf rows of a player for every day and map of the season, whichever clan they played for
     *
     * @param {number} playerId
     * @return {Promise<import("krapio").TurfContribution[]>}
     */
    async getTurfContributions(playerId){
        return (await this.#read(() => this.krunker.game.turf.playerContributions(playerId))) ?? [];
    }

    /**
     * Every turf map with its owner and top 5 clans
     *
     * @return {Promise<import("krapio").TurfStatus[]>}
     */
    async getTurfStatus(){
        return (await this.#read(() => this.krunker.game.turf.status())) ?? [];
    }

    /**
     * Today's turf standing of one clan per map
     *
     * @param {number} clanId
     * @return {Promise<import("krapio").TurfClan | null>}
     */
    getTurfClan(clanId){
        return this.#read(() => this.krunker.game.turf.clan(clanId));
    }

    /**
     * Developer API profile (hacker flag, ranked per region). Null without a developer key or for an unknown player.
     *
     * @param {string} name
     * @return {Promise<import("krapio").PlayerProfile | null>}
     */
    async getDevProfile(name){
        if (!this.hasDevKey) return null;
        return await this.#read(() => this.krunker.player.profile(name));
    }

    /**
     * Latest ranked matches of a player, newest first (10 per page). Empty without a developer key.
     *
     * @param {string} name
     * @return {Promise<import("krapio").PlayerMatches["matches"]>}
     */
    async getRankedMatches(name){
        if (!this.hasDevKey) return [];
        return (await this.#read(() => this.krunker.player.matches(name)))?.matches ?? [];
    }
}

export const api = new KrunkerApi({ proxyUrl: config.clan?.api_proxy || "", apiKey: config.discord?.frvr_token || "" });
