import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";

process.env.PARKING_CHECKOUT_STATE_DIR = ":memory:";
process.env.B24_WEBHOOK_URL = "https://mock.invalid/rest/1/stub/";
process.env.B24_PORTAL_HOST = "mock.invalid";
process.env.B24_PAYMENT_PUBLIC_HOST = "pay.mock.invalid";
process.env.VIBECODE_TRANSPORT = "direct";
process.env.BITRIX_PROMO_API_URL = "https://mock.invalid/promo";
process.env.BITRIX_PROMO_API_TOKEN = "test-only-promo";
process.env.APP_SESSION_SECRET = "test-only-checkout";
process.env.BITRIX_PAYMENT_SIGNATURE_TOKEN = "test-only-return";

const { default: handler } = await import("../dist/server/index.js");
const root = "http://127.0.0.1/api/parking-subscription";
const calendarResponse = await handler(new Request(root + "/calendar"));
const calendar = await calendarResponse.json();
const browserCookie = calendarResponse.headers.get("set-cookie").split(";")[0];
const email = "checkout@example.invalid";
const phone = "+70000000000";
let sequence = 0;
const input = (extra = {}) => ({
  attemptId: crypto.randomUUID(), firstName: "Test", lastName: "Audit",
  email, phone, plate: `A${String(++sequence).padStart(3, "0")}AA77`, tariffId: "standard",
  startDate: calendar.minStartDate, personalDataConsent: true, offerAccepted: true, ...extra,
});
const post = async (path, body, cookie = browserCookie) => {
  const res = await handler(new Request(root + path, { method: "POST",
    headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }));
  return { status: res.status, data: await res.json() };
};
const get = async (path) => {
  const res = await handler(new Request(root + path));
  return { status: res.status, data: await res.json() };
};
const res = (result) => Response.json({ result });
const failed = (message) => Response.json({ error: "mock_failure", error_description: message }, { status: 503 });
const shortPause = () => new Promise(resolve => setTimeout(resolve, 40));

