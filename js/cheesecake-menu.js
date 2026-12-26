/* ==========================================
   CHEESECAKES -- public Menu section + flavor picker

   Renders the "cheesecake" category differently from every other
   menu category: a flavor list (descriptions only, one card per
   flavor) followed by a Mini / Full-size choice, each of which opens
   a picker where the customer sets a quantity of any flavor -- no
   minimum, no fixed box size. Every cheesecake is an ordinary
   standard menu_items row (one per flavor per size), so the cart,
   checkout, server-side price validation, stock engine, Production
   and Sales all treat them exactly like any other standard product.

   Grouping and the notice/charge rule: js/cheesecake-order.js.
   Cart writes: setCartQuantities() in js/cart.js.
   ========================================== */

const CHEESECAKE_SIZE_INFO = {
    mini: {
        eyebrow: "Personal size",
        title: "Mini Cheesecake",
        chips: ["10 cm (4 in) round", "Serves 1–2", "Boxed individually"],
        blurb: "A full-height cheesecake, just smaller: every layer of the big one in a single serving. Perfect for treating yourself, gifting, or building a tasting box of several flavors.",
        button: "Choose mini flavors",
        pickerNote: "10 cm (4 in) round · serves 1–2. Mix and match any flavors, any quantity."
    },
    full: {
        eyebrow: "For gatherings",
        title: "Full-Size Cheesecake",
        chips: ["9-inch (23 cm) round", "Serves 12–16", "Pre-order"],
        blurb: "Made to order for birthdays, holidays and parties. Each one takes two days to make, so it’s worth planning ahead.",
        button: "Choose full-size flavors",
        pickerNote: "9-inch (23 cm) round · serves 12–16. Choose as many of each flavor as you like."
    }
};

let cheesecakePickerState = null;

function cheesecakeEscape(text) {
    return typeof escapeHtml === "function"
        ? escapeHtml(text)
        : String(text || "");
}

function cheesecakePrice(value) {
    return typeof formatPrice === "function" ? formatPrice(value) : String(value);
}

/** The notice sentence for full-size cheesecakes, with the live charge
 *  amounts from the hidden fee rows (so editing a charge's price in
 *  Admin > Menu updates this text too). */
function cheesecakeNoticeText(menuItems) {
    const fee46 = CheesecakeOrder.getFeeItem(menuItems, "rush_4_6");
    const fee23 = CheesecakeOrder.getFeeItem(menuItems, "rush_2_3");
    const parts = [];
    if (fee46) parts.push(`€${cheesecakePrice(fee46.price)} for pickup in 4–6 days`);
    if (fee23) parts.push(`€${cheesecakePrice(fee23.price)} for 2–3 days`);
    const charge = parts.length
        ? ` Need it sooner? We can make it with as little as 2 days’ notice for an on-the-fly charge: ${parts.join(", ")} (one charge per order).`
        : "";
    return { lead: "Order at least 1 week ahead.", rest: charge };
}

function renderCheesecakeSection(categoryItems, allMenuItems) {
    const { flavors, prices } = CheesecakeOrder.groupCheesecakes(categoryItems);
    if (!flavors.length) return "";

    const notice = cheesecakeNoticeText(allMenuItems);

    const flavorCards = flavors.map(f => `
        <article class="cheesecake-flavor">
            <h4>${cheesecakeEscape(f.flavor)}</h4>
            ${f.subtitle ? `<p class="cheesecake-flavor-layers">${cheesecakeEscape(f.subtitle)}</p>` : ""}
            <p class="cheesecake-flavor-desc">${cheesecakeEscape(f.description)}</p>
        </article>
    `).join("");

    const sizeCard = size => {
        if (prices[size] === null) return "";
        const info = CHEESECAKE_SIZE_INFO[size];
        const inCart = cheesecakeCartCount(flavors, size);
        return `
            <section class="cheesecake-size cheesecake-size-${size}">
                <div class="cheesecake-size-top">
                    <div>
                        <p class="cheesecake-eyebrow">${info.eyebrow}</p>
                        <h4>${info.title}</h4>
                    </div>
                    <p class="cheesecake-size-price">€${cheesecakePrice(prices[size])}<span> each</span></p>
                </div>
                <div class="cheesecake-chips">
                    ${info.chips.map(c => `<span>${cheesecakeEscape(c)}</span>`).join("")}
                </div>
                <p class="cheesecake-size-blurb">${info.blurb}</p>
                ${size === "full" ? `
                    <div class="cheesecake-notice">
                        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>
                        <p><strong>${notice.lead}</strong>${cheesecakeEscape(notice.rest)}</p>
                    </div>` : ""}
                <button type="button" class="cheesecake-size-btn" onclick="openCheesecakePicker('${size}')">
                    ${inCart ? `Edit ${size === "mini" ? "minis" : "full-size"} (${inCart} in cart)` : info.button}
                </button>
            </section>
        `;
    };

    return `
        <div class="menu-section cheesecake-section">
            <div class="menu-section-title">
                <h2>Cheesecakes</h2>
            </div>
            <p class="cheesecake-intro">Thick, creamy, baked low and slow with a water bath. Choose your flavors, then pick a mini or a full-size cheesecake. Mix and match as many as you like.</p>

            <div class="cheesecake-subhead">
                <h3>The flavors</h3>
                <span>Every flavor comes in both sizes</span>
            </div>
            <div class="cheesecake-flavors">${flavorCards}</div>

            <div class="cheesecake-subhead">
                <h3>Choose your size</h3>
                <span>Pick flavors in the next step, any quantity</span>
            </div>
            <div class="cheesecake-sizes">${sizeCard("mini")}${sizeCard("full")}</div>
        </div>
    `;
}

