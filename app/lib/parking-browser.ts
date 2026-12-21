import { NextRequest, NextResponse } from "next/server";

const COOKIE_NAME = "parking_checkout_browser";

export function parkingBrowserId(request: NextRequest): string {
  const value = request.cookies.get(COOKIE_NAME)?.value ?? "";
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(value) ? value : "";
}

export function rememberParkingBrowser(request: NextRequest, response: NextResponse, browserId: string) {
  response.cookies.set(COOKIE_NAME, browserId, {
    httpOnly: true,
    sameSite: "lax",
    secure: request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https",
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
  });
  return response;
}
