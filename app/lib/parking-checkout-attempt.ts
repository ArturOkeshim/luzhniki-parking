import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runtimeValue } from "./config";

type Payment = { orderId: number; paymentId: number; expiresAt: number };
type CheckoutState = {
  browserId?: string;
  reference?: string;
  productId?: number;
  contactId?: number;
  dealId?: number;
  payment?: Payment;
  productSaved?: boolean;
  paymentSaved?: boolean;
  orderBound?: boolean;
  promoReserved?: boolean;
  ready?: boolean;
  creating?: "deal" | "order";
};

export class CheckoutAttemptError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly reference?: string) {
    super(message);
  }
}

let database: DatabaseSync | undefined;
function store() {
  if (database) return database;
  const configuredPath = runtimeValue("PARKING_CHECKOUT_STATE_DIR", ".parking-checkout");
  let path = configuredPath;
  if (configuredPath !== ":memory:") {
    const directory = resolve(configuredPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    path = resolve(directory, "attempts.sqlite");
  }
  const connection = new DatabaseSync(path);
  connection.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS checkout_attempts (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
      owner TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS checkout_purchase_keys (
      purchase_key TEXT PRIMARY KEY, attempt_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS checkout_attempt_fingerprint ON checkout_attempts (fingerprint);
  `);
  database = connection;
  return connection;
}

const LEASE_MS = 5 * 60_000;

export function withParkingCheckoutAttempt<T>(
  input: { id: string; browserId: string; purchaseKey: string; legacyFingerprint: string },
  run: (
    state: Readonly<CheckoutState>,
    save: (change: Partial<CheckoutState>) => void,
    reset: (reference: string) => void,
  ) => Promise<T>,
): Promise<T> {
  const db = store();
  const owner = crypto.randomUUID();
  const now = Date.now();
  const { browserId, purchaseKey, legacyFingerprint } = input;
  let id = input.id;
  let state: CheckoutState;
  db.exec("BEGIN IMMEDIATE");
  try {
    const mapped = db.prepare("SELECT attempt_id FROM checkout_purchase_keys WHERE purchase_key = ?").get(purchaseKey);
    const requested = db.prepare("SELECT id, fingerprint, state FROM checkout_attempts WHERE id = ?").get(id);
    // Adopt a pre-upgrade attempt, if one is already saved with the old fingerprint.
    const legacy = mapped || requested ? undefined : db.prepare(
      "SELECT id FROM checkout_attempts WHERE fingerprint = ? ORDER BY rowid DESC LIMIT 1",
    ).get(legacyFingerprint);
    const storedId = mapped?.attempt_id ?? legacy?.id;
    if (storedId) id = String(storedId);
    if (requested && requested.fingerprint !== purchaseKey && requested.fingerprint !== legacyFingerprint) {
      const old = JSON.parse(String(requested.state)) as CheckoutState;
      if (old.creating || old.dealId || old.payment) {
        throw new CheckoutAttemptError(409, "attempt_changed", "У этой заявки уже есть сохранённые данные. Для повтора верните прежние параметры оформления.");
      }
    }
    db.prepare("INSERT OR IGNORE INTO checkout_attempts (id, fingerprint, state) VALUES (?, ?, '{}')")
      .run(id, purchaseKey);
    const claim = db.prepare(`
      UPDATE checkout_attempts SET owner = ?, lease_until = ?
      WHERE id = ? AND lease_until <= ? RETURNING fingerprint, state
    `).get(owner, now + LEASE_MS, id, now);
    if (!claim) {
      throw new CheckoutAttemptError(409, "attempt_busy", "Заявка уже обрабатывается. Подождите и повторите проверку.");
    }
    state = JSON.parse(String(claim.state)) as CheckoutState;
    if (claim.fingerprint !== purchaseKey && claim.fingerprint !== legacyFingerprint) {
      state = {};
      db.prepare("DELETE FROM checkout_purchase_keys WHERE attempt_id = ?").run(id);
    }
    const hasExistingCheckout = Boolean(state.creating || state.dealId || state.payment || state.contactId);
    if (hasExistingCheckout && (state.browserId ? state.browserId !== browserId : id !== input.id)) {
      // Matching buyer data must not expose a payment link in a different browser.
      throw new CheckoutAttemptError(409, "attempt_other_browser", "По этим данным уже есть заявка. Проверьте её в исходном браузере или обратитесь в поддержку.");
    }
    state = { ...state, browserId: hasExistingCheckout ? state.browserId || browserId : browserId,
      reference: state.reference || id };
    db.prepare("UPDATE checkout_attempts SET fingerprint = ?, state = ? WHERE id = ?")
      .run(purchaseKey, JSON.stringify(state), id);
    db.prepare("INSERT OR IGNORE INTO checkout_purchase_keys (purchase_key, attempt_id) VALUES (?, ?)")
      .run(purchaseKey, id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const release = () => db.prepare("UPDATE checkout_attempts SET owner = '', lease_until = 0 WHERE id = ? AND owner = ?")
    .run(id, owner);
  return (async () => {
    try {
      if (state.creating) {
        throw new CheckoutAttemptError(409, "attempt_uncertain",
          "Статус создания заявки неизвестен. Не оформляйте её заново; сообщите номер обращения в поддержку.", state.reference);
      }
      const persist = (next: CheckoutState) => {
        const changed = db.prepare("UPDATE checkout_attempts SET state = ?, lease_until = ? WHERE id = ? AND owner = ?")
          .run(JSON.stringify(next), Date.now() + LEASE_MS, id, owner);
        if (Number(changed.changes) !== 1) throw new Error("Потеряна блокировка заявки");
      };
      return await run(state, (change) => {
        persist({ ...state, ...change });
        Object.assign(state, change);
      }, (reference) => {
        const fresh = { browserId: state.browserId, reference };
        persist(fresh);
        for (const key of Object.keys(state) as Array<keyof CheckoutState>) delete state[key];
        Object.assign(state, fresh);
      });
    } finally {
      release();
    }
  })();
}
