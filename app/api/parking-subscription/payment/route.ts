import { NextRequest, NextResponse } from "next/server";
import { activateParkingPayment, parkingPaymentState } from "@/app/lib/parking-bitrix";
import { deferParkingPaymentUrl } from "@/app/lib/parking-payment-url";
import { ParkingPaymentToken, verifyToken } from "@/app/lib/tokens";

export const dynamic = "force-dynamic";

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as { paymentToken?: string };
    const checkout = await verifyToken<ParkingPaymentToken>(body.paymentToken ?? "", "parking-payment");
    if (Date.now() >= checkout.expiresAt) {
      return json({ error: "Срок ссылки истёк. Проверьте статус этой заявки перед повторной оплатой.", expired: true }, 410);
    }
    // Older checkout tokens may not contain the order ID.
    const orderId = checkout.orderId ?? (await parkingPaymentState(checkout.paymentId)).orderId;
    const paymentUrl = await deferParkingPaymentUrl({
      dealId: checkout.dealId,
      orderId,
      paymentId: checkout.paymentId,
      expiresAt: checkout.expiresAt,
    });
    if (!paymentUrl) return json({ ready: false, expiresAt: checkout.expiresAt }, 202);
    const activation = await activateParkingPayment(checkout.dealId, checkout.paymentId, paymentUrl);
    if (activation !== "ready") {
      return json({ ready: false, paid: activation === "paid", expired: activation === "expired" }, 202);
    }
    return json({ ready: true, paymentUrl, expiresAt: checkout.expiresAt });
  } catch (error) {
    console.error("PARKING_PAYMENT_LINK_ERROR", error);
    return json({ error: "Не удалось получить ссылку на оплату. Повторяем проверку этого платежа." }, 502);
  }
}
