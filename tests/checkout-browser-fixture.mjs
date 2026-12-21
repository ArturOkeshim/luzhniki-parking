// Starts the development server with all external requests replaced in-process.
// No credentials or real Bitrix connection are used.
import { createHmac } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.env.LOCAL_NODE_PREVIEW = "true";
process.env.PARKING_CHECKOUT_STATE_DIR = ":memory:";
process.env.B24_WEBHOOK_URL = "https://checkout-fixture.invalid/rest/1/stub/";
process.env.B24_PORTAL_HOST = "checkout-fixture.invalid";
process.env.VIBECODE_TRANSPORT = "direct";
process.env.BITRIX_PROMO_API_URL = "https://checkout-fixture.invalid/promo";
process.env.BITRIX_PROMO_API_TOKEN = "mock-promo-token";
process.env.BITRIX_PAYMENT_SIGNATURE_TOKEN = "mock-return-token";

const realFetch = globalThis.fetch;
let reads = 0;
const respond = (result) => Response.json({ result });
globalThis.fetch = async (target, options) => {
  const url = new URL(target instanceof Request ? target.url : target);
  if (url.hostname === "checkout-fixture.invalid") {
    if (url.pathname === "/promo") {
      const { action } = JSON.parse(options.body);
      if (action === "payment_status") return Response.json({ paid: ++reads >= 6, expired: false });
    }
    if (url.pathname.endsWith("/crm.item.list.json")) {
      return respond({ items: [{ id: 8, stageId: "PENDING", ufCrm_6A428CDD7BD93: "А000АА77", opportunity: 5000 }] });
    }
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
const cli = resolve("node_modules/vinext/dist/cli.js");
process.argv = [process.execPath, cli, "dev", "--hostname", "127.0.0.1", "--port", port];
await import(pathToFileURL(cli).href);
