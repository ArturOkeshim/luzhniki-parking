<?php

declare(strict_types=1);

namespace Bitrix\Main {
    class Error {
        public function __construct(public string $message, public string $code) {}
    }
}

namespace Bitrix\Sale {
    class Payment {
        public string $invoice = '';
        public function getId(): int { return 7; }
        public function getOrderId(): int { return 8; }
        public function getPaymentSystemId(): int { return 24; }
        public function getField(string $name): string { return $name === 'PS_INVOICE_ID' ? $this->invoice : ''; }
    }
}

namespace Bitrix\Sale\PaySystem {
    class Service {
        public function __construct(private int $id = 24, private string $handler = 'hmSberbankOrder') {}
        public function getField(string $name): int|string { return $name === 'ID' ? $this->id : $this->handler; }
    }
    class ServiceResult {
        public array $errors = [];
        private string $url = '';
        private string $html = '';
        public function isSuccess(): bool { return $this->errors === []; }
        public function addError(\Bitrix\Main\Error $error): void { $this->errors[] = $error; }
        public function setPaymentUrl(string $url): void { $this->url = $url; }
        public function getPaymentUrl(): string { return $this->url; }
        public function setTemplate(string $html): void { $this->html = $html; }
        public function getTemplate(): string { return $this->html; }
    }
}

namespace Luzhniki\Parking\SberResume {
    use Bitrix\Sale\Payment;
    use Bitrix\Sale\PaySystem\Service;
    use Bitrix\Sale\PaySystem\ServiceResult;
    use RuntimeException;

    require_once __DIR__ . '/bootstrap.php';

    final class MemoryStore implements SessionStore {
        public array $rows = [];
        public function read(int $paymentId): ?array { return $this->rows[$paymentId] ?? null; }
        public function saveOnce(int $paymentId, array $row): void { $this->rows[$paymentId] ??= $row; }
    }
    function expect(bool $condition, string $test): void
    {
        if (!$condition) {
            throw new RuntimeException("FAIL: $test");
        }
        echo "PASS: $test\n";
    }

    $invoice = '01a29c96-0000-5000-1000-001122334455';
    $other = '01a29c96-9999-5999-1999-001122334455';
    $url = 'https://bank.example.invalid/pay_ru?mdOrder=' . $invoice;
    $now = 100;
    $expiry = 200;
    $closed = false;
    $bankCalls = $normalCalls = 0;
    $finishDuringStatus = false;
    $status = ['errorCode' => '0', 'orderStatus' => 0, 'amount' => 1000, 'currency' => '643'];
    $store = new MemoryStore();
    $reader = static function (string $id) use ($invoice, &$bankCalls, &$status, &$closed, &$finishDuringStatus): ?array {
        ++$bankCalls;
        if ($id !== $invoice) {
            throw new RuntimeException('Unexpected invoice');
        }
        if ($finishDuringStatus) {
            $closed = true;
        }
        return $status;
    };
    $resume = new Resume($store, $reader, ['bank.example.invalid' => ['/pay_ru']], static function () use (&$now): int {
        return $now;
    });
    $payment = new Payment();
    $load = static function (int $orderId, int $paymentId) use ($payment, &$expiry, &$closed): Session {
        return new Session($paymentId, $orderId, $payment->invoice, 1000, $expiry, $closed);
    };
    $bridge = new Bridge($resume, $load);
    $normal = static function () use ($payment, $invoice, $url, &$normalCalls): ServiceResult {
        ++$normalCalls;
        $payment->invoice = $invoice;
        $result = new ServiceResult();
        $result->setPaymentUrl($url);
        return $result;
    };
    $run = static fn() => $bridge->initiateAuthorized($payment, new Service(), $normal);

