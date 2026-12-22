import { readFileSync } from "node:fs";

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

const fields = await bitrix("crm.deal.fields");
console.log("ORIGINATOR_ID есть:", Boolean(fields.ORIGINATOR_ID));
console.log("ORIGIN_ID есть:", Boolean(fields.ORIGIN_ID));

if (!process.argv.includes("--write-test-deal")) {
  console.log("Для записи тестовой сделки добавьте --write-test-deal");
  process.exit(0);
}

const originId = `test-${Date.now()}`;
const title = `TEST ORIGIN KEY ${originId}`;
const dealId = await bitrix("crm.deal.add", {
  fields: {
    TITLE: title,
    CATEGORY_ID: Number(env.B24_PARKING_CATEGORY_ID || 40),
    ORIGINATOR_ID: "parking-site-origin-check",
    ORIGIN_ID: originId,
    OPENED: "N",
  },
});
console.log("Создана тестовая сделка:", dealId);
console.log("Название для поиска в воронке:", title);

const deal = await bitrix("crm.deal.get", { id: dealId });
console.log("Прочитанный ключ:", deal.ORIGINATOR_ID, deal.ORIGIN_ID);

const found = await bitrix("crm.deal.list", {
  filter: {
    CATEGORY_ID: Number(env.B24_PARKING_CATEGORY_ID || 40),
    ORIGINATOR_ID: "parking-site-origin-check",
    ORIGIN_ID: originId,
  },
  select: ["ID", "ORIGIN_ID"],
});
const rows = Array.isArray(found) ? found : [];
console.log("Поиск нашёл сделку:", rows.some((row) => Number(row.ID) === Number(dealId)));
console.log("Сделка оставлена в воронке, её можно открыть по номеру", dealId);

