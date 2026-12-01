export default {
    discord: {
        bot_token: "",
        bot_owner_ids: [],
        total_shards: /** @type {number | "auto" | undefined} */ (1),
        // Krunker developer API key, optional: adds the hacker flag and the last ranked match to evaluations
        frvr_token: "",
    },
    ids: {
        general_channel: "",
        bot_channel: "",
        log_channel: "",
        verified_role: "",
        clan: {
            recruit: "",
            soldier: "",
            captain: "",
            applications_role: "",
            applications_role_review: "",
            applications_channel: "",
            clan_category: "",
            clan_general: "",
            turf_role: "",
        },
    },
    clan: {
        main_server: "",
        clans: [
            // { discord: "", id: 0, name: "", target_size: 100 },
        ],
        sync_enabled: false,
        api_proxy: "",
        target_size: 100,
        cooldown_days: 7,
        join_reminder_days: 3,
        join_expire_days: 14,
        // turf reminders in ids.clan.clan_general: silent until quiet_until_hour_utc, then bundled alerts on changes and status reports at report_hours_utc
        turf: {
            check_minutes: 30,
            quiet_until_hour_utc: 16,
            report_hours_utc: [18, 22],
            hold_position: 2,
            close_margin: 150,
            give_up_deficit: 1000,
            max_pings_per_day: 3,
        },
        // turf decides: no turf games in 14 days is a kick (officers from protect.rank are held at watch)
        review: {
            weights: { level: 0.5, nukes: 0.75, kdr: 0.5, kpg: 0.25, turf: 3.0, turfDays: 1.5, s7: 0.5, delta: 0.5 },
            penalties: { unlinked: 0.3 },
            roleBonus: { 0: 0, 1: 0.3, 2: 0.6, 3: 0.6 },
            protect: { rank: 2 },
            thresholds: { kick: 2.0, watch: 3.5 },
            applicant: { paper_accept: 1.0, paper_borderline: 0.75 },
            grace_days: 7,
        },
    },
    ai_included_channels: [
        "",
    ],
};
