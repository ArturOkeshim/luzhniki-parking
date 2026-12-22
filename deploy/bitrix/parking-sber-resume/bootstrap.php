<?php

declare(strict_types=1);

namespace Luzhniki\Parking\SberResume;

use Bitrix\Sale\Payment;
use Bitrix\Sale\PaySystem\Service;
use Bitrix\Sale\PaySystem\ServiceResult;
use Closure;

require_once __DIR__ . '/bridge.php';

/**
 * The deployment configuration is supplied privately on the target server.
 * The default is disabled; the local fixtures never send traffic to a bank.
 */
function initiateAuthorized(Payment $payment, Service $service, Closure $normal): ServiceResult
{
    $enabled = getenv('PARKING_SBER_RESUME_ENABLED') === '1';
    if (!$enabled || (int)$service->getField('ID') !== 24 || $service->getField('ACTION_FILE') !== 'hmSberbankOrder') {
        return $normal();
    }

    $endpoint = (string)getenv('PARKING_SBER_STATUS_ENDPOINT');
    $user = (string)getenv('PARKING_SBER_STATUS_USER');
    $password = (string)getenv('PARKING_SBER_STATUS_PASSWORD');
    $forms = json_decode((string)getenv('PARKING_SBER_FORM_ENDPOINTS'), true);

    $status = static function (string $invoice) use ($endpoint, $user, $password): ?array {
        return readBankStatus($endpoint, $user, $password, $invoice);
    };
    $resume = new Resume(
        new PrivateSessionStore('/home/bitrix/.parking-payment-idempotency/resume'),
        $status,
        is_array($forms) ? $forms : [],
        static fn(): int => time(),
        bankFormBase((string)getenv('PARKING_SBER_RESUME_FORM_BASE')),
    );
    return (new Bridge($resume, Bridge::loadLinkedParkingSession(...)))
        ->initiateAuthorized($payment, $service, $normal);
}

function bankFormBase(string $url): string
{
    // The fallback is only for the direct Sber form, never the HelixMedia POST endpoint.
    return in_array($url, ['https://payeko.ru/pay_ru', 'https://payecom.ru/pay_ru'], true) ? $url : '';
}

/**
 * JSON contract documented for the partner getOrderStatusExtended operation.
 * No registration, capture, reversal, or retry is available through this client.
 */
function readBankStatus(string $endpoint, string $user, string $password, string $invoice): ?array
{
    if ($user === '' || $password === '' || !function_exists('curl_init')
        || !validStatusEndpoint($endpoint)) {
        return null;
    }
    $payload = json_encode(['orderId' => $invoice, 'userName' => $user, 'password' => $password, 'language' => 'ru']);
    if ($payload === false || ($request = curl_init($endpoint)) === false) {
        return null;
    }
    $body = '';
    curl_setopt_array($request, [
        CURLOPT_PROTOCOLS => CURLPROTO_HTTPS,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_POST => true,
        CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'Accept: application/json'],
        CURLOPT_POSTFIELDS => $payload,
        CURLOPT_CONNECTTIMEOUT_MS => 1500,
        CURLOPT_TIMEOUT_MS => 3500,
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_SSL_VERIFYHOST => 2,
        CURLOPT_WRITEFUNCTION => static function ($handle, string $chunk) use (&$body): int {
            if (strlen($body) + strlen($chunk) > 65536) {
                return 0;
            }
            $body .= $chunk;
            return strlen($chunk);
        },
    ]);
    try {
        if (curl_exec($request) !== true || curl_getinfo($request, CURLINFO_HTTP_CODE) !== 200) {
            return null;
        }
        $data = json_decode($body, true);
        return is_array($data) ? $data : null;
    } finally {
        curl_close($request);
    }
}

function validStatusEndpoint(string $endpoint): bool
{
    // Known gateway domains, a single allowlisted operation, no URL parameters or redirect following.
    return preg_match(
        '~\Ahttps://(?:ecomtest\.sberbank\.ru|securepayments\.sberbank\.ru|ecommerce\.sberbank\.ru|ecom\.sberbank\.ru|ecom\.sber\.ru)/ecomm/gw/partner/api/v1/getOrderStatusExtended\.do\z~D',
        $endpoint
    ) === 1;
}
