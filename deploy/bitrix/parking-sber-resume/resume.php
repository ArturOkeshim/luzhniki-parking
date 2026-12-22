<?php

declare(strict_types=1);

namespace Luzhniki\Parking\SberResume;

use Closure;
use Throwable;

final class Session
{
    public function __construct(
        public readonly int $paymentId,
        public readonly int $orderId,
        public readonly string $invoiceId,
        public readonly int $amount,
        public readonly int $expiresAt,
        public readonly bool $closed = false,
    ) {}

    public function valid(int $now): bool
    {
        return !$this->closed && $this->paymentId > 0 && $this->orderId > 0
            && $this->amount > 0 && $this->expiresAt > $now
            && preg_match('/\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/i', $this->invoiceId) === 1;
    }

    public function identity(): array
    {
        return [$this->paymentId, $this->orderId, strtolower($this->invoiceId), $this->amount];
    }
}

interface SessionStore
{
    public function read(int $paymentId): ?array;

    public function saveOnce(int $paymentId, array $row): void;
}

/** Provision this directory outside the web root, owned by PHP and mode 0700. */
final class PrivateSessionStore implements SessionStore
{
    public function __construct(private readonly string $directory) {}

    private function path(int $id): ?string
    {
        $mode = @fileperms($this->directory);
        if ($id < 1 || !is_dir($this->directory) || is_link($this->directory)
            || $mode === false || ($mode & 0077) !== 0) {
            return null;
        }
        return $this->directory . '/payment-' . $id . '.json';
    }

    public function read(int $paymentId): ?array
    {
        $path = $this->path($paymentId);
        if ($path === null || is_link($path) || !is_file($path)) {
            return null;
        }
        $mode = @fileperms($path);
        if ($mode === false || ($mode & 0077) !== 0) {
            return null;
        }
        $handle = @fopen($path, 'rb');
        if ($handle === false) {
            return null;
        }
        try {
            if (!flock($handle, LOCK_SH | LOCK_NB)) {
                return null;
            }
            $raw = stream_get_contents($handle, 8193);
            $data = is_string($raw) && strlen($raw) <= 8192 ? json_decode($raw, true) : null;
            return is_array($data) ? $data : null;
        } finally {
            fclose($handle);
        }
    }

    public function saveOnce(int $paymentId, array $row): void
    {
        $path = $this->path($paymentId);
        $payload = json_encode($row, JSON_UNESCAPED_SLASHES);
        if ($path === null || $payload === false || strlen($payload) > 8192) {
            return;
        }
        $previousUmask = umask(0077);
        try {
            // Exclusive creation: never overwrite the first verified form.
            $handle = @fopen($path, 'xb');
        } finally {
            umask($previousUmask);
        }
        if ($handle === false) {
            return;
        }
        try {
            if (flock($handle, LOCK_EX) && fwrite($handle, $payload) === strlen($payload)) {
                fflush($handle);
            }
        } finally {
            fclose($handle);
        }
    }
}

final class Resume
{
    /**
     * @param array<string,list<string>> $forms Exact approved hosts and paths, from the merchant's verified setup.
     * @param Closure(string): ?array $getStatus Read-only status lookup for precisely this bank invoice ID.
     * @param string $formBase Optional, explicitly configured direct bank form without a query string.
     */
    public function __construct(
        private readonly SessionStore $store,
        private readonly Closure $getStatus,
        private readonly array $forms,
        private readonly Closure $clock,
        private readonly string $formBase = '',
    ) {}

    public function remember(Session $session, string $url): void
    {
        if ($session->valid(($this->clock)()) && $this->validForm($url, $session->invoiceId)) {
            $this->store->saveOnce($session->paymentId, [
                'payment' => $session->identity(),
                'url' => $url,
                'expiresAt' => $session->expiresAt,
            ]);
        }
    }

    /** Only consume a browser form URL returned by the handler; never reconstruct it from an invoice ID. */
    public function validForm(string $url, string $invoiceId): bool
    {
        if ($url === '' || strlen($url) > 4096 || preg_match('/[\x00-\x20\x7f]/', $url)
            || str_contains($url, '\\')) {
            return false;
        }
        $parts = parse_url($url);
        if (!is_array($parts) || ($parts['scheme'] ?? '') !== 'https'
            || isset($parts['user']) || isset($parts['pass']) || isset($parts['port']) || isset($parts['fragment'])) {
            return false;
        }
        $host = strtolower($parts['host'] ?? '');
        $paths = $this->forms[$host] ?? [];
        if (!is_array($paths) || !in_array($parts['path'] ?? '', $paths, true)
            || $host === 'bitrix24-external-payments.helixmedia.ru'
            || preg_match('~(?:^|/)(?:create|register(?:preauth)?)(?:\.do)?(?:/|$)~i', $parts['path'] ?? '')) {
            return false;
        }
        $seen = false;
        foreach (explode('&', $parts['query'] ?? '') as $param) {
            [$key, $value] = array_pad(explode('=', $param, 2), 2, '');
            $key = strtolower(rawurldecode($key));
            if (!preg_match('/\A(?:mdorder|orderid)(?:\[|\z)/', $key)) {
                continue;
            }
            if ($seen || str_contains($key, '[') || strcasecmp(rawurldecode($value), $invoiceId) !== 0) {
                return false;
            }
            $seen = true;
        }
        return $seen;
    }

