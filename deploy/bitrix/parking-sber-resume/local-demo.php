<?php

declare(strict_types=1);

namespace Luzhniki\Parking\SberResume;

use RuntimeException;

require_once __DIR__ . '/resume.php';

if (PHP_SAPI !== 'cli-server'
    || !in_array($_SERVER['REMOTE_ADDR'] ?? '', ['127.0.0.1', '::1'], true)) {
    http_response_code(404);
    exit;
}

session_start();
header('Cache-Control: no-store');
header('Referrer-Policy: no-referrer');

final class DemoStore implements SessionStore
{
    public function read(int $paymentId): ?array { return $_SESSION['forms'][$paymentId] ?? null; }
    public function saveOnce(int $paymentId, array $row): void { $_SESSION['forms'][$paymentId] ??= $row; }
}

$_SESSION += ['forms' => [], 'attempts' => 0, 'createCalls' => 0, 'bankReads' => 0, 'decision' => 'none'];

$invoice = '01a29c96-0000-5000-1000-001122334455';
$formBase = 'https://bank.example.invalid/pay_ru';
$form = $formBase . '?orderId=' . $invoice;
$local = static fn() => new Session(
    7, 8, $invoice, 1000, (int)($_SESSION['expires'] ?? 0), $_SESSION['decision'] === 'paid'
);
$lookup = static function (string $requested) use ($invoice): ?array {
    if ($requested !== $invoice) {
        throw new RuntimeException('Unexpected fixture invoice');
    }
    ++$_SESSION['bankReads'];
    if ($_SESSION['decision'] === 'unavailable') {
        return null;
    }
    return ['errorCode' => '0', 'orderStatus' => 0, 'amount' => 1000, 'currency' => 643,
        'attributes' => [['name' => 'mdOrder', 'value' => $invoice]]];
};
$resume = new Resume(new DemoStore(), $lookup, ['bank.example.invalid' => ['/pay_ru']], static fn() => time(), $formBase);
$action = (string)($_POST['action'] ?? '');
$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);

if ($path === '/helix-create') {
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST' || $action !== 'register') {
        http_response_code(405);
        exit;
    }
    ++$_SESSION['createCalls'];
    if ($_SESSION['attempts'] !== 0) {
        http_response_code(409);
        exit;
    }
    ++$_SESSION['attempts'];
    $_SESSION['expires'] = time() + 900;
    $_SESSION['decision'] = 'active';
    // Simulate the observed POST -> bank redirect; the caller did not get a bank URL via JSON.
    header('Location: /sber-demo', true, 302);
    exit;
}

if ($action === 'reset') {
    $_SESSION = [];
    header('Location: /', true, 303);
    exit;
}
if ($action === 'pay') {
    if ($_SESSION['attempts'] === 0) {
        ?><!doctype html><meta charset="utf-8"><title>Имитация HelixMedia</title>
        <form id="create" method="post" action="/helix-create">
          <input type="hidden" name="action" value="register">
          <button>Открыть тестовую форму Сбера</button>
        </form>
        <script>document.getElementById('create').submit()</script><?php
        exit;
    }
    $destination = $resume->continue($local(), $local);
    if ($destination === $form) {
        // The authorized bank URL is mapped to a local fixture. No traffic leaves this machine.
        header('Location: /sber-demo', true, 303);
        exit;
    }
    http_response_code(409);
    $notice = 'Не удалось подтвердить, что прежняя сессия доступна. Новый платёж не создан.';
}
if ($action === 'paid' || $action === 'unavailable') {
    $_SESSION['decision'] = $action;
    header('Location: /', true, 303);
    exit;
}
if ($action === 'expire') {
    $_SESSION['expires'] = time() - 1;
    header('Location: /', true, 303);
    exit;
}
if ($path === '/sber-demo' && $_SESSION['attempts'] === 0) {
    http_response_code(404);
    exit;
}

?><!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Тест повторной оплаты · Лужники</title>
  <style>
    body{font:16px/1.5 system-ui,sans-serif;background:#f3f3f1;color:#171717;margin:0;padding:24px}
    main{max-width:620px;margin:6vh auto;background:white;border-top:4px solid #ee2438;padding:28px;box-shadow:0 12px 40px #0001}
    small{color:#555} button{font:inherit;padding:8px 14px;cursor:pointer;margin:4px 4px 4px 0}
    .primary{border:0;background:#b80622;color:white}
    .error{border-left:3px solid #b80622;padding-left:12px}
    code{overflow-wrap:anywhere}
  </style>
</head>
<body><main>
  <small>Локальный тест · без обращения в банк и списаний</small>
  <?php if ($path === '/sber-demo'): ?>
    <h1>Тестовая форма Сбера</h1>
    <p>Платёж 7 · заказ 8 · 10 ₽</p>
    <p>Сессия: <code><?= htmlspecialchars($invoice, ENT_QUOTES, 'UTF-8') ?></code></p>
    <p><a href="/">Вернуться в Pay Luzhniki</a></p>
  <?php else: ?>
    <h1>Pay Luzhniki · локальный тест</h1>
    <p>Абонемент · тестовая оплата 10 ₽</p>
    <?php if (isset($notice)): ?><p class="error" role="alert"><?= htmlspecialchars($notice, ENT_QUOTES, 'UTF-8') ?></p><?php endif; ?>
    <form method="post" action="/">
      <button class="primary" name="action" value="pay"><?= $_SESSION['attempts'] ? 'Продолжить оплату' : 'Оплатить' ?></button>
      <?php if ($_SESSION['attempts']): ?>
        <button name="action" value="paid">Смоделировать оплату</button>
        <button name="action" value="expire">Смоделировать истечение</button>
        <button name="action" value="unavailable">Смоделировать недоступность банка</button>
      <?php endif; ?>
      <button name="action" value="reset">Сбросить тест</button>
    </form>
  <?php endif; ?>
  <p>Регистраций: <strong id="registrations"><?= (int)$_SESSION['attempts'] ?></strong> · вызовов create: <strong id="createCalls"><?= (int)$_SESSION['createCalls'] ?></strong> · проверок статуса: <strong id="statusChecks"><?= (int)$_SESSION['bankReads'] ?></strong></p>
</main></body>
</html>