function cheesecakeCartCount(flavors, size) {
    if (typeof getCartQuantity !== "function") return 0;
    return flavors.reduce((sum, f) => sum + (f[size] ? getCartQuantity(f[size].id) : 0), 0);
}

/* ---------- Picker ---------- */

function openCheesecakePicker(size) {
    const items = (typeof cartMenuItems !== "undefined" && cartMenuItems.length) ? cartMenuItems : menuItems;
    const { flavors, prices } = CheesecakeOrder.groupCheesecakes(items);
    if (!flavors.length) return;

    const qty = {};
    flavors.forEach(f => {
        ["mini", "full"].forEach(s => {
            if (f[s]) qty[f[s].id] = typeof getCartQuantity === "function" ? getCartQuantity(f[s].id) : 0;
        });
    });

    cheesecakePickerState = {
        size: prices[size] === null ? (size === "mini" ? "full" : "mini") : size,
        flavors,
        prices,
        qty,
        items,
        lastFocus: document.activeElement
    };

    let modal = document.getElementById("cheesecakePicker");
    if (!modal) {
        modal = document.createElement("div");
        modal.id = "cheesecakePicker";
        modal.className = "cheesecake-modal";
        modal.addEventListener("click", event => {
            if (event.target === modal) closeCheesecakePicker();
        });
        modal.addEventListener("keydown", event => {
            if (event.key === "Escape") closeCheesecakePicker();
        });
        document.body.appendChild(modal);
    }

    modal.style.display = "flex";
    renderCheesecakePicker();
    const first = modal.querySelector(".cheesecake-tab[aria-selected='true']");
    if (first) first.focus();
}

function closeCheesecakePicker() {
    const modal = document.getElementById("cheesecakePicker");
    if (modal) modal.style.display = "none";
    if (cheesecakePickerState && cheesecakePickerState.lastFocus && cheesecakePickerState.lastFocus.focus) {
        cheesecakePickerState.lastFocus.focus();
    }
    cheesecakePickerState = null;
}

function setCheesecakePickerSize(size) {
    if (!cheesecakePickerState || cheesecakePickerState.prices[size] === null) return;
    cheesecakePickerState.size = size;
    renderCheesecakePicker();
    const tab = document.querySelector(`#cheesecakePicker .cheesecake-tab[data-size='${size}']`);
    if (tab) tab.focus();
}

function changeCheesecakePickerQty(itemId, change) {
    const state = cheesecakePickerState;
    if (!state) return;
    const current = state.qty[itemId] || 0;
    let next = Math.max(0, current + change);

    // Freezer-stock cap, only if an admin ever switches a cheesecake to
    // 'limited' stock -- made-to-order (the default) has no cap.
    if (change > 0 && typeof getRemainingStockForMenuItem === "function") {
        const remainingBeyondCart = getRemainingStockForMenuItem(itemId);
        if (remainingBeyondCart !== null) {
            const cap = remainingBeyondCart + (typeof getCartQuantity === "function" ? getCartQuantity(itemId) : 0);
            if (next > cap) {
                next = cap;
                alert("Sorry, that’s all we have of this one right now.");
            }
        }
    }

    state.qty[itemId] = next;
    renderCheesecakePicker();
    const btn = document.querySelector(`#cheesecakePicker [data-step='${change > 0 ? "inc" : "dec"}-${itemId}']`);
    if (btn) btn.focus();
}

function applyCheesecakePicker() {
    const state = cheesecakePickerState;
    if (!state) return;
    if (typeof setCartQuantities === "function") {
        setCartQuantities(state.qty);
    }
    closeCheesecakePicker();
}

