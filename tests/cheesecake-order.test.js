/* Cheesecakes: grouping, advance notice / on-the-fly charge rule, and
   the migration that enforces it server-side. Run: node --test tests/ */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const C = require("../js/cheesecake-order.js");

const root = path.join(__dirname, "..");
const read = rel => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");

const fee46 = { id: "f1", category: "fee", product_type: "standard", system_fee: "rush_4_6", price: 5, name: "On-the-fly charge, pickup in 4–6 days" };
const fee23 = { id: "f2", category: "fee", product_type: "standard", system_fee: "rush_2_3", price: 10, name: "On-the-fly charge, pickup in 2–3 days" };
const item = (id, flavor, size, price, sort, extra) => Object.assign({
    id, flavor, size_variant: size, price, sort_order: sort,
    category: "cheesecake", product_type: "standard",
    advance_notice_days: size === "full" ? 7 : null,
    description: flavor + " desc", subtitle: flavor + " layers"
}, extra || {});
const menu = [
    item("p-full", "Salted Caramel Pretzel", "full", 55, 1),
    item("p-mini", "Salted Caramel Pretzel", "mini", 12, 1),
    item("o-full", "Oreo", "full", 55, 5),
    item("o-mini", "Oreo", "mini", 12, 5),
    item("s-mini", "S'mores", "mini", 12, 3),
    { id: "cookie", category: "cookie", product_type: "standard", price: 3 },
    fee46, fee23
];

test("1. groups flavors by flavor + size_variant, in sort_order", () => {
    const { flavors, prices } = C.groupCheesecakes(menu);
    assert.deepEqual(flavors.map(f => f.flavor), ["Salted Caramel Pretzel", "S'mores", "Oreo"]);
    assert.equal(flavors[0].full.id, "p-full");
    assert.equal(flavors[0].mini.id, "p-mini");
    assert.equal(flavors[1].full, null);
    assert.equal(flavors[1].description, "S'mores desc");
    assert.deepEqual(prices, { mini: 12, full: 55 });
});

test("2. non-cheesecake, builder and fee rows are never grouped", () => {
    const { flavors } = C.groupCheesecakes(menu);
    const ids = flavors.flatMap(f => [f.mini, f.full]).filter(Boolean).map(i => i.id);
    assert.ok(!ids.includes("cookie") && !ids.includes("f1") && !ids.includes("f2"));
});

test("3. rush tiers: 7+ none, 4-6 rush_4_6, 2-3 rush_2_3, under 2 too_soon", () => {
    const expected = { 0: "too_soon", 1: "too_soon", 2: "rush_2_3", 3: "rush_2_3", 4: "rush_4_6", 5: "rush_4_6", 6: "rush_4_6", 7: null, 10: null, "-1": "too_soon" };
    Object.entries(expected).forEach(([days, key]) => {
        assert.equal(C.rushFeeKey(Number(days), 7), key, "days " + days);
    });
    assert.equal(C.rushFeeKey(1, null), null);
});

test("4. minis never trigger notice or a charge", () => {
    const cart = [{ type: "standard", id: "p-mini", quantity: 4 }, { type: "standard", id: "cookie", quantity: 2 }];
    const info = C.evaluateNotice(cart, menu, "2027-01-02", "2027-01-01");
    assert.equal(info.status, "none");
    assert.equal(info.fee, 0);
});

test("5. one charge per ORDER, however many full-size cheesecakes", () => {
    const cart = [{ type: "standard", id: "p-full", quantity: 3 }, { type: "standard", id: "o-full", quantity: 2 }];
    const four = C.evaluateNotice(cart, menu, "2027-01-05", "2027-01-01");
    assert.equal(four.status, "rush");
    assert.equal(four.fee, 5);
    const three = C.evaluateNotice(cart, menu, "2027-01-04", "2027-01-01");
    assert.equal(three.fee, 10);
    assert.equal(C.evaluateNotice(cart, menu, "2027-01-08", "2027-01-01").status, "ok");
    assert.equal(C.evaluateNotice(cart, menu, "2027-01-02", "2027-01-01").status, "too_soon");
    assert.equal(C.evaluateNotice(cart, menu, null, "2027-01-01").status, "unknown");
});

test("6. daysBetween counts calendar days across months/DST", () => {
    assert.equal(C.daysBetween("2027-03-26", "2027-04-02"), 7);
    assert.equal(C.daysBetween("2026-12-30", "2027-01-02"), 3);
    assert.equal(C.daysBetween("bad", "2027-01-02"), null);
});

test("7. todayInBerlin uses the Berlin calendar date", () => {
    // 23:30 UTC on Dec 31 is already Jan 1 in Berlin (UTC+1).
    assert.equal(C.todayInBerlin(new Date("2026-12-31T23:30:00Z")), "2027-01-01");
});

