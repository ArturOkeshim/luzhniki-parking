import { NextRequest, NextResponse } from "next/server";
import { findActiveParkingPaymentByPlate } from "@/app/lib/parking-bitrix";
import { parkingPlateFromRequest } from "@/app/lib/parking-plate-request";

export const dynamic = "force-dynamic";

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: NextRequest) {
  const parsed = parkingPlateFromRequest({
    plate: request.nextUrl.searchParams.get("plate"),
    foreignPlate: request.nextUrl.searchParams.get("foreignPlate") === "1",
  });
  if ("error" in parsed) return json({ error: parsed.error }, 400);

  try {
    const active = await findActiveParkingPaymentByPlate(parsed.plate);
    if (!active) return json({ found: false, plate: parsed.plate });
    return json({
      found: true,
      plate: parsed.plate,
      dealId: active.dealId,
      paymentId: active.paymentId,
      expiresAt: active.expiresAt,
      price: active.price,
      startDate: active.startDate,
      tariffName: active.tariffName,
    });
  } catch (error) {
    console.error(
      "PARKING_ACTIVE_PAYMENT_LOOKUP_ERROR",
      error instanceof Error ? error.message : String(error),
    );
    return json({ error: "Не удалось проверить текущую оплату по автомобилю." }, 502);
  }
}