function renderCheesecakePicker() {
    const state = cheesecakePickerState;
    const modal = document.getElementById("cheesecakePicker");
    if (!state || !modal) return;

    const size = state.size;
    const isFull = size === "full";
    const info = CHEESECAKE_SIZE_INFO[size];

    const rows = state.flavors.filter(f => f[size]);
    const sizeCount = rows.reduce((sum, f) => sum + (state.qty[f[size].id] || 0), 0);
    const sizeTotal = rows.reduce((sum, f) => sum + (state.qty[f[size].id] || 0) * Number(f[size].price), 0);

    const otherSize = isFull ? "mini" : "full";
    const otherCount = state.flavors.reduce((sum, f) => sum + (f[otherSize] ? (state.qty[f[otherSize].id] || 0) : 0), 0);
    const otherTotal = state.flavors.reduce((sum, f) => sum + (f[otherSize] ? (state.qty[f[otherSize].id] || 0) * Number(f[otherSize].price) : 0), 0);

    const changed = Object.keys(state.qty).some(id =>
        (state.qty[id] || 0) !== (typeof getCartQuantity === "function" ? getCartQuantity(id) : 0)
    );
    const totalCount = sizeCount + otherCount;

    const notice = cheesecakeNoticeText(state.items);

    const tab = s => {
        if (state.prices[s] === null) return "";
        const selected = s === size;
        return `<button type="button" role="tab" class="cheesecake-tab${selected ? " active" : ""}" data-size="${s}"
            aria-selected="${selected}" onclick="setCheesecakePickerSize('${s}')">
            ${s === "mini" ? "Mini" : "Full size"} · €${cheesecakePrice(state.prices[s])}</button>`;
    };

    modal.innerHTML = `
        <div class="cheesecake-card" role="dialog" aria-modal="true" aria-labelledby="cheesecakePickerTitle">
            <div class="cheesecake-card-head">
                <div>
                    <p class="cheesecake-eyebrow">Build your order</p>
                    <h2 id="cheesecakePickerTitle">Cheesecakes</h2>
                </div>
                <button type="button" class="cheesecake-close" aria-label="Close" onclick="closeCheesecakePicker()">
                    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"></path></svg>
                </button>
            </div>

            <div class="cheesecake-tabs" role="tablist" aria-label="Size">${tab("mini")}${tab("full")}</div>
            <p class="cheesecake-picker-note">${info.pickerNote}</p>

            <div class="cheesecake-rows">
                ${rows.map(f => {
                    const item = f[size];
                    const q = state.qty[item.id] || 0;
                    return `
                        <div class="cheesecake-row">
                            <div class="cheesecake-row-text">
                                <p class="cheesecake-row-name">${cheesecakeEscape(f.flavor)}</p>
                                ${f.subtitle ? `<p class="cheesecake-row-sub">${cheesecakeEscape(f.subtitle)}</p>` : ""}
                            </div>
                            <div class="cheesecake-stepper">
                                <button type="button" data-step="dec-${item.id}" aria-label="Remove one ${cheesecakeEscape(f.flavor)}"
                                    onclick="changeCheesecakePickerQty('${item.id}', -1)" ${q === 0 ? "disabled" : ""}>
                                    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 12h14"></path></svg>
                                </button>
                                <span aria-live="polite">${q}</span>
                                <button type="button" data-step="inc-${item.id}" aria-label="Add one ${cheesecakeEscape(f.flavor)}"
                                    onclick="changeCheesecakePickerQty('${item.id}', 1)">
                                    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg>
                                </button>
                            </div>
                        </div>`;
                }).join("")}
            </div>

            ${isFull ? `
                <div class="cheesecake-picker-notice">
                    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>
                    <p><strong>${notice.lead}</strong>${cheesecakeEscape(notice.rest)} You’ll pick your date at checkout. Pickups less than 2 days away aren’t available for full-size cheesecakes.</p>
                </div>` : ""}

            <div class="cheesecake-summary">
                <div><span>${sizeCount} ${isFull ? "full-size" : "mini"} × €${cheesecakePrice(state.prices[size])}</span><span>€${cheesecakePrice(sizeTotal)}</span></div>
                ${otherCount ? `<div><span>${otherCount} ${otherSize === "full" ? "full-size" : "mini"} (other tab)</span><span>€${cheesecakePrice(otherTotal)}</span></div>` : ""}
                <div class="cheesecake-summary-total"><span>Cheesecakes total</span><strong>€${cheesecakePrice(sizeTotal + otherTotal)}</strong></div>
            </div>

            <button type="button" class="primary-btn cheesecake-apply" onclick="applyCheesecakePicker()" ${changed ? "" : "disabled"}>
                ${!changed ? (totalCount ? "No changes" : "Choose at least 1 flavor") : (totalCount ? `Update cart · ${totalCount} cheesecake${totalCount === 1 ? "" : "s"}` : "Remove cheesecakes from cart")}
            </button>
        </div>
    `;
}
