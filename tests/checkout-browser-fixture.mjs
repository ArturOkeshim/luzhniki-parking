// Starts the development server with all external requests replaced in-process.
// No credentials or real Bitrix connection are used.
import { createHmac } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.env.LOCAL_NODE_PREVIEW = "true";
process.env.PARKING_CHECKOUT_STATE_DIR = ":memory:";
process.env.B24_WEBHOOK_URL = "https://checkout-fixture.invalid/rest/1/stub/";
process.env.B24_PORTAL_HOST = "checkout-fixture.invalid";
process.env.B24_PAYMENT_PUBLIC_HOST = "pay.luzhniki.ru";
process.env.VIBECODE_TRANSPORT = "direct";
process.env.BITRIX_PROMO_API_URL = "https://checkout-fixture.invalid/promo";
process.env.BITRIX_PROMO_API_TOKEN = "mock-promo-token";
process.env.BITRIX_PAYMENT_SIGNATURE_TOKEN = "mock-return-token";
process.env.APP_SESSION_SECRET = "mock-checkout-secret";

const realFetch = globalThis.fetch;
let reads = 0;
const respond = (result) => Response.json({ result });
const activeDeal = {
  ID: 883800,
  OPPORTUNITY: 15000,
  UF_CRM_6A427BE0EA767: "А111АА77",
  UF_CRM_PROMO_CODE: "",
  UF_CRM_PARKING_PAYMENT_ID: 6432,
  UF_CRM_PARKING_PAYMENT_URL: "https://pay.luzhniki.ru/oformleniezakaza/?orderId=2001&access=fixture-access&paymentId=6432",
  UF_CRM_PARKING_PAYMENT_EXPIRES_AT: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  UF_CRM_PARKING_PAYMENT_CONFIRMED: 0,
  UF_CRM_PARKING_PAYMENT_EXPIRED: 0,
  UF_CRM_DEAL_1782746372939: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
  UF_CRM_PARKING_TARIFF: "Посетители. Будни и выходные.",
  BEGINDATE: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
};

globalThis.fetch = async (target, options) => {
  const url = new URL(target instanceof Request ? target.url : target);
  if (url.hostname === "checkout-fixture.invalid") {
    if (url.pathname === "/promo") {
      const { action } = JSON.parse(options.body);
      if (action === "payment_status") return Response.json({ paid: ++reads >= 6, expired: false });
    }
    const method = url.pathname.split("/").at(-1).replace(/\.json$/u, "");
    if (method === "crm.item.list") {
      const body = options?.body ? new URLSearchParams(options.body) : new URLSearchParams();
      const plate = body.get("filter[ufCrm_6A428CDD7BD93]") || "";
      if (plate.includes("А000АА77") || plate.includes("A000AA77")) {
        return respond({ items: [{ id: 8, stageId: "PENDING", ufCrm_6A428CDD7BD93: "А000АА77", opportunity: 5000 }] });
      }
      return respond({ items: [] });
    }
    if (method === "crm.deal.list") return respond([activeDeal]);
    if (method === "sale.payment.get") return respond({ payment: { id: 6432, orderId: 2001, paid: "N" } });
    return Response.json({ error: "Unexpected fixture request" }, { status: 501 });
  }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("External network is disabled in this fixture");
  return realFetch(target, options);
};

const port = process.argv[2] ?? "4294";
const expires = Math.floor(Date.now() / 1000) + 3600;
const signature = createHmac("sha256", process.env.BITRIX_PAYMENT_SIGNATURE_TOKEN)
  .update(`return|3001|1001|${expires}`).digest("hex");
console.log(`TEST_RETURN http://127.0.0.1:${port}/parking-subscription?payment=verify&dealId=1001&paymentId=3001&exp=${expires}&sig=${signature}`);
console.log(`TEST_ACTIVE_PLATE А111АА77`);
const cli = resolve("node_modules/vinext/dist/cli.js");
process.argv = [process.execPath, cli, "dev", "--hostname", "127.0.0.1", "--port", port];
await import(pathToFileURL(cli).href);