function installBitrix() {
  const state = { deals: new Map(), orders: 0, calls: [], nextDeal: 1000, price: 15000 };
  const buyer = { ID: "90", NAME: "Test", LAST_NAME: "Audit", SECOND_NAME: "",
    PHONE: [{ VALUE: phone }], EMAIL: [{ VALUE: email }] };
  const basket = state.basket = { id: 501, name: "Парковочный абонемент · Посетители. Будни и выходные.",
    productId: 42, module: "catalog", type: 2, price: 15000, quantity: 1, currency: "RUB" };
  globalThis.fetch = async (target, init) => {
    const url = new URL(target);
    assert.equal(url.hostname, "mock.invalid", "Never allow live traffic in integration tests");
    const method = url.pathname.split("/").at(-1).replace(/\.json$/, "");
    state.calls.push(method);
    const body = init.body;
    switch (method) {
      case "promo": {
        const { action, paymentId, dealId } = JSON.parse(body);
        state.calls.push(action);
        if (action === "groups") return Response.json({ productIds: { ST15: 42 } });
        if (action === "check") return Response.json({ valid: true, price: 12000, tariffId: "client-all", productId: 42 });
        if (action === "bind_vibecode_order") {
          if (state.failBind) { state.failBind = false; return failed("Привязка недоступна"); }
          return Response.json({ bound: true, buyerPropertiesVerified: true });
        }
        if (action === "reserve_vibecode") {
          assert.equal(Number(state.deals.get(dealId)?.UF_CRM_PARKING_PAYMENT_ID), paymentId);
          return Response.json({ reserved: true });
        }
        if (action === "payment_status") {
          if (state.failStatus) return failed("Сверка оплаты недоступна");
          return Response.json({ paid: Boolean(state.paid), expired: Boolean(state.expired) });
        }
        break;
      }
      case "crm.item.list": return state.failFines ? failed("Нет связи") : res({ items: state.fines ?? [] });
      case "crm.duplicate.findbycomm":
        if (state.failContact) return failed("Не удалось проверить контакт");
        if (state.slowContact) await shortPause();
        return res({ CONTACT: [90] });
      case "crm.contact.get": return res(buyer);
      case "crm.status.list": return res([
        { STATUS_ID: "C40:NEW", SORT: 10, NAME: "Черновик" },
        { STATUS_ID: "C40:PREPAYMENT_INVOIC", SORT: 20, NAME: "Ожидает оплаты" },
        { STATUS_ID: "C40:WON", SORT: 30, NAME: "Оплачено" },
      ]);
      case "crm.deal.userfield.list":
        return res([{ FIELD_NAME: body.get("filter[FIELD_NAME]"), LIST: [{ ID: 1, VALUE: "Да" }, { ID: 2, VALUE: "Нет" }] }]);
      case "crm.deal.add": {
        const id = ++state.nextDeal;
        const fields = Object.fromEntries([...body].filter(([key]) => key.startsWith("fields["))
          .map(([key, value]) => [key.slice(7, -1), value]));
        state.deals.set(id, { ID: id, ...fields });
        return res(id);
      }
      case "crm.deal.list": return res(state.reusable ? [state.reusable] : [...state.deals.values()]);
      case "sale.payment.get": {
        const id = Number(body.get("id"));
        return res({ payment: { id, orderId: id - 1000, paid: state.paid ? "Y" : "N" } });
      }
      case "crm.deal.get": return res(state.deals.get(Number(body.get("id"))));
      case "crm.deal.contact.items.get": return res([{ CONTACT_ID: 90 }]);
      case "crm.deal.productrows.set": return res(true);
      case "crm.deal.productrows.get": return res([{ PRODUCT_ID: 42, PRICE: state.price, QUANTITY: 1 }]);
      case "batch": {
        const n = ++state.orders;
        if (state.lostOrderReply) return failed("Ответ потерян после создания заказа");
        return res({ result_error: [], result: { order: { order: { id: 2000 + n } },
          basket: { basketItem: basket }, basketName: { basketItem: basket }, payment: { payment: { id: 3000 + n } } } });
      }
      case "sale.basketitem.list": return res({ basketItems: state.duplicateBasket ? [basket, basket] : [basket] });
      case "sale.order.get": return res({ order: { price: state.price } });
      case "salescenter.payment.getPublicUrl": {
        const paymentId = Number(body.get("id"));
        return res({ payment: state.link ?? {
          url: `https://pay.mock.invalid/oformleniezakaza/?orderId=${paymentId - 1000}&access=test-access&paymentId=${paymentId}`,
        } });
      }
      case "crm.deal.update": {
        const fields = Object.fromEntries([...body].filter(([key]) => key.startsWith("fields["))
          .map(([key, value]) => [key.slice(7, -1), value]));
        if (fields.STAGE_ID && state.failActivate) return failed("Стадия не сохранена");
        if (!state.ignoreActivation || !fields.STAGE_ID) Object.assign(state.deals.get(Number(body.get("id"))), fields);
        return res(true);
      }
    }
    throw new Error("Unexpected Bitrix request: " + method);
  };
  return state;
}

test("no order is created when contact lookup fails", async () => {
  const bitrix = installBitrix();
  bitrix.failContact = true;
  assert.equal((await post("", input())).status, 502);
  assert.equal(bitrix.orders, 0);
  assert.equal(bitrix.deals.size, 0);
});

test("retry after failed binding resumes the same order and deal", async () => {
  const bitrix = installBitrix();
  const data = input();
  bitrix.failBind = true;
  assert.equal((await post("", data)).status, 502);
  const retry = await post("", data);
  assert.equal(retry.status, 202);
  assert.equal((await post("", data)).data.paymentId, retry.data.paymentId);
  assert.equal(bitrix.orders, 1);
  assert.equal(bitrix.deals.size, 1);
});

