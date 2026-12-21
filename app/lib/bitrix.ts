import { bitrixConfig, requiredRuntimeValue } from "./config";

type BitrixEnvelope<T> = {
  result?: T;
  error?: string;
  error_description?: string;
};

type BitrixBatchEnvelope<T extends Record<string, unknown>> = {
  result?: {
    result?: Partial<T>;
    result_error?: Record<string, { error?: string; error_description?: string }>;
  };
  error?: string;
  error_description?: string;
};

export type BitrixBatchCommand = {
  method: string;
  params?: Record<string, unknown>;
};

function webhookMethodUrl(method: string): URL {
  const rawWebhook = requiredRuntimeValue("B24_WEBHOOK_URL");
  const webhook = new URL(rawWebhook.endsWith("/") ? rawWebhook : `${rawWebhook}/`);
  if (
    webhook.protocol !== "https:" ||
    webhook.hostname.toLowerCase() !== bitrixConfig.portalHost ||
    !/^\/rest\/\d+\/[^/]+\/$/u.test(webhook.pathname)
  ) {
    throw new Error("Некорректная настройка B24_WEBHOOK_URL");
  }
  return new URL(`${method}.json`, webhook);
}

function appendFormValue(
  form: URLSearchParams,
  key: string,
  value: unknown,
): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => appendFormValue(form, `${key}[${index}]`, entry));
    return;
  }
  if (typeof value === "object") {
    Object.entries(value as Record<string, unknown>).forEach(([nestedKey, entry]) =>
      appendFormValue(form, `${key}[${nestedKey}]`, entry));
    return;
  }
  form.set(key, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
}

function batchCommand(command: BitrixBatchCommand): string {
  const query = new URLSearchParams();
  Object.entries(command.params ?? {}).forEach(([key, value]) =>
    appendFormValue(query, key, value)
  );
  const suffix = query.toString();
  return suffix ? `${command.method}?${suffix}` : command.method;
}

export async function bitrixRestRequest<T>(
  method: string,
  params: Record<string, unknown> = {},
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const form = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => appendFormValue(form, key, value));
  const response = await fetch(webhookMethodUrl(method), {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: form,
    cache: "no-store",
    signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
  });
  const raw = await response.text();
  let payload: BitrixEnvelope<T>;
  try {
    payload = JSON.parse(raw) as BitrixEnvelope<T>;
  } catch {
    throw new Error("Bitrix REST вернул некорректный ответ");
  }
  if (!response.ok || payload.error) {
    throw new Error(payload.error_description || payload.error || "Ошибка Bitrix REST");
  }
  return payload.result as T;
}

/**
 * Execute dependent Bitrix methods inside one portal request. References such
 * as $result[order][order][id] are resolved by Bitrix between commands.
 */
export async function bitrixBatchRequest<T extends Record<string, unknown>>(
  commands: Record<keyof T & string, BitrixBatchCommand>,
  options: { halt?: boolean; timeoutMs?: number } = {},
): Promise<T> {
  const form = new URLSearchParams();
  form.set("halt", options.halt === false ? "0" : "1");
  Object.entries(commands).forEach(([name, command]) => {
    form.set(`cmd[${name}]`, batchCommand(command));
  });
  const response = await fetch(webhookMethodUrl("batch"), {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: form,
    cache: "no-store",
    signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
  });
  const raw = await response.text();
  let payload: BitrixBatchEnvelope<T>;
  try {
    payload = JSON.parse(raw) as BitrixBatchEnvelope<T>;
  } catch {
    throw new Error("Bitrix REST batch вернул некорректный ответ");
  }
  if (!response.ok || payload.error) {
    throw new Error(payload.error_description || payload.error || "Ошибка Bitrix REST batch");
  }
  const commandErrors = payload.result?.result_error ?? {};
  const firstError = Object.values(commandErrors)[0];
  if (firstError) {
    throw new Error(firstError.error_description || firstError.error || "Ошибка команды Bitrix REST batch");
  }
  return (payload.result?.result ?? {}) as T;
}

function checkedPaymentUrl(value: unknown, paymentId: number, orderId: number): string {
  if (typeof value !== "string" || !value.trim()) return "";
  let url: URL;
  try { url = new URL(value); } catch { return ""; }
  if (
    url.protocol !== "https:" ||
    url.host.toLowerCase() !== bitrixConfig.paymentPublicHost ||
    url.username || url.password || url.hash ||
    !/^\/oformleniezakaza\/?$/u.test(url.pathname)
  ) {
    return "";
  }
  const matchesId = (name: string, id: number) => {
    const values = url.searchParams.getAll(name);
    return values.length === 1 && /^[1-9]\d*$/u.test(values[0]) && Number(values[0]) === id;
  };
  const access = url.searchParams.getAll("access");
  if (!matchesId("orderId", orderId) || !matchesId("paymentId", paymentId) ||
      access.length !== 1 || !/^[a-z0-9_-]+$/iu.test(access[0]) ||
      /^(undefined|null|nan|false)$/iu.test(access[0])) return "";
  for (const [, value] of url.searchParams) {
    if (/^(undefined|null|nan)$/iu.test(value.trim())) return "";
  }
  return url.toString();
}

export async function getPublicPaymentUrl(paymentId: number, orderId: number): Promise<string> {
  if (!Number.isSafeInteger(paymentId) || paymentId <= 0 || !Number.isSafeInteger(orderId) || orderId <= 0) {
    throw new Error("Некорректный идентификатор заказа или платежа");
  }
  const result = await bitrixRestRequest<{
    payment?: { url?: unknown; shortUrl?: unknown };
  }>("salescenter.payment.getPublicUrl", { id: paymentId }, { timeoutMs: 3_000 });
  return checkedPaymentUrl(result?.payment?.url, paymentId, orderId) ||
    checkedPaymentUrl(result?.payment?.shortUrl, paymentId, orderId);
}
