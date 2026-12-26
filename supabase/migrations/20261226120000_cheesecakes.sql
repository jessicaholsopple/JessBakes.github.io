-- ============================================================
-- Cheesecakes: a new menu category with a mini and a full-size
-- variant of each flavor, plus the advance-notice rule for full-size
-- cheesecakes and its on-the-fly charge.
--
-- 1. menu_items gains five nullable columns (no existing row changes):
--      flavor               -- groups a flavor's size variants
--      subtitle             -- short layer line shown under the name
--      size_variant         -- 'mini' | 'full'
--      advance_notice_days  -- pickup must be at least this many days out
--      system_fee           -- marks a hidden, server-added charge row
--    and the category check gains 'cheesecake' and 'fee'.
-- 2. rush_fee_key(days_until, notice_days) -- the one rule for which
--    charge applies (mirrored client-side in js/cheesecake-order.js):
--      days_until >= notice_days -> null (no charge)
--      4-6 days                  -> 'rush_4_6'  (EUR 5, one per order)
--      2-3 days                  -> 'rush_2_3'  (EUR 10, one per order)
--      under 2 days              -> 'too_soon'  (order refused)
-- 3. resolve_purchasable_standard_item() now excludes system_fee rows,
--    so a customer can never send (or remove) a charge line themselves.
-- 4. submit_order(): identical to 20261118110000 except for the
--    advance-notice block right before the order insert, which adds
--    the charge line server-side or refuses a too-soon pickup.
--    Signature UNCHANGED.
-- 5. Seeds the two charge rows (category 'fee', hidden from the public
--    menu) and the ten cheesecake menu items, each linked to its
--    recipe by name.
--
-- Additive and idempotent; rollback:
-- supabase/rollbacks/20261226120000_cheesecakes_rollback.sql
-- ============================================================
begin;

alter table public.menu_items
    add column if not exists flavor text,
    add column if not exists subtitle text,
    add column if not exists size_variant text,
    add column if not exists advance_notice_days integer,
    add column if not exists system_fee text;

do $$
begin
    if not exists (select 1 from pg_constraint where conname = 'menu_items_size_variant_check') then
        alter table public.menu_items
            add constraint menu_items_size_variant_check
            check (size_variant is null or size_variant in ('mini', 'full'));
    end if;
    if not exists (select 1 from pg_constraint where conname = 'menu_items_advance_notice_days_check') then
        alter table public.menu_items
            add constraint menu_items_advance_notice_days_check
            check (advance_notice_days is null or advance_notice_days between 1 and 60);
    end if;
end $$;

-- The table only allowed bread/cookie/dessert/seasonal; widen it for
-- the two new categories (every existing value stays allowed).
alter table public.menu_items drop constraint if exists menu_items_category_check;
alter table public.menu_items
    add constraint menu_items_category_check
    check (category = any (array['bread'::text, 'cookie'::text, 'dessert'::text, 'seasonal'::text, 'cheesecake'::text, 'fee'::text]));

-- Charge rows are stored available = false so every "available
-- products" list (public menu, weekly and reopening emails, stock and
-- favorites pages) leaves them out. The menu and checkout pages still
-- need their live prices, so visitors may read exactly those rows.
drop policy if exists "Public can view system fee rows" on public.menu_items;
create policy "Public can view system fee rows"
    on public.menu_items for select to anon
    using (system_fee is not null);

create unique index if not exists menu_items_system_fee_key
    on public.menu_items (system_fee)
    where system_fee is not null;

create or replace function public.rush_fee_key(p_days_until integer, p_notice_days integer)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_notice_days is null or p_days_until is null then null
    when p_days_until >= p_notice_days then null
    when p_days_until between 4 and 6 then 'rush_4_6'
    when p_days_until between 2 and 3 then 'rush_2_3'
    when p_days_until < 2 then 'too_soon'
    else null
  end
$$;

create or replace function public.resolve_purchasable_standard_item(p_menu_item_id uuid)
returns table (item_name text, item_price numeric)
language sql
stable
set search_path = public, pg_temp
as $$
  select m.name, m.price
  from public.menu_items m
  left join public.menu_item_stock ms on ms.menu_item_id = m.id
  where m.id = p_menu_item_id
    and m.product_type = 'standard'
    and m.available = true
    and m.system_fee is null
    and (ms.stock_mode is null or ms.stock_mode <> 'limited' or ms.available_count > 0)
