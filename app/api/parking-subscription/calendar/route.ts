import { NextRequest, NextResponse } from "next/server";
import { parkingCalendarWindow } from "@/app/lib/parking-dates";
import { parkingBrowserId, rememberParkingBrowser } from "@/app/lib/parking-browser";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const response = NextResponse.json(
    parkingCalendarWindow(),
    { headers: { "Cache-Control": "no-store, no-cache, must-revalidate" } },
  );
  return parkingBrowserId(request) ? response : rememberParkingBrowser(request, response, crypto.randomUUID());
}