    public function continue(Session $session, Closure $reload): ?string
    {
        if (!$session->valid(($this->clock)())) {
            return null;
        }
        try {
            $stored = $this->store->read($session->paymentId);
            if ($stored !== null && (($stored['payment'] ?? null) !== $session->identity()
                || !is_string($stored['url'] ?? null) || !is_int($stored['expiresAt'] ?? null)
                || $stored['expiresAt'] <= ($this->clock)()
                || !$this->validForm($stored['url'], $session->invoiceId))) {
                return null;
            }
            $reply = ($this->getStatus)($session->invoiceId);
            $confirmed = self::registeredUnpaid($reply, $session, ($this->clock)());
            if ($confirmed === null) {
                return null;
            }
            $url = $stored['url'] ?? null;
            if ($url === null && is_string($confirmed['data']['formUrl'] ?? null)
                && $this->validForm($confirmed['data']['formUrl'], $session->invoiceId)) {
                $url = $confirmed['data']['formUrl'];
            }
            // Some handlers submit HTML to HelixMedia, so Bitrix never sees the bank URL.
            // Use only an explicitly configured direct form with an invoice ID echoed by Sber.
            if ($url === null && $confirmed['invoiceEchoed'] && $this->formBase !== ''
                && strpbrk($this->formBase, '?#') === false) {
                $candidate = $this->formBase . '?orderId=' . rawurlencode($session->invoiceId);
                $url = $this->validForm($candidate, $session->invoiceId) ? $candidate : null;
            }
            if ($url === null) {
                return null;
            }
            // Recheck local state after the bank call; a callback can arrive in the meantime.
            $current = $reload();
            $now = ($this->clock)();
            return $current instanceof Session && $current->valid($now)
                && $current->identity() === $session->identity()
                && ($stored === null || $stored['expiresAt'] > $now)
                && ($confirmed['expiresAt'] === null || $confirmed['expiresAt'] > $now)
                ? $url : null;
        } catch (Throwable) {
            return null;
        }
    }

    private static function code(mixed $actual, int $expected): bool
    {
        return $actual === $expected || $actual === (string)$expected;
    }

    private static function registeredUnpaid(?array $reply, Session $session, int $now): ?array
    {
        if (!self::code($reply['errorCode'] ?? null, 0)) {
            return null;
        }
        $data = $reply['data'] ?? $reply;
        if (!is_array($data) || !self::code($data['orderStatus'] ?? null, 0)
            || !self::code($data['amount'] ?? null, $session->amount)
            || !self::code($data['currency'] ?? null, 643)) {
            return null;
        }
        $invoiceEchoed = array_key_exists('orderId', $data);
        if (array_key_exists('orderId', $data) && (!is_string($data['orderId'])
            || strcasecmp($data['orderId'], $session->invoiceId) !== 0)) {
            return null;
        }
        $attributes = $data['attributes'] ?? [];
        if (!is_array($attributes)) {
            return null;
        }
        foreach ($attributes as $attribute) {
            if (is_array($attribute) && ($attribute['name'] ?? null) === 'mdOrder') {
                if (!is_string($attribute['value'] ?? null) || strcasecmp($attribute['value'], $session->invoiceId) !== 0) {
                    return null;
                }
                $invoiceEchoed = true;
            }
        }
        if (array_key_exists('expiresAt', $data) && (!is_int($data['expiresAt']) || $data['expiresAt'] <= $now)) {
            return null;
        }
        $amountInfo = $data['paymentAmountInfo'] ?? [];
        if (!is_array($amountInfo)) {
            return null;
        }
        if (isset($amountInfo['paymentState']) && $amountInfo['paymentState'] !== 'CREATED') {
            return null;
        }
        foreach (['approvedAmount', 'depositedAmount', 'refundedAmount'] as $name) {
            if (array_key_exists($name, $amountInfo) && !self::code($amountInfo[$name], 0)) {
                return null;
            }
        }
        return ['data' => $data, 'invoiceEchoed' => $invoiceEchoed, 'expiresAt' => $data['expiresAt'] ?? null];
    }
}