$$;

revoke all on function public.resolve_purchasable_standard_item(uuid) from public;

create or replace function public.submit_order(
    p_customer_name text,
    p_customer_email text,
    p_customer_phone text,
    p_order_type text,
    p_event_date date,
    p_notes text,
    p_subtotal numeric,
    p_items jsonb,
    p_preferred_contact text default 'email'
) returns public.orders
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_order public.orders;
    v_item jsonb;
    v_selection jsonb;
    v_vacation_active boolean;
    v_weekly_pickup_date date;
    v_weekly_pickup_time time;
    v_builder_item record;
    v_quantity integer;
    v_selections jsonb;
    v_selected_total integer;
    v_resolved_name text;
    v_resolved_price numeric;
    v_line_total numeric;
    v_computed_subtotal numeric := 0;
    v_validated_items jsonb := '[]'::jsonb;

    -- Promotion-claim handling (phase 2).
    v_promo_claims jsonb := '[]'::jsonb;
    v_promo public.promotions;
    v_claimed_menu_item_id uuid;
    v_claimed_name text;
    v_promo_claim_counts jsonb := '{}'::jsonb;
    v_claims_so_far integer;
    v_new_redemption_count integer;
    v_customer_redemption_count integer;
    v_reward_quantity integer;

    -- Advance-notice / on-the-fly charge (cheesecakes).
    v_pickup_for_notice date;
    v_notice_days integer;
    v_days_until integer;
    v_fee_key text;
    v_fee_item record;