test("two tabs with new attempt IDs share one active checkout", async () => {
  const bitrix = installBitrix();
  bitrix.slowContact = true;
  const first = input();
  const other = { ...first, attemptId: crypto.randomUUID(), plate: first.plate.replaceAll("A", "А"),
    firstName: "TEST", email: first.email.toUpperCase(), marketingConsent: true };
  const responses = await Promise.all([post("", first), post("", other)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [202, 409]);
  assert.equal(responses.find(r => r.status === 409).data.code, "attempt_busy");
  const original = responses.find(r => r.status === 202);
  const retry = await post("", other);
  assert.equal(retry.status, 202);
  assert.equal(retry.data.dealId, original.data.dealId);
  assert.equal(retry.data.paymentId, original.data.paymentId);
  assert.equal(bitrix.orders, 1);
  assert.equal(bitrix.deals.size, 1);
});

test("another browser cannot obtain the ongoing checkout or create its duplicate", async () => {
  const bitrix = installBitrix();
  const form = input();
  const started = await post("", form);
  assert.equal(started.status, 202);
  const otherCookie = "parking_checkout_browser=" + crypto.randomUUID();
  for (const attemptId of [form.attemptId, crypto.randomUUID()]) {
    const retry = await post("", { ...form, attemptId }, otherCookie);
    assert.equal(retry.status, 409);
    assert.equal(retry.data.code, "attempt_other_browser");
    assert.equal(retry.data.paymentToken, undefined);
  }
  assert.equal(bitrix.orders, 1);
});

test("a second tab continues the partially saved order after a bind failure", async () => {
  const bitrix = installBitrix();
  const form = input();
  bitrix.failBind = true;
  assert.equal((await post("", form)).status, 502);
  const retry = await post("", { ...form, attemptId: crypto.randomUUID() });
  assert.equal(retry.status, 202);
  assert.equal(bitrix.orders, 1);
  assert.equal(bitrix.deals.size, 1);
});

test("a genuinely different start date is a separate purchase", async () => {
  const bitrix = installBitrix();
  const form = input();
  const first = await post("", form);
  const tomorrow = new Date(Date.parse(form.startDate) + 86_400_000).toISOString().slice(0, 10);
  const second = await post("", { ...form, attemptId: crypto.randomUUID(), startDate: tomorrow });
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.notEqual(first.data.dealId, second.data.dealId);
  assert.equal(bitrix.orders, 2);
});

test("a fresh attempt cannot replace a paid, pending, or unknown payment", async () => {
  const bitrix = installBitrix();
  const form = input();
  const { data } = await post("", form);
  const fresh = { ...form, attemptId: crypto.randomUUID(), replacePaymentId: data.paymentId };
  assert.equal((await post("", fresh)).status, 409);
  bitrix.failStatus = true;
  assert.equal((await post("", fresh)).status, 502);
  bitrix.failStatus = false;
  bitrix.paid = true;
  const paid = await post("", fresh);
  assert.equal(paid.status, 200);
  assert.equal(paid.data.paid, true);
  assert.equal(paid.data.dealId, data.dealId);
  assert.equal(paid.data.paymentToken, undefined);
  assert.equal(bitrix.orders, 1);
});

test("only explicit replacement of the confirmed expired payment starts a new order", async () => {
  const bitrix = installBitrix();
  const form = input();
  const realNow = Date.now;
  process.env.PARKING_PAYMENT_TTL_SECONDS = "5";
  try {
    const { data } = await post("", form);
    Date.now = () => realNow() + 10_000;
    bitrix.expired = true;
    const fresh = { ...form, attemptId: crypto.randomUUID() };
    const reused = await post("", fresh);
    assert.equal(reused.data.paymentId, data.paymentId);
    const replacement = await post("", { ...fresh, replacePaymentId: data.paymentId });
    assert.equal(replacement.status, 202);
    assert.notEqual(replacement.data.paymentId, data.paymentId);
    const repeated = await post("", { ...fresh, replacePaymentId: data.paymentId });
    assert.equal(repeated.data.paymentId, replacement.data.paymentId);
    assert.equal(bitrix.orders, 2);
  } finally {
    Date.now = realNow;
    delete process.env.PARKING_PAYMENT_TTL_SECONDS;
  }
});

test("concurrent requests and lost order response cannot create a duplicate", async () => {
  const bitrix = installBitrix();
  const data = input();
  bitrix.slowContact = true;
  bitrix.lostOrderReply = true;
  const concurrent = await Promise.all([post("", data), post("", data)]);
  assert.deepEqual(concurrent.map(({ data }) => data.code).sort(), ["attempt_busy", "attempt_uncertain"]);
  assert.equal((await post("", data)).data.code, "attempt_uncertain");
  assert.equal(bitrix.orders, 1);
  assert.equal(bitrix.deals.size, 1);
});

test("a successful URL is withheld until Bitrix confirms the stage", async () => {
  const bitrix = installBitrix();
  const { data: { paymentToken, dealId } } = await post("", input());
  bitrix.failActivate = true;
  assert.equal((await post("/payment", { paymentToken })).status, 502);
  bitrix.failActivate = false;
  bitrix.ignoreActivation = true;
  assert.equal((await post("/payment", { paymentToken })).status, 502);
  bitrix.ignoreActivation = false;
  assert.equal((await post("/payment", { paymentToken })).data.ready, true);
  bitrix.deals.get(dealId).STAGE_ID = "C40:WON";
  assert.equal((await post("/payment", { paymentToken })).data.ready, false);
  assert.equal(bitrix.deals.get(dealId).STAGE_ID, "C40:WON");
});

test("broken or mismatched Pay Luzhniki links stay pending for the same payment", async () => {
  const bitrix = installBitrix();
  const { data } = await post("", input());
  const page = "https://pay.mock.invalid/oformleniezakaza/";
  const good = `${page}?orderId=2001&access=test-access&paymentId=${data.paymentId}`;
  for (const url of [
    page, `${page}?orderId=2001&access=undefined&paymentId=${data.paymentId}`,
    good.replace("2001", "2002"), good.replace(String(data.paymentId), "3010"),
    good + "&paymentId=3001", good + "&paySystemId=undefined", good.replace("/oformleniezakaza/", "/other/"),
    good.replace("https:", "http:"), good.replace("pay.mock.invalid", "bank.mock.invalid"),
    "https://pay.mock.invalid/oformleniezakaza/&paymentId=undefined&access=undefined/",
  ]) {
    bitrix.link = { url };
    const pending = await post("/payment", { paymentToken: data.paymentToken });
    assert.equal(pending.status, 202, url);
    assert.equal(pending.data.ready, false);
    assert.equal(pending.data.paymentUrl, undefined);
  }
  assert.equal(bitrix.calls.includes("salescenter.payment.getPublicUrl"), true);
  assert.equal(bitrix.deals.get(data.dealId).STAGE_ID, "C40:NEW");
  bitrix.link = { url: "not-an-address", shortUrl: good };
  const reply = await post("/payment", { paymentToken: data.paymentToken });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.paymentUrl, good);
  assert.equal(bitrix.orders, 1);
});

