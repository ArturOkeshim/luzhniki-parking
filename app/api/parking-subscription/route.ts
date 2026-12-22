import { NextRequest, NextResponse } from "next/server";
import { createHmac } from "node:crypto";
import { requiredRuntimeValue, runtimeValue } from "@/app/lib/config";
import { cleanEmail, cleanName } from "@/app/lib/input";
import { CheckoutAttemptError, withParkingCheckoutAttempt } from "@/app/lib/parking-checkout-attempt";
import { parkingBrowserId, rememberParkingBrowser } from "@/app/lib/parking-browser";
import {
  createParkingDeal,
  createParkingPayment,
  findActiveParkingPaymentByPlate,
  findReusableParkingPayment,
  parkingProductId,
  saveParkingPayment,
  setParkingDealProduct,
  setParkingOrderBuyerProperties,
  verifyParkingOrderBasket,
} from "@/app/lib/parking-bitrix";
import { isOutstandingParkingFine, listParkingFinesByPlate, parkingFineAmount, parkingFinesPaymentUrl } from "@/app/lib/parking-fines";
import {
  formatForeignPlateInput,
  isForeignPlateValid,
  isRussianPlateValid,
  normalizeRussianPlate,
} from "@/app/lib/parking-plate";
import {
  isParkingTariffId,
  PARKING_TARIFFS,
  ParkingTariffId,
} from "@/app/lib/parking-tariffs";
import {
  assertSafeParkingDealContact,
  upsertParkingContact,
} from "@/app/lib/payment-contact";
import { normalizeRussianPhone } from "@/app/lib/phone";
import { addIsoDays, parkingCalendarWindow } from "@/app/lib/parking-dates";
import { promoApiRequest } from "@/app/lib/promo-api";
import { ParkingPaymentToken, signToken } from "@/app/lib/tokens";
import { VibeCodeError } from "@/app/lib/vibecode";

export const dynamic = "force-dynamic";

type OrderBody = {
  attemptId?: string;
  replacePaymentId?: number;
  lastName?: string;
  firstName?: string;
  patronymic?: string;
  fullName?: string;
  email?: string;
  phone?: string;
  plate?: string;
  startDate?: string;
  tariffId?: ParkingTariffId;
  promoCode?: string;
  foreignPlate?: boolean;
  personalDataConsent?: boolean;
  offerAccepted?: boolean;
  marketingConsent?: boolean;
  createNewPayment?: boolean;
};

type CheckedPromo = {
  valid?: boolean;
  price?: number;
  tariffId?: string;
  group?: string;
  productId?: number | string;
};

type PaymentTimings = Record<string, number>;

type BindOrderResult = {
  bound?: boolean;
  buyerPropertiesVerified?: boolean;
};

async function timed<T>(
  timings: PaymentTimings,
  label: string,
  operation: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await operation();
  } finally {
    timings[label] = (timings[label] ?? 0) + (Date.now() - startedAt);
  }
}

function logPaymentTimings(
  timings: PaymentTimings,
  requestStartedAt: number,
  details: Record<string, unknown> = {},
) {
  console.info(
    "PARKING_PAYMENT_TIMINGS",
    JSON.stringify({ totalMs: Date.now() - requestStartedAt, ...timings, ...details }),
  );
}

async function bindParkingOrder(input: {
  dealId: number;
  orderId: number;
  paymentId: number;
  fullName: string;
  email: string;
  phone: string;
}): Promise<void> {
  const result = await promoApiRequest<BindOrderResult>("bind_vibecode_order", input);
  if (result?.bound !== true) {
    throw new Error("Bitrix не подтвердил связь заказа со сделкой");
  }
  if (result.buyerPropertiesVerified === true) return;
  if (result.buyerPropertiesVerified === undefined) {
    console.warn(
      "PARKING_ORDER_BINDING_LEGACY_RESPONSE",
      JSON.stringify({
        dealId: input.dealId,
        orderId: input.orderId,
        paymentId: input.paymentId,
      }),
    );
  }
  await setParkingOrderBuyerProperties(input.orderId, {
    fullName: input.fullName,
    email: input.email,
    phone: input.phone,
  });
}