begin
    select exists(select 1 from public.vacation_periods where status = 'active') into v_vacation_active;
    if v_vacation_active then
        raise exception 'Ordering is currently paused for vacation.';
    end if;

    if p_order_type not in ('weekly', 'custom') then
        raise exception 'Invalid order_type: %', p_order_type;
    end if;

    if p_order_type = 'custom' and p_event_date is null then
        raise exception 'event_date is required for custom orders';
    end if;

    if coalesce(trim(p_customer_name), '') = '' then
        raise exception 'customer_name is required';
    end if;

    if coalesce(trim(p_customer_email), '') = '' or p_customer_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then
        raise exception 'A valid customer_email is required';
    end if;

    if coalesce(trim(p_customer_phone), '') = '' then
        raise exception 'customer_phone is required';
    end if;

    if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
        raise exception 'At least one item is required';
    end if;

    -- ---- Phase 1: validate and authoritatively re-price every PAID
    --      line. Promotion-claim lines are set aside into
    --      v_promo_claims -- their validity depends on the subtotal
    --      this loop is still accumulating, so they can't be checked
    --      yet. ----
    for v_item in select * from jsonb_array_elements(p_items)
    loop
        if v_item ? 'promotion_claim' and v_item->'promotion_claim' is not null and jsonb_typeof(v_item->'promotion_claim') = 'object' then
            v_promo_claims := v_promo_claims || jsonb_build_array(v_item);
            continue;
        end if;

        begin
            v_quantity := (v_item->>'quantity')::integer;
        exception when others then
            raise exception 'Invalid quantity for %', coalesce(v_item->>'item_name', 'an item');
        end;

        if v_quantity is null or v_quantity < 1 then
            raise exception 'Invalid quantity for %', coalesce(v_item->>'item_name', 'an item');
        end if;

        if coalesce(v_item->>'menu_item_id', '') <> '' then
            -- ---- Standard (single) item. ----
            select item_name, item_price into v_resolved_name, v_resolved_price
            from public.resolve_purchasable_standard_item((v_item->>'menu_item_id')::uuid);

            if not found then
                raise exception '% is no longer available. Please remove it from your cart and try again.', coalesce(v_item->>'item_name', 'An item in your cart');
            end if;

            v_line_total := v_resolved_price * v_quantity;

            v_validated_items := v_validated_items || jsonb_build_array(jsonb_build_object(
                'menu_item_id', v_item->>'menu_item_id',
                'item_name', v_resolved_name,
                'quantity', v_quantity,
                'price_at_purchase', v_resolved_price,
                'line_total', v_line_total,
                'builder_details', null
            ));
        else
            -- ---- Mix & Match builder box. ----
            if v_item->'builder_details' is null or coalesce(v_item->'builder_details'->>'builder_group', '') = '' then
                raise exception 'Invalid Mix & Match selection.';
            end if;

            v_selections := coalesce(v_item->'builder_details'->'selections', '[]'::jsonb);

            select coalesce(sum((s->>'quantity')::integer), 0) into v_selected_total
            from jsonb_array_elements(v_selections) s;

            if v_selected_total is null or v_selected_total <= 0 then
                raise exception 'Invalid Mix & Match selection.';
            end if;

            select m.name, m.price, m.builder_group into v_builder_item
            from public.menu_items m
            where m.product_type = 'builder'
              and m.builder_group = (v_item->'builder_details'->>'builder_group')
              and m.builder_size = v_selected_total
              and m.available = true;

            if not found then
                raise exception '% is no longer available in that size. Please remove it from your cart and try again.', coalesce(v_item->>'item_name', 'A Mix & Match box');
            end if;

            for v_selection in select * from jsonb_array_elements(v_selections)
            loop
                if coalesce((v_selection->>'quantity')::integer, 0) > 0 then
                    if not exists (
                        select 1 from public.menu_items m
                        left join public.menu_item_stock ms on ms.menu_item_id = m.id
                        where m.id = (v_selection->>'id')::uuid
                          and m.product_type = 'standard'
                          and m.available = true
                          and m.builder_group = v_builder_item.builder_group
                          and (ms.stock_mode is null or ms.stock_mode <> 'limited' or ms.available_count > 0)
                    ) then
                        raise exception '% is no longer available. Please update your Mix & Match box and try again.', coalesce(v_selection->>'name', 'A selected flavor');
                    end if;
                end if;
            end loop;

            v_line_total := v_builder_item.price * v_quantity;

            v_validated_items := v_validated_items || jsonb_build_array(jsonb_build_object(
                'menu_item_id', null,
                'item_name', v_builder_item.name,
                'quantity', v_quantity,
                'price_at_purchase', v_builder_item.price,
                'line_total', v_line_total,
                'builder_details', jsonb_build_object(
                    'builder_group', v_builder_item.builder_group,
                    'selections', v_selections
                )
            ));
        end if;

        v_computed_subtotal := v_computed_subtotal + v_line_total;
    end loop;

    -- ---- Phase 2: validate every set-aside promotion claim against
    --      the now-final v_computed_subtotal (paid items only -- a
    --      promo line can never count toward its own, or any other,
    --      threshold, because it was excluded from phase 1 entirely).
    -- ----
    for v_item in select * from jsonb_array_elements(v_promo_claims)
    loop
        if coalesce(v_item->'promotion_claim'->>'promotion_id', '') = '' then
            raise exception 'Invalid promotion claim.';
        end if;

        -- Row lock: this claim is about to conditionally increment
        -- promotions.redemption_count below, and must serialize
        -- against a concurrent order racing for the same limited
        -- redemption slot -- the same reason reconcile_order_stock()
        -- locks menu_item_stock rows via its own conditional UPDATE.
        select * into v_promo
        from public.promotions
        where id = (v_item->'promotion_claim'->>'promotion_id')::uuid
        for update;

        if not found then
            raise exception 'This promotion is no longer available.';
        end if;

        if v_promo.admin_status <> 'enabled' or v_promo.application_mode <> 'automatic' then
            raise exception 'This promotion is no longer available.';
        end if;

        if v_promo.start_at is not null and v_promo.start_at > now() then
            raise exception 'This promotion is no longer available.';
        end if;

        if v_promo.end_at is not null and v_promo.end_at < now() then
            raise exception 'This promotion is no longer available.';
        end if;

        if v_promo.promotion_type <> 'free_item' then
            raise exception 'This promotion cannot be claimed this way.';
        end if;

        if v_promo.threshold_operator = 'gte' then
            if v_computed_subtotal < v_promo.qualifying_subtotal_min then
                raise exception 'Your order no longer qualifies for this promotion.';
            end if;
        else
            if v_computed_subtotal <= v_promo.qualifying_subtotal_min then
                raise exception 'Your order no longer qualifies for this promotion.';
            end if;
        end if;

        v_claimed_menu_item_id := nullif(v_item->>'menu_item_id', '')::uuid;

        if v_claimed_menu_item_id is null then
            raise exception 'Please choose a reward item for this promotion.';
        end if;

        if not exists (
            select 1 from public.promotion_reward_items
            where promotion_id = v_promo.id and menu_item_id = v_claimed_menu_item_id
        ) then
            raise exception 'That reward item is not part of this promotion.';
        end if;

        select item_name into v_claimed_name
        from public.resolve_purchasable_standard_item(v_claimed_menu_item_id);

        if not found then
            raise exception 'Your chosen reward item is no longer available. Please choose another.';
        end if;

        -- Per-order cap, tracked locally since one order can legally
        -- claim the same promotion more than once only if
        -- max_redemptions_per_order allows it (always 1 for the
        -- launch promo).
        v_claims_so_far := coalesce((v_promo_claim_counts->>v_promo.id::text)::integer, 0);
        if v_claims_so_far >= v_promo.max_redemptions_per_order then
            raise exception 'This promotion can only be claimed once per order.';
        end if;
        v_promo_claim_counts := jsonb_set(v_promo_claim_counts, array[v_promo.id::text], to_jsonb(v_claims_so_far + 1));

        -- Per-customer cap (best-effort against concurrent duplicate
        -- submissions from the same customer -- a soft marketing
        -- limit, not an inventory-integrity one; the hard,
        -- concurrency-safe guarantees are the redemption_count
        -- conditional UPDATE below and the stock engine itself).
        if v_promo.max_redemptions_per_customer is not null then
            select count(*) into v_customer_redemption_count
            from public.promotion_redemptions
            where promotion_id = v_promo.id and customer_email = p_customer_email;

            if v_customer_redemption_count >= v_promo.max_redemptions_per_customer then
                raise exception 'You have already redeemed this promotion the maximum number of times.';
            end if;
        end if;

        -- Total-redemption cap: the same conditional-UPDATE oversell
        -- guard reconcile_order_stock() uses for menu_item_stock,
        -- applied here to a redemption counter instead of a unit
        -- count. Only one of two concurrent "last redemption" orders
        -- can win this race.
        update public.promotions
        set redemption_count = redemption_count + 1
        where id = v_promo.id
          and (max_total_redemptions is null or redemption_count < max_total_redemptions)
        returning redemption_count into v_new_redemption_count;

        if not found then
            raise exception 'This promotion has reached its redemption limit.';
        end if;

        v_reward_quantity := coalesce(v_promo.free_item_quantity, 1);

        v_validated_items := v_validated_items || jsonb_build_array(jsonb_build_object(
            'menu_item_id', v_claimed_menu_item_id::text,
            'item_name', v_claimed_name,
            'quantity', v_reward_quantity,
            'price_at_purchase', 0,
            'line_total', 0,
            'builder_details', null,
            '_promo_redemption', jsonb_build_object(
                'promotion_id', v_promo.id,
                'promotion_name_snapshot', v_promo.internal_name,
                'promotion_type_snapshot', v_promo.promotion_type,
                'threshold_snapshot', jsonb_build_object(
                    'qualifying_subtotal_min', v_promo.qualifying_subtotal_min,
                    'threshold_operator', v_promo.threshold_operator,
                    'paid_subtotal_at_claim', v_computed_subtotal
                ),
                'reward_snapshot', jsonb_build_object(
                    'menu_item_id', v_claimed_menu_item_id,
                    'menu_item_name', v_claimed_name,
                    'quantity', v_reward_quantity
                )
            )
        ));
    end loop;

    -- Computed directly here (never left to the admin-gated trigger to
    -- fill in) so this RPC is correct for a weekly order no matter
    -- which session calls it. For a custom order these stay NULL and
    -- are never read below -- p_event_date is the only source of
    -- custom-order scheduling data, exactly as before this fix.
    if p_order_type = 'weekly' then
        select pickup_date, pickup_time
        into v_weekly_pickup_date, v_weekly_pickup_time
        from public.compute_weekly_pickup(now());
    end if;

    -- ---- Advance notice (full-size cheesecakes) ----
    -- Any validated line whose menu item carries advance_notice_days
    -- means the pickup date must be at least that many days out --
    -- otherwise either the matching on-the-fly charge is added HERE,
    -- server-side (a client-sent charge line is never accepted: see
    -- resolve_purchasable_standard_item, which excludes system_fee
    -- rows), or the order is refused when it is too soon to make.
    -- "Today" is the Berlin calendar date, the same clock
    -- compute_weekly_pickup() uses.
    select max(m.advance_notice_days) into v_notice_days
    from jsonb_array_elements(v_validated_items) e
    join public.menu_items m on m.id = nullif(e->>'menu_item_id', '')::uuid
    where coalesce((e->>'line_total')::numeric, 0) > 0;

    if v_notice_days is not null then
        v_pickup_for_notice := case when p_order_type = 'weekly' then v_weekly_pickup_date else p_event_date end;

        if v_pickup_for_notice is null then
            raise exception 'A pickup date is required for full-size cheesecakes.';
        end if;

        v_days_until := v_pickup_for_notice - (now() at time zone 'Europe/Berlin')::date;
        v_fee_key := public.rush_fee_key(v_days_until, v_notice_days);

        if v_fee_key = 'too_soon' then
            raise exception 'Full-size cheesecakes need at least 2 days'' notice. Please choose a pickup date at least 2 days away (we recommend 1 week).';
        end if;

        if v_fee_key is not null then
            select m.id, m.name, m.price into v_fee_item
            from public.menu_items m
            where m.system_fee = v_fee_key
            limit 1;

            if not found then
                raise exception 'This pickup date needs an on-the-fly charge that is not set up yet. Please choose a date at least % days away, or contact us.', v_notice_days;
            end if;

            v_validated_items := v_validated_items || jsonb_build_array(jsonb_build_object(
                'menu_item_id', v_fee_item.id::text,
                'item_name', v_fee_item.name,
                'quantity', 1,
                'price_at_purchase', v_fee_item.price,
                'line_total', v_fee_item.price,
                'builder_details', null
            ));

            v_computed_subtotal := v_computed_subtotal + v_fee_item.price;
        end if;
    end if;

    insert into public.orders (
        customer_name, customer_email, customer_phone, preferred_contact,
        order_type, pickup_date, pickup_time, event_date, notes, subtotal, status
    ) values (
        p_customer_name, p_customer_email, p_customer_phone, coalesce(nullif(trim(p_preferred_contact), ''), 'email'),
        p_order_type,
        case when p_order_type = 'weekly' then v_weekly_pickup_date else p_event_date end,
        case when p_order_type = 'weekly' then v_weekly_pickup_time else null end,
        case when p_order_type = 'custom' then p_event_date else null end,
        -- subtotal is the paid-only amount computed in phase 1 -- a
        -- promo line already contributes 0 even if included, but
        -- using v_computed_subtotal explicitly (rather than summing
        -- v_validated_items again) keeps "subtotal means what the
        -- customer paid for" unambiguous.
        p_notes, v_computed_subtotal, 'pending'
    ) returning * into v_order;

    for v_item in select * from jsonb_array_elements(v_validated_items)
    loop
        declare
            v_new_order_item_id uuid;
            v_redemption_id uuid;
        begin
            -- Each single-row insert is its own statement, so
            -- trg_reconcile_stock_after_order_items_insert fires after
            -- every one of them -- cumulative and self-healing (it always
            -- reads the full current order_items for this order), and if
            -- any one of them can't be reserved (insufficient stock), the
            -- RAISE EXCEPTION it throws rolls back this entire function,
            -- including the orders row just inserted above and every
            -- order_items row inserted by an earlier iteration of this
            -- loop. No partial order is ever left behind. This applies
            -- identically to a promo-reward line, since it carries the
            -- same real menu_item_id a paid unit of that cookie would --
            -- the stock engine cannot tell, and does not need to tell,
            -- the two apart.
            insert into public.order_items (
                order_id, menu_item_id, item_name, quantity, price_at_purchase, line_total, builder_details
            ) values (
                v_order.id,
                nullif(v_item->>'menu_item_id', '')::uuid,
                v_item->>'item_name',
                (v_item->>'quantity')::integer,
                (v_item->>'price_at_purchase')::numeric,
                (v_item->>'line_total')::numeric,
                v_item->'builder_details'
            )
            returning id into v_new_order_item_id;

            if v_item ? '_promo_redemption' then
                insert into public.promotion_redemptions (
                    order_id, promotion_id, promotion_name_snapshot, promotion_type_snapshot,
                    threshold_snapshot, reward_snapshot, discount_amount, customer_email
                ) values (
                    v_order.id,
                    (v_item->'_promo_redemption'->>'promotion_id')::uuid,
                    v_item->'_promo_redemption'->>'promotion_name_snapshot',
                    v_item->'_promo_redemption'->>'promotion_type_snapshot',
                    v_item->'_promo_redemption'->'threshold_snapshot',
                    v_item->'_promo_redemption'->'reward_snapshot',
                    null,
                    p_customer_email
                )
                returning id into v_redemption_id;

                update public.order_items
                set promotion_redemption_id = v_redemption_id
                where id = v_new_order_item_id;
            end if;
        end;
    end loop;

    return v_order;
