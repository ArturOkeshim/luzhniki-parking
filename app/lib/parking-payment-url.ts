import { getPublicPaymentUrl } from "./bitrix";

/**
 * Request Bitrix's public Sales Center page. This is the branded
 * pay.luzhniki.ru order page where the visitor accepts the payment consent
 * and only then proceeds to the bank.
 */
export async function createParkingPaymentUrl(input: {
  dealId: number;
  orderId: number;
  paymentId: number;
  expiresAt: number;
}): Promise<string> {
  if (
    !Number.isInteger(input.dealId) ||
    input.dealId <= 0 ||
    !Number.isInteger(input.paymentId) ||
    input.paymentId <= 0 ||
    !Number.isFinite(input.expiresAt)
  ) {
    throw new Error("Некорректные данные платежа");
  }

  return getPublicPaymentUrl(input.paymentId, input.orderId);
}

/**
 * Creating the order must not fail only because Bitrix has not returned the
 * public link yet or is temporarily unavailable. The client keeps the signed
 * token and retries the same payment through the dedicated payment endpoint.
 */
export async function deferParkingPaymentUrl(input: {
  dealId: number;
  orderId: number;
  paymentId: number;
  expiresAt: number;
}): Promise<string> {
  try {
    return await createParkingPaymentUrl(input);
  } catch (error) {
    console.error(
      "PARKING_PAYMENT_LINK_DEFERRED",
      JSON.stringify({
        dealId: input.dealId,
        paymentId: input.paymentId,
        name: error instanceof Error ? error.name : "UnknownError",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return "";
  }
}
