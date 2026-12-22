import { readFileSync } from "node:fs";

const dealId = Number(process.argv[2]);
if (!Number.isSafeInteger(dealId) || dealId <= 0) {
  console.error("Укажите номер сделки: node scripts/inspect-deal.mjs 883800");
  process.exit(1);
}

const env = Object.fromEntries(
  readFileSync(".env.production", "utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && line.includes("="))
    .map((line) => {
      const eq = line.indexOf("=");
      return [line.slice(0, eq), line.slice(eq + 1).trim().replace(/^['"]|['"]$/gu, "")];
    }),
);

const webhook = env.B24_WEBHOOK_URL.endsWith("/")
  ? env.B24_WEBHOOK_URL
  : `${env.B24_WEBHOOK_URL}/`;

async function bitrix(method, body = {}) {
  const response = await fetch(`${webhook}${method}.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (data.error) throw new Error(`${method}: ${data.error_description || data.error}`);
  return data.result;
}

function redactUrl(value) {
  if (!value) return value ?? null;
  try {
    const url = new URL(String(value));
    if (url.searchParams.has("access")) url.searchParams.set("access", "[скрыто]");
    return url.toString();
  } catch {
    return "[некорректный URL]";
  }
}

const deal = await bitrix("crm.deal.get", { id: dealId });
const interesting = [
  "ID", "TITLE", "STAGE_ID", "CATEGORY_ID", "OPPORTUNITY", "CURRENCY_ID", "CONTACT_ID",
  "BEGINDATE", "CLOSEDATE", "DATE_CREATE", "DATE_MODIFY", "COMMENTS", "ORIGINATOR_ID",
  "ORIGIN_ID", "UF_CRM_6A427BE0EA767", "UF_CRM_PROMO_CODE", "UF_CRM_PROMO_APPLIED",
  "UF_CRM_PARKING_EMAIL", "UF_CRM_PARKING_PHONE", "UF_CRM_PARKING_FULL_NAME", "UF_CRM_PARKING_TARIFF",
  "UF_CRM_PARKING_PAYMENT_ID", "UF_CRM_PARKING_PAYMENT_URL", "UF_CRM_PARKING_PAYMENT_EXPIRES_AT",
  "UF_CRM_PARKING_PAYMENT_CONFIRMED", "UF_CRM_PARKING_PAYMENT_EXPIRED", "UF_CRM_PARKING_PAID_AT",
  "UF_CRM_DEAL_1782746372939",
];

const picked = {};
for (const key of interesting) {
  let value = deal[key] ?? null;
  if (key === "UF_CRM_PARKING_PAYMENT_URL") value = redactUrl(value);
  picked[key] = value;
}

console.log(JSON.stringify(picked, null, 2));

const paymentId = Number(deal.UF_CRM_PARKING_PAYMENT_ID || 0);
if (paymentId > 0) {
  const payment = await bitrix("sale.payment.get", { id: paymentId });
  const row = payment.payment || payment;
  console.log(JSON.stringify({
    paymentId: row.id ?? row.ID ?? paymentId,
    orderId: row.orderId ?? row.ORDER_ID ?? null,
    paid: row.paid ?? row.PAID ?? null,
    sum: row.sum ?? row.SUM ?? null,
    paySystemId: row.paySystemId ?? row.PAY_SYSTEM_ID ?? null,
    datePaid: row.datePaid ?? row.DATE_PAID ?? null,
  }, null, 2));
} else {
  console.log(JSON.stringify({ payment: null }, null, 2));
}