const TARIFF_GROUPS: Record<ParkingTariffId, string> = {
  standard: "ST15",
  "client-all": "CL12",
  "client-weekdays": "CL08",
  "parent-all": "PA08",
  "parent-weekdays": "PA06",
  "friendship-parent-all": "DR08",
  "friendship-parent-weekdays": "DR06",
  test: "TS10",
};

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: NextRequest) {
  const requestStartedAt = Date.now();
  const timings: PaymentTimings = {};
  let step = "request";
  let attemptId = "";
  let creating = false;
  const browserId = parkingBrowserId(request);
  const currentBrowserId = browserId || crypto.randomUUID();
  try {
    const body = (await request.json()) as OrderBody;
    attemptId = String(body.attemptId ?? "").toLowerCase();
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(attemptId)) {
      return json({ error: "Не удалось определить номер заявки. Обновите страницу." }, 400);
    }
    const legacyName = cleanName(body.fullName);
    const legacyParts = legacyName.split(" ").filter(Boolean);
    const lastName = cleanName(body.lastName ?? legacyParts[0]);
    const firstName = cleanName(body.firstName ?? legacyParts[1]);
    const patronymic = cleanName(body.patronymic ?? legacyParts.slice(2).join(" "));
    const fullName = [lastName, firstName, patronymic].filter(Boolean).join(" ");
    const email = cleanEmail(body.email);
    const phone = normalizeRussianPhone(body.phone);
    const foreignPlate = body.foreignPlate === true && !isRussianPlateValid(body.plate);
    const plate = foreignPlate
      ? formatForeignPlateInput(body.plate)
      : normalizeRussianPlate(body.plate);
    const startDate = String(body.startDate ?? "");
    const tariffId = isParkingTariffId(body.tariffId) ? body.tariffId : null;
    const promoCode = String(body.promoCode ?? "")
      .trim()
      .toUpperCase()
      .replace(/\s+/gu, "");
    const personalDataConsent = body.personalDataConsent === true;
    const offerAccepted = body.offerAccepted === true;
    const marketingConsent = body.marketingConsent === true;
    const createNewPayment = body.createNewPayment === true;

    if (
      lastName.length < 2 ||
      firstName.length < 2 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ||
      !/^\+7\d{10}$/u.test(phone)
    ) {
      return json({ error: "Проверьте имя, фамилию, телефон и электронную почту." }, 400);
    }
    if (foreignPlate ? !isForeignPlateValid(plate) : !isRussianPlateValid(plate)) {
      return json(
        {
          error: foreignPlate
            ? "Введите иностранный номер без пробелов."
            : "Введите госномер в формате А000АА77 или А000АА777. Буквы можно вводить русскими или английскими.",
        },
        400,
      );
    }
    if (!personalDataConsent || !offerAccepted) {
      return json({ error: "Подтвердите согласие на обработку персональных данных и принятие публичной оферты." }, 400);
    }
    if (!tariffId || !/^\d{4}-\d{2}-\d{2}$/u.test(startDate) || addIsoDays(startDate, 0) !== startDate) {
      return json({ error: "Выберите корректный тариф и дату старта." }, 400);
    }

    const tariff = PARKING_TARIFFS[tariffId];
    const productName = `Парковочный абонемент · ${tariff.name}`;
    if (startDate < tariff.activeFrom) {
      return json(
        {
          error: `Этот тариф действует для даты старта не ранее ${tariff.activeFrom
            .split("-")
            .reverse()
            .join(".")}.`,
        },
        400,
      );
    }

    if (!promoCode && tariffId !== "standard") {
      return json({ error: "Для льготного тарифа нужен промокод." }, 400);
    }

    const identity = { firstName, lastName, patronymic, phone, email };
    const secret = runtimeValue("APP_SESSION_SECRET") || requiredRuntimeValue("BITRIX_PROMO_API_TOKEN");
    const legacyFingerprint = createHmac("sha256", secret)
      .update(JSON.stringify([identity, plate, foreignPlate, startDate, tariffId, tariff.price, promoCode, marketingConsent]))
      .digest("hex");
    const purchaseKey = createHmac("sha256", secret)
      .update(JSON.stringify(["parking-purchase-v1", firstName.toLocaleLowerCase("ru-RU"),
        lastName.toLocaleLowerCase("ru-RU"), patronymic.toLocaleLowerCase("ru-RU"),
        phone, email, plate, startDate, tariffId, promoCode]))
      .digest("hex");
    const replacePaymentId = Number.isSafeInteger(body.replacePaymentId) && Number(body.replacePaymentId) > 0
      ? Number(body.replacePaymentId) : 0;

    const response = await withParkingCheckoutAttempt({
      id: attemptId, browserId: currentBrowserId, purchaseKey, legacyFingerprint,
    }, async (state, save, reset) => {
      attemptId = state.reference ?? attemptId;
      if (state.dealId && state.payment && state.ready) {
        step = "check-existing-payment";
        const status = await timed(timings, "existingPaymentStatusMs", () =>
          promoApiRequest<{ paid?: boolean; expired?: boolean }>("payment_status", {
            dealId: state.dealId, paymentId: state.payment?.paymentId,
          })
        );
        if (status.paid === true) {
          return json({ paid: true, dealId: state.dealId }, 200);
        }
        if (replacePaymentId === state.payment.paymentId) {
          if (status.paid !== false || status.expired !== true || Date.now() < state.payment.expiresAt) {
            return json({ error: "Предыдущая оплата ещё не закрыта. Продолжайте проверять её статус." }, 409);
          }
          attemptId = crypto.randomUUID();
          reset(attemptId);
        }
      }
      if (state.payment && !state.ready && Date.now() >= state.payment.expiresAt) {
        return json({
          error: "Срок незавершённой заявки истёк. Чтобы не создать дубль, обратитесь в поддержку.",
          code: "attempt_uncertain", reference: attemptId,
        }, 409);
      }
      const retrying = Boolean(state.dealId || state.payment);
      if (!retrying) {
        const { minStartDate, maxStartDate } = parkingCalendarWindow();
        if (startDate < minStartDate || startDate > maxStartDate) {
          return json({ error: "Выберите корректный тариф и дату старта." }, 400);
        }
        if (!foreignPlate) {
          step = "fines";
          const fines = await timed(timings, "finesMs", () => listParkingFinesByPlate(plate)).catch((error) => {
            // Keep the agreed fail-open behavior if the fines service is temporarily unavailable.
            console.warn("PARKING_CHECKOUT_FINES_UNAVAILABLE", error instanceof Error ? error.name : "UnknownError");
            return [];
          });
          const outstanding = fines.filter(isOutstandingParkingFine);
          if (outstanding.length) {
            return json({
              error: "Перед оформлением абонемента оплатите найденные штрафы.",
              fines: {
                outstandingCount: outstanding.length,
                total: outstanding.reduce((sum, fine) => sum + parkingFineAmount(fine), 0),
                paymentPageUrl: parkingFinesPaymentUrl(plate),
              },
            }, 409);
          }
        }
        if (!createNewPayment) {
          step = "active-payment-lookup";
          const active = await timed(timings, "activePaymentLookupMs", () =>
            findActiveParkingPaymentByPlate(plate)
          );
          if (active) {
            return json({
              error: "По этому автомобилю уже есть активная оплата.",
              code: "active_payment",
              activePayment: {
                dealId: active.dealId,
                paymentId: active.paymentId,
                expiresAt: active.expiresAt,
                price: active.price,
                startDate: active.startDate,
                tariffName: active.tariffName,
              },
            }, 409);
          }
        }
      }

      let promoGroup = TARIFF_GROUPS[tariffId];
      let productIdFromPromo = 0;
      if (promoCode && !state.dealId) {
        step = "promo-check-and-reuse";
        const [reuseResult, checkResult] = await Promise.allSettled([
          timed(timings, "paymentReuseMs", () => findReusableParkingPayment({
            promoCode,
            plate,
            email,
            price: tariff.price,
          })),
          timed(timings, "promoCheckMs", () =>
            promoApiRequest<CheckedPromo>("check", { code: promoCode })
          ),
        ]);
        if (reuseResult.status === "rejected") throw reuseResult.reason;
        const reusable = reuseResult.value;
        if (reusable) {
          step = "reused-deal-contact";
          await timed(timings, "contactGuardMs", () => assertSafeParkingDealContact(reusable.dealId, identity));
          if (reusable.startDate !== startDate || reusable.tariffName !== tariff.name) {
            return json({
              error: reusable.startDate
                ? `У промокода уже есть неоплаченная заявка с датой старта ${reusable.startDate.split("-").reverse().join(".")}. Выберите прежнюю дату, чтобы продолжить, или дождитесь истечения срока оплаты, чтобы изменить её.`
                : "У промокода уже есть неоплаченная заявка с другими параметрами. Дождитесь истечения срока её оплаты.",
            }, 409);
          }
          if (checkResult.status === "fulfilled" &&
              (checkResult.value.valid !== true || Number(checkResult.value.price) !== tariff.price ||
               checkResult.value.tariffId !== tariffId)) {
            return json({ error: "Промокод не соответствует выбранному тарифу." }, 409);
          }
          if (checkResult.status === "rejected" && (!(checkResult.reason instanceof Error) ||
              checkResult.reason.message !== "Промокод уже зарезервирован для оплаты.")) {
            throw checkResult.reason;
          }
          await timed(timings, "paymentBindMs", () =>
            bindParkingOrder({ ...reusable, fullName, email, phone })
          );
          const reservation = await promoApiRequest("reserve_vibecode", {
            code: promoCode, tariffId, dealId: reusable.dealId, paymentId: reusable.paymentId,
          });
          if (reservation.reserved !== true) throw new Error("Bitrix не подтвердил резервирование промокода");
          save({
            dealId: reusable.dealId,
            payment: { orderId: reusable.orderId, paymentId: reusable.paymentId, expiresAt: reusable.expiresAt },
            productSaved: true, paymentSaved: true, orderBound: true, promoReserved: true, ready: true,
          });
          const paymentToken = await signToken({
            purpose: "parking-payment",
            dealId: reusable.dealId,
            orderId: reusable.orderId,
            paymentId: reusable.paymentId,
            promoCode,
            expiresAt: reusable.expiresAt,
            exp: reusable.expiresAt + 24 * 60 * 60 * 1000,
          } satisfies ParkingPaymentToken);
          logPaymentTimings(timings, requestStartedAt, { reused: true, dealId: reusable.dealId, paymentId: reusable.paymentId });
          return json({ created: true, reused: true, pending: true, dealId: reusable.dealId,
            paymentId: reusable.paymentId, paymentToken, expiresAt: reusable.expiresAt, price: tariff.price }, 202);
        }

        if (checkResult.status === "rejected") throw checkResult.reason;
        const checked = checkResult.value;
        if (checked.valid !== true || Number(checked.price) !== tariff.price || String(checked.tariffId ?? "") !== tariffId) {
          return json({ error: "Промокод не соответствует выбранному тарифу." }, 409);
        }
        promoGroup = String(checked.group ?? promoGroup);
        productIdFromPromo = Number(checked.productId ?? 0);

      }

      step = "checkout-pipeline";
      if (state.ready && state.dealId && state.payment) {
        const payment = state.payment;
        const paymentToken = await signToken({
          purpose: "parking-payment", dealId: state.dealId, orderId: payment.orderId, paymentId: payment.paymentId,
          promoCode, expiresAt: payment.expiresAt, exp: payment.expiresAt + 24 * 60 * 60 * 1000,
        } satisfies ParkingPaymentToken);
        return json({ created: true, reused: true, pending: true, dealId: state.dealId,
          paymentId: payment.paymentId, paymentToken, expiresAt: payment.expiresAt, price: tariff.price }, 202);
      }
      const [productId, contactId] = await Promise.all([
        state.productId ?? (Number.isSafeInteger(productIdFromPromo) && productIdFromPromo > 0
          ? productIdFromPromo : timed(timings, "productLookupMs", () => parkingProductId(promoGroup))),
        state.contactId ?? timed(timings, "contactMs", () => upsertParkingContact(identity)),
      ]);
      save({ productId, contactId });
      const dealId = state.dealId ?? await timed(timings, "dealMs", () => createParkingDeal({
          reference: attemptId,
            contactId,
            fullName,
            email,
            phone,
            plate,
            foreignPlate,
            startDate,
            tariffId,
            tariffName: tariff.name,
            rateId: tariff.rateId,
            days: tariff.days,
            limit: tariff.limit,
            accessHours: tariff.accessHours,
            eligibility: tariff.eligibility,
            durationDays: tariff.durationDays,
            price: tariff.price,
            promoCode,
            promoGroup,
            personalDataConsent,
            offerAccepted,
            marketingConsent,
      }, () => {
        save({ creating: "deal" });
        creating = true;
      }));
      save({ dealId, creating: undefined });
      creating = false;
      if (!state.ready) {
        await timed(timings, "contactGuardMs", () => assertSafeParkingDealContact(dealId, identity));
      }

      if (!state.productSaved) {
        await timed(timings, "dealProductMs", () => setParkingDealProduct(dealId, productId, productName, tariff.price));
        save({ productSaved: true });
      }
      let payment = state.payment;
      if (!payment) {
        step = "checkout-create-order";
        save({ creating: "order" });
        creating = true;
        payment = await timed(timings, "paymentCreateMs", () => createParkingPayment({
          reference: attemptId, productId, productName, price: tariff.price, plate,
        }));
        save({ payment, creating: undefined });
        creating = false;
      }

      step = "checkout-finalize";
      if (!state.ready) {
        if (!state.orderBound) {
          await timed(timings, "paymentBindMs", () => bindParkingOrder({
            dealId, orderId: payment.orderId, paymentId: payment.paymentId, fullName, email, phone,
          }));
          save({ orderBound: true });
        }
        await timed(timings, "basketVerifyMs", () => verifyParkingOrderBasket(payment.orderId, productId, tariff.price, productName));
        if (!state.paymentSaved) {
          await timed(timings, "paymentSaveMs", () => saveParkingPayment(dealId, payment.paymentId, payment.expiresAt));
          save({ paymentSaved: true });
        }
        if (promoCode && !state.promoReserved) {
          // The reservation handler reads the saved payment ID from the deal.
          const reservation = await timed(timings, "promoReserveMs", () => promoApiRequest("reserve_vibecode", {
            code: promoCode, tariffId, dealId, paymentId: payment.paymentId,
          }));
          if (reservation.reserved !== true) throw new Error("Bitrix не подтвердил резервирование промокода");
          save({ promoReserved: true });
        }
        save({ ready: true });
      }
      const paymentToken = await signToken({
          purpose: "parking-payment",
          dealId,
          orderId: payment.orderId,
          paymentId: payment.paymentId,
          promoCode,
          expiresAt: payment.expiresAt,
          exp: payment.expiresAt + 24 * 60 * 60 * 1000,
      } satisfies ParkingPaymentToken);
      logPaymentTimings(timings, requestStartedAt, {
        reused: false,
        dealId,
        paymentId: payment.paymentId,
      });

      return json(
        {
          created: true,
          pending: true,
          dealId,
          paymentId: payment.paymentId,
          paymentToken,
          expiresAt: payment.expiresAt,
          price: tariff.price,
        },
        202,
      );
    });
    return browserId ? response : rememberParkingBrowser(request, response, currentBrowserId);
  } catch (error) {
    if (error instanceof CheckoutAttemptError) {
      const response = json({ error: error.message, code: error.code, reference: error.reference ?? attemptId }, error.status);
      return browserId ? response : rememberParkingBrowser(request, response, currentBrowserId);
    }
    console.error(
      "PARKING_VIBECODE_FLOW_ERROR",
      JSON.stringify({
        step,
        attemptId,
        name: error instanceof Error ? error.name : "UnknownError",
        message: error instanceof Error ? error.message : String(error),
        status: error instanceof VibeCodeError ? error.status : undefined,
        code: error instanceof VibeCodeError ? error.code : undefined,
        totalMs: Date.now() - requestStartedAt,
        timings,
      }),
    );
    if (creating) {
      const response = json({ error: "Bitrix не подтвердил создание заявки. Не оформляйте её заново; сообщите номер обращения в поддержку.",
        code: "attempt_uncertain", reference: attemptId }, 409);
      return browserId ? response : rememberParkingBrowser(request, response, currentBrowserId);
    }
    const publicMessage =
      error instanceof Error &&
      [
        "Промокод не найден.",
        "Промокод уже использован.",
        "Промокод уже зарезервирован для оплаты.",
        "Промокод не соответствует выбранному тарифу.",
      ].includes(error.message)
        ? error.message
        : "Не удалось подготовить оплату. Повторите попытку в этой же форме — сайт продолжит текущую заявку.";
    const response = json({ error: publicMessage, reference: attemptId }, 502);
    return browserId ? response : rememberParkingBrowser(request, response, currentBrowserId);
  }
}