const migration = read("supabase/migrations/20261226120000_cheesecakes.sql");

test("8. migration is atomic, has a rollback, keeps submit_order's signature", () => {
    assert.match(migration, /\nbegin;\n/);
    assert.match(migration, /\ncommit;\n/);
    assert.ok(fs.existsSync(path.join(root, "supabase/rollbacks/20261226120000_cheesecakes_rollback.sql")));
    const sig = /create or replace function public\.submit_order\(\s*p_customer_name text,\s*p_customer_email text,\s*p_customer_phone text,\s*p_order_type text,\s*p_event_date date,\s*p_notes text,\s*p_subtotal numeric,\s*p_items jsonb,\s*p_preferred_contact text default 'email'\s*\)/;
    assert.match(migration, sig);
});

test("9. server tiers match the client tiers", () => {
    assert.match(migration, /p_days_until >= p_notice_days then null/);
    assert.match(migration, /p_days_until between 4 and 6 then 'rush_4_6'/);
    assert.match(migration, /p_days_until between 2 and 3 then 'rush_2_3'/);
    assert.match(migration, /p_days_until < 2 then 'too_soon'/);
});

test("10. customers can't send a charge line; the server adds it once per order", () => {
    assert.match(migration, /and m\.system_fee is null/);
    assert.match(migration, /'quantity', 1,\n\s*'price_at_purchase', v_fee_item\.price/);
    assert.match(migration, /v_computed_subtotal := v_computed_subtotal \+ v_fee_item\.price/);
    assert.match(migration, /now\(\) at time zone 'Europe\/Berlin'/);
});

test("11. seeds 5 flavors x 2 sizes linked to recipes, full size needs 7 days", () => {
    ["Salted Caramel Pretzel", "Strawberry Shortcake", "S''mores", "Reese''s", "Oreo"].forEach(f => {
        assert.ok(migration.includes("('" + f + "', "), f);
    });
    assert.match(migration, /'full', 7, f\.full_recipe/);
    assert.match(migration, /'mini', null::integer, f\.mini_recipe/);
    assert.match(migration, /55\.00::numeric/);
    assert.match(migration, /12\.00::numeric/);
});

test("12. flavor names on the menu have no parentheses", () => {
    const flavorNames = [...migration.matchAll(/^\s*\('([^']*(?:''[^']*)*)', '[^']*·/gm)].map(m => m[1]);
    assert.equal(flavorNames.length, 5);
    flavorNames.forEach(n => assert.ok(!/[()]/.test(n), n));
});

test("13. menu page loads the cheesecake scripts before menu.js", () => {
    const html = read("menu.html");
    const order = ["js/cheesecake-order.js", "js/cart.js", "js/cheesecake-menu.js", "js/menu.js"].map(s => html.indexOf(s));
    order.forEach(i => assert.ok(i > 0));
    assert.ok(order[0] < order[1] && order[1] < order[2] && order[2] < order[3]);
});

test("14. migration widens the category check, keeping the original four", () => {
    assert.match(migration, /drop constraint if exists menu_items_category_check/);
    const m = migration.match(/add constraint menu_items_category_check\s+check \(([^;]+)\);/);
    assert.ok(m);
    ["bread", "cookie", "dessert", "seasonal", "cheesecake", "fee"].forEach(c => assert.ok(m[1].includes("'" + c + "'::text"), c));
    const cut = migration.indexOf("menu_items_category_check");
    assert.ok(cut < migration.indexOf("insert into public.menu_items"), "check widened before the seeds");
});

test("15. charge rows are unavailable (out of every menu list and email) but readable by visitors", () => {
    assert.match(migration, /'fee', 'standard', false, 1, false, false, v\.sort_order, v\.system_fee/);
    assert.match(migration, /for select to anon\s+using \(system_fee is not null\)/);
    // submit_order finds the charge row regardless of availability
    assert.match(migration, /where m\.system_fee = v_fee_key\n\s*limit 1;/);
    assert.match(read("js/menu.js"), /\.not\("system_fee", "is", null\)/);
    assert.match(read("js/menu.js"), /menuItems = menuItems\.concat\(await loadSystemFeeRows\(\)\);/);
    assert.ok(read("js/cart.js").includes("cartMenuItems = data.concat(cartMenuItems.filter(m => m && m.system_fee));"));
});

test("16. rollback removes the visitor rule and restores the four-category check", () => {
    const rb = read("supabase/rollbacks/20261226120000_cheesecakes_rollback.sql");
    assert.match(rb, /drop policy if exists "Public can view system fee rows"/);
    assert.match(rb, /'seasonal'::text\]\)\) not valid;/);
});

test("17. production plan skips charge lines", () => {
    assert.match(read("js/admin-production.js"), /if \(chargeItem && chargeItem\.system_fee\) return;/);
});