end;
$$;


-- ---------------------------------------------------------------
-- Seed data
-- ---------------------------------------------------------------
insert into public.menu_items
    (name, price, description, category, product_type, requires_recipe, recipe_units_used, available, featured, sort_order, system_fee)
select v.name, v.price, v.description, 'fee', 'standard', false, 1, false, false, v.sort_order, v.system_fee
from (values
    ('On-the-fly charge, pickup in 4–6 days', 5.00::numeric, 'Added automatically when an order with a full-size cheesecake is picked up 4–6 days after ordering.', 1, 'rush_4_6'),
    ('On-the-fly charge, pickup in 2–3 days', 10.00::numeric, 'Added automatically when an order with a full-size cheesecake is picked up 2–3 days after ordering.', 2, 'rush_2_3')
) as v(name, price, description, sort_order, system_fee)
where not exists (select 1 from public.menu_items m where m.system_fee = v.system_fee);

insert into public.menu_items
    (name, price, description, subtitle, category, product_type, requires_recipe, recipe_id, recipe_units_used,
     available, featured, sort_order, flavor, size_variant, advance_notice_days)
select v.name, v.price, v.description, v.subtitle, 'cheesecake', 'standard', true, r.id, 1,
       true, false, v.sort_order, v.flavor, v.size_variant, v.notice