    expect($run()->getPaymentUrl() === $url && $normalCalls === 1 && $bankCalls === 0, 'first attempt uses original protected handler');
    expect($run()->getPaymentUrl() === $url && $run()->getPaymentUrl() === $url
        && $normalCalls === 1 && $bankCalls === 2, 'two repeats open identical form without registering');
    $resume->remember($load(8, 7), $url . '&lang=ru');
    expect($run()->getPaymentUrl() === $url && $normalCalls === 1, 'cached form cannot be overwritten by a second write');
    $status = ['errorCode' => 0, 'data' => ['orderStatus' => '0', 'amount' => '1000', 'currency' => 643, 'orderId' => $invoice]];
    expect($run()->getPaymentUrl() === $url, 'nested bank response is matched to the same payment');
    $status = $status['data'] + ['errorCode' => 0];

    foreach ([1 => 'hold', 2 => 'paid', 3 => 'canceled', 4 => 'refunded', 5 => '3DS in progress', 6 => 'declined'] as $code => $name) {
        $status['orderStatus'] = $code;
        expect(!$run()->isSuccess() && $normalCalls === 1, "bank status $name never starts another session");
    }
    $status['orderStatus'] = 0;
    $original = $status;
    foreach ([
        'bank unavailable' => null,
        'unexpected bank error' => array_replace($original, ['errorCode' => '5']),
        'different bank invoice' => array_replace($original, ['orderId' => $other]),
        'different bank invoice in attributes' => $original + ['attributes' => [['name' => 'mdOrder', 'value' => $other]]],
        'different amount' => array_replace($original, ['amount' => 999]),
        'different currency' => array_replace($original, ['currency' => 840]),
        'unexpected authorized funds' => $original + ['paymentAmountInfo' => ['approvedAmount' => 1000]],
        'contradictory capture state' => $original + ['paymentAmountInfo' => ['paymentState' => 'DEPOSITED']],
        'bank expiry' => $original + ['expiresAt' => 99],
    ] as $test => $reply) {
        $status = $reply;
        expect(!$run()->isSuccess() && $normalCalls === 1, "$test fails closed");
    }
    $status = $original;
    $finishDuringStatus = true;
    expect(!$run()->isSuccess() && $normalCalls === 1, 'callback during bank query prevents continuation');
    $finishDuringStatus = $closed = false;
    $now = 200;
    $previous = $bankCalls;
    expect(!$run()->isSuccess() && $bankCalls === $previous && $normalCalls === 1, 'locally expired session is not sent to bank');
    $now = 100;
    $current = $load(8, 7);
    expect($resume->continue(new Session(7, 9, $invoice, 1000, 200), static fn() => $current) === null, 'another order cannot recover the stored form');
    $store->rows = [];
    expect(!$run()->isSuccess() && $normalCalls === 1, 'pre-existing invoice without original URL stays blocked');
    foreach ([
        'http://bank.example.invalid/pay_ru?mdOrder=' . $invoice,
        'https://bank.example.invalid.other.invalid/pay_ru?mdOrder=' . $invoice,
        'https://bank.example.invalid@other.invalid/pay_ru?mdOrder=' . $invoice,
        'https://bank.example.invalid/pay_ru?mdOrder=' . $invoice . '&orderId=' . $other,
        'https://bank.example.invalid/pay_ru?mdOrder=' . $other,
        'https://bank.example.invalid/other?mdOrder=' . $invoice,
    ] as $untrusted) {
        expect(!$resume->validForm($untrusted, $invoice), 'untrusted or mismatched form refused');
    }
    expect(validStatusEndpoint('https://ecomtest.sberbank.ru/ecomm/gw/partner/api/v1/getOrderStatusExtended.do')
        && !validStatusEndpoint('https://ecomtest.sberbank.ru/ecomm/gw/partner/api/v1/register.do')
        && !validStatusEndpoint('https://ecomtest.sberbank.ru.example.invalid/ecomm/gw/partner/api/v1/getOrderStatusExtended.do'), 'SDK transport accepts only the bank status operation');
    expect($bridge->initiateAuthorized($payment, new Service(25), $normal)->isSuccess()
        && $normalCalls === 2, 'other payment systems keep their original handler');
    // Unknown state before an invoice exists is handled by the existing guard, not by this bridge.
    $payment->invoice = '';
    $denied = new ServiceResult();
    $denied->addError(new \Bitrix\Main\Error('unknown', 'GUARD'));
    expect($bridge->initiateAuthorized($payment, new Service(), static fn() => $denied) === $denied,
        'unknown first attempt preserves the existing guard error');

