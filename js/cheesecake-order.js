/* ==========================================
   CHEESECAKE ORDERING (shared, pure)
   ==========================================

   Single source of truth for the Cheesecakes menu section:

     - grouping the cheesecake menu_items rows into flavors, each with
       a mini and/or full-size variant (menu_items.flavor +
       menu_items.size_variant -- never by parsing names);
     - the advance-notice rule for items that carry
       menu_items.advance_notice_days (full-size cheesecakes: 7), and
       the on-the-fly charge tiers that apply when an order needs one
       sooner.

   The tiers here MUST match public.rush_fee_key() in
   supabase/migrations/20261226120000_cheesecakes.sql -- the server is
   the real authority (submit_order adds the charge itself and rejects
   a pickup that is too soon); this module only lets the menu and
   checkout show the customer the same answer before they submit.

   No DOM or Supabase dependency -- runs as a browser <script>
   (window.CheesecakeOrder) or under Node (tests).
   ========================================== */

(function (root, factory) {
    if (typeof module === "object" && module.exports) {
        module.exports = factory();
    } else {
        root.CheesecakeOrder = factory();
    }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";

    const CATEGORY = "cheesecake";
    const SIZES = ["mini", "full"];

    // On-the-fly charge tiers for an order containing an item that
    // needs advance notice, by whole days between today (Berlin) and
    // the pickup date. One charge per ORDER, not per item.
    const RUSH_TIERS = [
        { key: "rush_4_6", minDays: 4, maxDays: 6 },
        { key: "rush_2_3", minDays: 2, maxDays: 3 }
    ];
    const MIN_RUSH_DAYS = 2;

    function toNumber(value, fallback) {
        const n = Number(value);
        return Number.isFinite(n) ? n : (fallback === undefined ? 0 : fallback);
    }

    /** "YYYY-MM-DD" for the given instant in Europe/Berlin -- the same
     *  wall clock the server's compute_weekly_pickup() uses. */
    function todayInBerlin(now) {
        const date = now instanceof Date ? now : new Date();
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Europe/Berlin",
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
        }).formatToParts(date);
        const get = type => parts.find(p => p.type === type).value;
        return `${get("year")}-${get("month")}-${get("day")}`;
    }

    /** Whole calendar days from `fromDate` to `toDate` (both
     *  "YYYY-MM-DD"); null when either is missing or malformed. */
    function daysBetween(fromDate, toDate) {
        const re = /^(\d{4})-(\d{2})-(\d{2})$/;
        const a = re.exec(String(fromDate || ""));
        const b = re.exec(String(toDate || ""));
        if (!a || !b) return null;
        const utcA = Date.UTC(+a[1], +a[2] - 1, +a[3]);
        const utcB = Date.UTC(+b[1], +b[2] - 1, +b[3]);
        return Math.round((utcB - utcA) / 86400000);
    }

    /**
     * Mirrors public.rush_fee_key(): null = no charge needed (no item
     * needs notice, or the pickup is far enough out); "rush_4_6" /
     * "rush_2_3" = that charge applies; "too_soon" = not orderable for
     * that date at all.
     */
    function rushFeeKey(daysUntil, noticeDays) {
        if (noticeDays === null || noticeDays === undefined) return null;
        if (daysUntil === null || daysUntil === undefined) return null;
        if (daysUntil >= noticeDays) return null;
        for (const tier of RUSH_TIERS) {
            if (daysUntil >= tier.minDays && daysUntil <= tier.maxDays) return tier.key;
        }
        return daysUntil < MIN_RUSH_DAYS ? "too_soon" : null;
    }

    /** The largest advance_notice_days among the cart's standard lines
     *  (null when nothing in the cart needs notice). */
    function getCartNoticeDays(cartLines, menuItems) {
        const byId = new Map((menuItems || []).map(m => [String(m.id), m]));
        let max = null;
        (cartLines || []).forEach(line => {
            if (!line || line.type === "builder") return;
            const item = byId.get(String(line.id));
            const days = item ? item.advance_notice_days : null;
            if (days !== null && days !== undefined && toNumber(line.quantity, 0) > 0) {
                max = max === null ? toNumber(days) : Math.max(max, toNumber(days));
            }
        });
        return max;
    }

    /** The hidden fee menu item for a charge key, if it's on the menu. */
    function getFeeItem(menuItems, feeKey) {
        if (!feeKey) return null;
        return (menuItems || []).find(m => m.system_fee === feeKey) || null;
    }

    /**
     * Everything checkout needs to show and enforce for one cart and
     * pickup date: { status: "none"|"ok"|"rush"|"too_soon"|"unknown",
     * noticeDays, daysUntil, feeKey, feeItem, fee }.
     */
    function evaluateNotice(cartLines, menuItems, pickupDate, today) {
        const noticeDays = getCartNoticeDays(cartLines, menuItems);
        if (noticeDays === null) {
            return { status: "none", noticeDays, daysUntil: null, feeKey: null, feeItem: null, fee: 0 };
        }
        const daysUntil = daysBetween(today, pickupDate);
        if (daysUntil === null) {
            return { status: "unknown", noticeDays, daysUntil, feeKey: null, feeItem: null, fee: 0 };
        }
        const feeKey = rushFeeKey(daysUntil, noticeDays);
        if (feeKey === "too_soon") {
            return { status: "too_soon", noticeDays, daysUntil, feeKey, feeItem: null, fee: 0 };
        }
        if (!feeKey) {
            return { status: "ok", noticeDays, daysUntil, feeKey: null, feeItem: null, fee: 0 };
        }
        const feeItem = getFeeItem(menuItems, feeKey);
        return {
            status: "rush",
            noticeDays,
            daysUntil,
            feeKey,
            feeItem,
            fee: feeItem ? toNumber(feeItem.price, 0) : 0
        };
    }

    /**
     * Groups the cheesecake category's menu_items into flavors, in
     * sort_order (then name) order of each flavor's first variant:
     *   [{ flavor, subtitle, description, sortOrder, mini, full }]
     * plus the price of each size ({ mini: 12, full: 55 } -- the lowest
     * price among that size's variants, for the size cards).
     */
    function groupCheesecakes(menuItems) {
        const items = (menuItems || []).filter(m =>
            m && m.category === CATEGORY && m.product_type === "standard" &&
            m.flavor && SIZES.includes(m.size_variant)
        );

        const byFlavor = new Map();
        items.forEach(item => {
            const key = String(item.flavor).trim();
            if (!byFlavor.has(key)) {
                byFlavor.set(key, {
                    flavor: key,
                    subtitle: "",
                    description: "",
                    sortOrder: toNumber(item.sort_order, 0),
                    mini: null,
                    full: null
                });
            }
            const entry = byFlavor.get(key);
            entry[item.size_variant] = item;
            entry.sortOrder = Math.min(entry.sortOrder, toNumber(item.sort_order, 0));
        });

        const flavors = Array.from(byFlavor.values()).map(entry => {
            // The full-size row's copy wins; a mini-only flavor uses its own.
            const source = entry.full || entry.mini;
            entry.subtitle = source.subtitle || "";
            entry.description = source.description || "";
            return entry;
        }).sort((a, b) => (a.sortOrder - b.sortOrder) || a.flavor.localeCompare(b.flavor));

        const prices = {};
        SIZES.forEach(size => {
            const sizePrices = flavors
                .map(f => f[size])
                .filter(Boolean)
                .map(item => toNumber(item.price, NaN))
                .filter(Number.isFinite);
            prices[size] = sizePrices.length ? Math.min(...sizePrices) : null;
        });

        return { flavors, prices };
    }

    return {
        CATEGORY,
        SIZES,
        RUSH_TIERS,
        MIN_RUSH_DAYS,
        todayInBerlin,
        daysBetween,
        rushFeeKey,
        getCartNoticeDays,
        getFeeItem,
        evaluateNotice,
        groupCheesecakes
    };
});