from (values
    ('Salted Caramel Pretzel', 'Pretzel crust · Vanilla · Caramel · Ganache', 1,
     'Rich vanilla cheesecake on a buttery pretzel crust, layered with thick, sliceable salted caramel and chocolate ganache, then finished with toasted pecans, pretzels and flaky sea salt.',
     'Salted Caramel Pretzel Cheesecake', 'Mini Salted Caramel Pretzel Cheesecake (10.5 cm)'),
    ('Strawberry Shortcake', 'Golden Oreo crust · Vanilla · Strawberries · Cream', 2,
     'Creamy vanilla cheesecake on a Golden Oreo crust, piled with sweet, juicy macerated strawberries and fluffy vanilla whipped cream. Light, fresh and summery.',
     'Strawberry Shortcake Cheesecake', 'Mini Strawberry Shortcake Cheesecake (10.5 cm)'),
    ('S''mores', 'Graham crust · Chocolate · Ganache · Marshmallow', 3,
     'Chocolate cheesecake on a honey graham cracker crust, covered in chocolate ganache and a cloud of torched marshmallow. Campfire flavor, no campfire needed.',
     'S''mores Cheesecake', 'Mini S''mores Cheesecake (10.5 cm)'),
    ('Reese''s', 'Chocolate Oreo crust · Peanut butter · Ganache', 4,
     'Peanut butter cheesecake on a chocolate Oreo crust, topped with chocolate ganache and loaded with chopped Reese''s Peanut Butter Cups.',
     'Reese''s Cheesecake', 'Mini Reese''s Cheesecake (10.5 cm)'),
    ('Oreo', 'Chocolate Oreo crust · Oreo vanilla · Ganache', 5,
     'Vanilla cheesecake packed with crushed Oreos on a chocolate Oreo crust, finished with chocolate ganache and more Oreo crumbles on top.',
     'Oreo Cheesecake', 'Mini Oreo Cheesecake (10.5 cm)')
) as f(flavor, subtitle, sort_order, description, full_recipe, mini_recipe)
cross join lateral (values
    (f.flavor || ' Cheesecake', 55.00::numeric, f.description, f.subtitle, f.sort_order, f.flavor, 'full', 7, f.full_recipe),
    ('Mini ' || f.flavor || ' Cheesecake', 12.00::numeric, f.description, f.subtitle, f.sort_order, f.flavor, 'mini', null::integer, f.mini_recipe)
) as v(name, price, description, subtitle, sort_order, flavor, size_variant, notice, recipe_name)
left join public.recipes r on r.name = v.recipe_name
where not exists (
    select 1 from public.menu_items m
    where m.category = 'cheesecake' and m.flavor = v.flavor and m.size_variant = v.size_variant
);

commit;