test("fines block the server; temporary Bitrix errors retain fail-open policy", async () => {
  const bitrix = installBitrix();
  const data = input({ foreignPlate: true, plate: "A000AA77" });
  bitrix.fines = [{ id: 8, stageId: "UNPAID", ufCrm_6A428CDD7BD93: "А000АА77", opportunity: 5000 }];
  const blocked = await post("", data);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.fines.total, 5000);
  assert.equal(bitrix.orders, 0);
  bitrix.failFines = true;
  assert.equal((await post("", data)).status, 202);
});

test("promo retries with a changed start date cannot return the old payment", async () => {
  const bitrix = installBitrix();
  const tariffName = "Резиденты — взрослые · будни и выходные";
  const otherDate = new Date(Date.parse(calendar.minStartDate) + 86_400_000).toISOString().slice(0, 10);
  bitrix.reusable = {
    ID: 1001, OPPORTUNITY: 12000, BEGINDATE: calendar.minStartDate, UF_CRM_PARKING_TARIFF: tariffName,
    UF_CRM_6A427BE0EA767: "А000АА77", UF_CRM_PROMO_CODE: "AUDIT", UF_CRM_PARKING_EMAIL: email,
    UF_CRM_PARKING_PAYMENT_ID: 3001, UF_CRM_PARKING_PAYMENT_EXPIRES_AT: new Date(Date.now() + 60_000).toISOString(),
  };
  bitrix.deals.set(1001, { ...bitrix.reusable, CATEGORY_ID: 40, CONTACT_ID: 90, UF_CRM_PARKING_FULL_NAME: "Audit Test",
    UF_CRM_PARKING_PHONE: phone });
  const request = input({ tariffId: "client-all", promoCode: "AUDIT", startDate: otherDate, plate: "A000AA77" });
  const result = await post("", request);
  assert.equal(result.status, 409);
  assert.equal(result.data.paymentToken, undefined);
  assert.equal(bitrix.orders, 0);
  const matches = await post("", { ...request, startDate: calendar.minStartDate });
  assert.equal(matches.status, 202);
  assert.equal(matches.data.paymentId, 3001);
});

