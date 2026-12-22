<?php

declare(strict_types=1);

namespace Luzhniki\Parking\SberResume;

use Bitrix\Crm\Order\EntityBinding;
use Bitrix\Main\Error;
use Bitrix\Main\Loader;
use Bitrix\Sale\Order;
use Bitrix\Sale\OrderStatus;
use Bitrix\Sale\Payment;
use Bitrix\Sale\PaySystem\Service;
use Bitrix\Sale\PaySystem\ServiceResult;
use Closure;
use Throwable;

require_once __DIR__ . '/resume.php';

/**
 * Call only after core validation of the requested payment, public order hash and pay-system restrictions.
 * The ordinary service call (and all existing guards) remain untouched for new sessions.
 */
final class Bridge
{
    public function __construct(
        private readonly Resume $resume,
        private readonly Closure $loadParkingSession,
    ) {}

    public function initiateAuthorized(Payment $payment, Service $service, Closure $normal): ServiceResult
    {
        if ((int)$service->getField('ID') !== 24 || $service->getField('ACTION_FILE') !== 'hmSberbankOrder') {
            return $normal();
        }

        $paymentId = (int)$payment->getId();
        $orderId = (int)$payment->getOrderId();
        if ((int)$payment->getPaymentSystemId() !== 24 || $paymentId < 1 || $orderId < 1) {
            return $normal();
        }
        $reload = fn(): ?Session => ($this->loadParkingSession)($orderId, $paymentId);
        $invoiceId = trim((string)$payment->getField('PS_INVOICE_ID'));

        if ($invoiceId === '') {
            // Only the stock call can register. In-flight and unknown-result protection still applies there.
            $first = $normal();
            if ($first->isSuccess()) {
                try {
                    $current = $reload();
                    if ($current !== null && $current->invoiceId !== '') {
                        $this->resume->remember($current, $first->getPaymentUrl());
                    }
                } catch (Throwable) {
                    // Storage failure must not break the original checkout response.
                }
            }
            return $first;
        }

        try {
            $current = $reload();
        } catch (Throwable) {
            return self::unavailable();
        }
        if ($current === null) {
            // Not a linked parking deal (or not verified): retain stock handling with its original guard.
            return $normal();
        }
        if (strcasecmp($invoiceId, $current->invoiceId) !== 0) {
            return self::unavailable();
        }
        $url = $this->resume->continue($current, $reload);
        if ($url === null) {
            return self::unavailable();
        }

        $result = new ServiceResult();
        $result->setPaymentUrl($url);
        // No PS data is set; no payment save, fiscal hook or bank registration occurs on this branch.
        return $result;
    }

    private static function unavailable(): ServiceResult
    {
        $result = new ServiceResult();
        $result->addError(new Error(
            'Не удалось подтвердить, что прежняя платёжная сессия доступна. Не оплачивайте повторно до проверки.',
            'PARKING_SBER_RESUME_UNAVAILABLE'
        ));
        return $result;
    }

    public static function loadLinkedParkingSession(int $orderId, int $paymentId): ?Session
    {
        if (!Loader::includeModule('crm') || !class_exists(EntityBinding::class)) {
            throw new \RuntimeException('Parking CRM binding service is unavailable');
        }
        $links = EntityBinding::getList([
            'select' => ['OWNER_ID'],
            'filter' => ['=ORDER_ID' => $orderId, '=OWNER_TYPE_ID' => \CCrmOwnerType::Deal],
            'limit' => 2,
        ]);
        $link = $links->fetch();
        if (!$link || $links->fetch()) {
            return null;
        }
        $parkingCategory = 40;
        $deal = \CCrmDeal::GetListEx(
            [],
            ['=ID' => (int)$link['OWNER_ID'], 'CHECK_PERMISSIONS' => 'N'],
            false,
            ['nTopCount' => 1],
            [
                'ID', 'CATEGORY_ID', 'STAGE_ID', 'UF_CRM_PARKING_PAYMENT_ID',
                'UF_CRM_PARKING_PAYMENT_EXPIRES_AT', 'UF_CRM_PARKING_PAYMENT_EXPIRED',
                'UF_CRM_PARKING_PAYMENT_CONFIRMED',
            ]
        )->Fetch();
        if (!$deal || (int)($deal['CATEGORY_ID'] ?? 0) !== $parkingCategory
            || (int)($deal['UF_CRM_PARKING_PAYMENT_ID'] ?? 0) !== $paymentId) {
            return null;
        }
        $orderClass = class_exists(\Bitrix\Crm\Order\Order::class) ? \Bitrix\Crm\Order\Order::class : Order::class;
        $order = $orderClass::load($orderId);
        $payment = $order?->getPaymentCollection()->getItemById($paymentId);
        if (!$payment || (int)$payment->getOrderId() !== $orderId
            || (int)$payment->getPaymentSystemId() !== 24) {
            return null;
        }
        $expiry = $deal['UF_CRM_PARKING_PAYMENT_EXPIRES_AT'] ?? null;
        $expiresAt = is_object($expiry) && method_exists($expiry, 'getTimestamp')
            ? $expiry->getTimestamp() : (is_string($expiry) && $expiry !== '' ? strtotime($expiry) : 0);
        $sum = (string)$payment->getField('SUM');
        $minor = 0;
        if ($payment->getField('CURRENCY') === 'RUB' && preg_match('/\A([0-9]{1,10})(?:\.([0-9]{1,2})0*)?\z/', $sum, $m)) {
            $minor = (int)$m[1] * 100 + (int)str_pad($m[2] ?? '', 2, '0');
        }
        return new Session(
            $paymentId,
            $orderId,
            trim((string)$payment->getField('PS_INVOICE_ID')),
            $minor,
            (int)$expiresAt,
            $payment->isPaid() || $order->isPaid() || $order->isCanceled()
                || !OrderStatus::isAllowPay($order->getField('STATUS_ID'))
                || (int)($deal['UF_CRM_PARKING_PAYMENT_EXPIRED'] ?? 0) === 1
                || (int)($deal['UF_CRM_PARKING_PAYMENT_CONFIRMED'] ?? 0) === 1
                || ($deal['STAGE_ID'] ?? null) !== 'C40:PREPAYMENT_INVOIC'
        );
    }
}
