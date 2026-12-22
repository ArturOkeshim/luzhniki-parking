import { NextRequest, NextResponse } from "next/server";
import { findActiveParkingPaymentByPlate } from "@/app/lib/parking-bitrix";
import { parkingPlateFromRequest } from "@/app/lib/parking-plate-request";
import { ParkingPaymentToken, signToken } from "@/app/lib/tokens";

export const dynamic = "force-dynamic";

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as {
      plate?: string;
      foreignPlate?: boolean;
      dealId?: number;
    };
    const parsed = parkingPlateFromRequest(body);
    if ("error" in parsed) return json({ error: parsed.error }, 400);
    const dealId = Number(body.dealId ?? 0);
    if (!Number.isSafeInteger(dealId) || dealId <= 0) {
      return json({ error: "Не удалось определить заявку для оплаты." }, 400);
    }

    const active = await findActiveParkingPaymentByPlate(parsed.plate);
    if (!active || active.dealId !== dealId) {
      return json({ error: "Активная оплата по этому автомобилю уже недоступна. Можно оформить новую заявку." }, 409);
    }

    const paymentToken = await signToken({
      purpose: "parking-payment",
      dealId: active.dealId,
      orderId: active.orderId,
      paymentId: active.paymentId,
      promoCode: active.promoCode,
      expiresAt: active.expiresAt,
      exp: active.expiresAt + 24 * 60 * 60 * 1000,
    } satisfies ParkingPaymentToken);

    return json({
      created: true,
      reused: true,
      pending: true,
      dealId: active.dealId,
      paymentId: active.paymentId,
      paymentToken,
      paymentUrl: active.paymentUrl,
      expiresAt: active.expiresAt,
      price: active.price,
    });
  } catch (error) {
    console.error(
      "PARKING_ACTIVE_PAYMENT_RESUME_ERROR",
      error instanceof Error ? error.message : String(error),
    );
    return json({ error: "Не удалось открыть текущую оплату. Попробуйте ещё раз." }, 502);
  }
}