    $htmlStore = new MemoryStore();
    $fromHelix = new Resume(
        $htmlStore,
        $reader,
        ['payeko.ru' => ['/pay_ru'], 'bitrix24-external-payments.helixmedia.ru' => ['/create']],
        static fn(): int => 100,
        bankFormBase('https://payeko.ru/pay_ru'),
    );
    $htmlBridge = new Bridge($fromHelix, $load);
    $createCalls = 0;
    $htmlRequest = static function () use ($payment, $invoice, &$createCalls): ServiceResult {
        ++$createCalls;
        $payment->invoice = $invoice;
        $result = new ServiceResult();
        $result->setTemplate('<form method="post" action="https://bitrix24-external-payments.helixmedia.ru/create"></form>');
        return $result;
    };
    $runHtml = static fn() => $htmlBridge->initiateAuthorized($payment, new Service(), $htmlRequest);
    $first = $runHtml();
    expect($first->getPaymentUrl() === '' && str_contains($first->getTemplate(), '/create') && $createCalls === 1,
        'first HelixMedia result may contain only HTML and remains unchanged');
    expect(!$fromHelix->validForm('https://bitrix24-external-payments.helixmedia.ru/create?orderId=' . $invoice, $invoice),
        'the create route can never be returned as a resume URL');
    $status = ['errorCode' => '0', 'orderStatus' => 0, 'amount' => 1000, 'currency' => 643,
        'attributes' => [['name' => 'mdOrder', 'value' => $invoice]]];
    $direct = 'https://payeko.ru/pay_ru?orderId=' . $invoice;
    $continued = $runHtml();
    expect($continued->isSuccess() && $continued->getPaymentUrl() === $direct && $continued->getTemplate() === ''
        && $runHtml()->getPaymentUrl() === $direct && $createCalls === 1,
        'HTML-only HelixMedia repeats directly open confirmed original Sber invoice; create count stays one');
    unset($status['attributes']);
    expect(!$runHtml()->isSuccess() && $createCalls === 1, 'direct fallback requires invoice ID echoed by Sber');
    $status['formUrl'] = $direct . '&language=ru';
    expect($runHtml()->getPaymentUrl() === $status['formUrl'] && $createCalls === 1, 'direct form supplied by bank takes priority');
    $status['formUrl'] = 'https://bitrix24-external-payments.helixmedia.ru/create?orderId=' . $invoice;
    expect(!$runHtml()->isSuccess() && $createCalls === 1, 'bank response cannot cause another HelixMedia create');
    expect(bankFormBase('https://payeko.ru/pay_ru?orderId=' . $invoice) === ''
        && bankFormBase('https://bitrix24-external-payments.helixmedia.ru/create') === '',
        'configured direct form uses only recognized hosts and a fixed path');

    if (DIRECTORY_SEPARATOR === '/') {
        $dir = sys_get_temp_dir() . '/parking-sber-resume-' . bin2hex(random_bytes(6));
        if (!mkdir($dir, 0700)) {
            throw new RuntimeException('Temp directory unavailable');
        }
        try {
            $files = new PrivateSessionStore($dir);
            $files->saveOnce(7, ['url' => $url]);
            $files->saveOnce(7, ['url' => 'incorrect']);
            expect(($files->read(7)['url'] ?? null) === $url, 'private store persists original URL without overwrite');
            expect((fileperms($dir . '/payment-7.json') & 0077) === 0, 'stored form is owner-only');
            chmod($dir . '/payment-7.json', 0644);
            clearstatcache(true, $dir . '/payment-7.json');
            expect($files->read(7) === null, 'form in a public-readable file is refused');
        } finally {
            @unlink($dir . '/payment-7.json');
            rmdir($dir);
        }
    }
}
