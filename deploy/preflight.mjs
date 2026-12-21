const required = [
  "B24_WEBHOOK_URL",
  "BITRIX_PROMO_API_URL",
  "BITRIX_PROMO_API_TOKEN",
  "BITRIX_PAYMENT_SIGNATURE_TOKEN",
  "APP_SESSION_SECRET",
];

for (const name of required) {
  const value = String(process.env[name] ?? "").trim();
  if (!value || value.includes("CHANGE_ME")) {
    console.error(`Не заполнена обязательная настройка ${name}.`);
    process.exit(1);
  }
}

const apiUrl = new URL(process.env.BITRIX_PROMO_API_URL);
if (apiUrl.protocol !== "https:") {
  console.error("BITRIX_PROMO_API_URL должен использовать HTTPS.");
  process.exit(1);
}

const finesPaymentUrl = new URL(process.env.FINES_PAYMENT_URL ?? "");
if (finesPaymentUrl.protocol !== "https:") {
  console.error("FINES_PAYMENT_URL должен использовать HTTPS.");
  process.exit(1);
}

for (const name of ["B24_ENTITY_TYPE_ID", "B24_FINES_CATEGORY_ID"]) {
  const value = Number(process.env[name]);
  if (!Number.isSafeInteger(value) || value <= 0) {
    console.error(`${name} должен содержать положительный целочисленный ID.`);
    process.exit(1);
  }
}

const webhookUrl = new URL(process.env.B24_WEBHOOK_URL);
if (
  webhookUrl.protocol !== "https:" ||
  !/^\/rest\/\d+\/[^/]+\/?$/u.test(webhookUrl.pathname)
) {
  console.error("B24_WEBHOOK_URL должен быть базовым URL входящего REST-вебхука Bitrix24.");
  process.exit(1);
}

const vibeCodeTransport = String(process.env.VIBECODE_TRANSPORT ?? "direct")
  .trim()
  .toLowerCase();
if (vibeCodeTransport === "cloud") {
  const vibeCodeApiKey = String(process.env.VIBECODE_API_KEY ?? "").trim();
  if (vibeCodeApiKey.length < 16) {
    console.error("Для VIBECODE_TRANSPORT=cloud нужен действующий VIBECODE_API_KEY.");
    process.exit(1);
  }
}

if (process.env.BITRIX_PROMO_API_TOKEN.trim().length < 16) {
  console.error("BITRIX_PROMO_API_TOKEN слишком короткий.");
  process.exit(1);
}

if (process.env.BITRIX_PAYMENT_SIGNATURE_TOKEN.trim().length < 16) {
  console.error("BITRIX_PAYMENT_SIGNATURE_TOKEN слишком короткий.");
  process.exit(1);
}

if (process.env.APP_SESSION_SECRET.trim().length < 32) {
  console.error("APP_SESSION_SECRET должен содержать не менее 32 символов.");
  process.exit(1);
}

console.log("Настройки сервера проверены.");
