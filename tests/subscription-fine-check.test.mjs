import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  formatRussianPlateInput,
  isRussianPlateValid,
  normalizeRussianPlate,
} from "../app/lib/parking-plate.ts";

test("accepts Russian plates typed with Cyrillic, Latin or mixed lookalike letters", () => {
  for (const value of ["А000АА77", "A000AA77", "a000aa77", "A000АA77", " A-000-AA-77 "]) {
    assert.equal(normalizeRussianPlate(value), "А000АА77");
    assert.equal(formatRussianPlateInput(value), "А000АА77");
    assert.equal(isRussianPlateValid(value), true);
  }
});

test("checks the Russian plate for fines without mutating Bitrix", async () => {
  const [component, route, library] = await Promise.all([
    readFile(new URL("../app/parking-subscription/ParkingSubscription.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/parking-subscription/fines/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/lib/parking-fines.ts", import.meta.url), "utf8"),
  ]);

  assert.match(component, /\/api\/parking-subscription\/fines\?plate=/);
  assert.match(component, /Перейти к оплате штрафов/);
  assert.match(component, /fineCheck\.status === "found"/);
  assert.match(route, /listParkingFinesByPlate\(plate\)/);
  assert.match(route, /items\.filter\(isOutstandingParkingFine\)/);
  assert.doesNotMatch(route, /update|modify|move/i);
  assert.match(library, /crm\.item\.list/);
  assert.doesNotMatch(library, /crm\.item\.update/);
});

test("keeps retrying the same payment when Bitrix delays the public link", async () => {
  const [bitrix, paymentUrl, orderRoute, paymentRoute, component, transport] = await Promise.all([
    readFile(new URL("../app/lib/bitrix.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/lib/parking-payment-url.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/parking-subscription/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/parking-subscription/payment/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/parking-subscription/ParkingSubscription.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/lib/vibecode.ts", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(bitrix, /getPublicPaymentUrl[\s\S]*catch\s*\{/);
  assert.match(paymentUrl, /deferParkingPaymentUrl/);
  assert.match(paymentUrl, /PARKING_PAYMENT_LINK_DEFERRED/);
  assert.doesNotMatch(orderRoute, /deferParkingPaymentUrl|paymentLinkMs/);
  assert.match(bitrix, /getPublicUrl[\s\S]*timeoutMs:\s*3_000/);
  assert.match(orderRoute, /buyerPropertiesVerified === true\) return/);
  assert.match(paymentRoute, /deferParkingPaymentUrl/);
  assert.match(transport, /runtimeValue\("VIBECODE_TRANSPORT", "direct"\)/);
  assert.match(transport, /return directBitrixRequest<T>\(path, options\)/);
  assert.match(component, /повторный заказ создавать не нужно/);
  assert.match(component, /window\.setInterval\(checkPaymentLink, 1000\)/);
  assert.match(component, /paymentWaiting && paymentMessage/);
  assert.match(component, /paymentStatusTop/);
  assert.ok(
    component.indexOf("paymentStatusTop") < component.indexOf("styles.intro"),
    "active payment notice should appear above the form heading",
  );
});

test("offers the existing plate payment before creating a new checkout", async () => {
  const [component, lookupRoute, resumeRoute, orderRoute, library] = await Promise.all([
    readFile(new URL("../app/parking-subscription/ParkingSubscription.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/parking-subscription/active-payment/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/parking-subscription/resume/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/parking-subscription/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/lib/parking-bitrix.ts", import.meta.url), "utf8"),
  ]);

  assert.match(component, /\/api\/parking-subscription\/active-payment\?/);
  assert.match(component, /По этому автомобилю уже есть активная оплата/);
  assert.match(component, /Перейти к оплате/);
  assert.match(component, /Создать новую заявку/);
  assert.match(component, /createNewPayment/);
  assert.match(lookupRoute, /findActiveParkingPaymentByPlate/);
  assert.doesNotMatch(lookupRoute, /paymentUrl/);
  assert.match(resumeRoute, /findActiveParkingPaymentByPlate/);
  assert.match(orderRoute, /code: "active_payment"/);
  assert.match(orderRoute, /createNewPayment/);
  assert.match(library, /UF_CRM_PARKING_PAYMENT_URL/);
});

test("pins the current tariff name to the Bitrix basket and verifies it", async () => {
  const [library, route] = await Promise.all([
    readFile(new URL("../app/lib/parking-bitrix.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/parking-subscription/route.ts", import.meta.url), "utf8"),
  ]);
  const productNameLine = route
    .split("\n")
    .find((line) => line.includes("const productName ="));

  assert.match(library, /sale\.basketitem\.update/);
  assert.match(library, /bitrixBatchRequest/);
  assert.match(library, /batch\.basket\?\.basketItem\?\.id/);
  assert.match(library, /fields:\s*\{\s*name:\s*input\.productName,\s*quantity:\s*1\s*\}/);
  assert.match(route, /reference:\s*attemptId/);
  assert.match(library, /String\(row\?\.name \?\? ""\)\.trim\(\) !== expectedName\.trim\(\)/);
  assert.match(route, /verifyParkingOrderBasket\(payment\.orderId, productId, tariff\.price, productName\)/);
  assert.match(productNameLine ?? "", /Парковочный абонемент · \$\{tariff\.name\}/);
  assert.doesNotMatch(productNameLine ?? "", /tariff\.price|₽/);
});