test("a fresh promo is reserved only after the deal has the payment ID", async () => {
  const bitrix = installBitrix();
  bitrix.price = 12000;
  bitrix.basket.price = 12000;
  bitrix.basket.name = "Парковочный абонемент · Резиденты — взрослые · будни и выходные";
  const { status, data } = await post("", input({ tariffId: "client-all", promoCode: "AUDIT" }));
  assert.equal(status, 202);
  assert.equal(Number(bitrix.deals.get(data.dealId).UF_CRM_PARKING_PAYMENT_ID), data.paymentId);
  assert.equal(bitrix.calls.filter(call => call === "reserve_vibecode").length, 1);
});

test("a late bank confirmation continues to update the same order", async () => {
  const bitrix = installBitrix();
  const { data: { dealId, paymentId, paymentToken } } = await post("", input());
  const expires = Math.floor(Date.now() / 1000) + 900;
  const signature = createHmac("sha256", process.env.BITRIX_PAYMENT_SIGNATURE_TOKEN)
    .update(`return|${paymentId}|${dealId}|${expires}`).digest("hex");
  for (let i = 0; i < 5; i++) {
    assert.equal((await post("/return-status", { dealId, paymentId, expires, signature })).data.paid, false);
  }
  bitrix.paid = true;
  assert.equal((await post("/return-status", { dealId, paymentId, expires, signature })).data.paid, true);
  assert.equal((await post("/status", { paymentToken })).data.paid, true);
  assert.equal(bitrix.orders, 1);
});

test("an active payment link for the same plate is offered before a new deal", async () => {
  const bitrix = installBitrix();
  const form = input();
  const created = await post("", form);
  assert.equal(created.status, 202);
  const activated = await post("/payment", { paymentToken: created.data.paymentToken });
  assert.equal(activated.status, 200);
  assert.equal(activated.data.ready, true);

  const lookup = await get(`/active-payment?plate=${encodeURIComponent(form.plate)}`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.found, true);
  assert.equal(lookup.data.dealId, created.data.dealId);
  assert.equal(lookup.data.paymentUrl, undefined);

  const otherBuyer = {
    ...form,
    attemptId: crypto.randomUUID(),
    firstName: "Other",
    lastName: "Buyer",
    email: "other-checkout@example.invalid",
    phone: "+70000000001",
  };
  const blocked = await post("", otherBuyer, "parking_checkout_browser=" + crypto.randomUUID());
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, "active_payment");
  assert.equal(blocked.data.activePayment.dealId, created.data.dealId);
  assert.equal(bitrix.deals.size, 1);

  const resumed = await post("/resume", { plate: form.plate, dealId: created.data.dealId });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.dealId, created.data.dealId);
  assert.equal(resumed.data.paymentId, created.data.paymentId);
  assert.equal(resumed.data.paymentUrl, activated.data.paymentUrl);
  assert.equal(typeof resumed.data.paymentToken, "string");

  const tomorrow = new Date(Date.parse(form.startDate) + 86_400_000).toISOString().slice(0, 10);
  const createdNew = await post("", {
    ...form, attemptId: crypto.randomUUID(), startDate: tomorrow, createNewPayment: true,
  });
  assert.equal(createdNew.status, 202);
  assert.notEqual(createdNew.data.dealId, created.data.dealId);
  assert.equal(bitrix.deals.size, 2);
});

test("basket with a duplicate row never yields a checkout token", async () => {
  const bitrix = installBitrix();
  bitrix.duplicateBasket = true;
  const data = input();
  assert.equal((await post("", data)).status, 502);
  bitrix.duplicateBasket = false;
  assert.equal((await post("", data)).status, 202);
  assert.equal(bitrix.orders, 1);
});
