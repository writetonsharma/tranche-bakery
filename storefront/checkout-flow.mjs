import { LatestRequest } from './model.mjs';
import { cartInput, validateCart, validatePrepared, fulfillment, validateCheckout, immutable, problemMessage,
  problemReference, normalizePromoCode, promoMessage } from './checkout-model.mjs';
import { validateOrderDetail, validateProfile } from './account-model.mjs';

const initial = () => ({ cart: null, prepared: null, review: null, attempt: null, result: null,
  busy: false, background: false, ambiguous: false, suspended: false, dirty: false, needsReload: false, message: '' });
const resolved = status => ['PAID', 'CANCELLED', 'EXPIRED'].includes(status);
// Leaving and returning changes nothing the server priced, so a reviewed quote may be shown again.
const KEEPS_QUOTE = new Set(['page hidden', 'drawer opening', 'drawer closing', 'drawer closed']);
const stateMessage = status => ({
  CREATING: 'Payment link is being created. Do not submit another order.',
  PAYABLE: 'Order awaiting payment. Already paid? Refresh payment status; do not pay again. To change your basket, cancel this order first.',
  UNKNOWN: 'Payment uncertain. Contact the bakery before ordering or paying again.',
  PAID: 'Payment received. Thank you! Your order is confirmed.',
  REVIEW_REQUIRED: 'Payment needs manual review. Contact the bakery; do not pay again.',
  CANCELLED: 'Checkout cancelled. No payment link is available. Contact support if money was debited.',
  EXPIRED: 'Checkout expired. Do not pay an old link. Contact support if money was debited.'
}[status]);

export class CheckoutFlow {
  constructor({ api, enabled, allowedIds, getBasket, onBasket, onChange = () => {},
    now = Date.now, uuid = () => globalThis.crypto.randomUUID(), onIdentityLost = () => {}, onActivity = () => {},
    accountEnabled = false, isActive = () => true, beforePrepare = async () => true, onDefaults = () => {}, onCartConflict = () => {} }) {
    Object.assign(this, { api, enabled: enabled === true, allowedIds, getBasket, onBasket, onChange, now, uuid, onIdentityLost, onActivity });
    Object.assign(this, { accountEnabled, isActive, beforePrepare, onDefaults, onCartConflict });
    this.recoveryReady = !accountEnabled; this.defaultsRead = false; this.dismissedAttemptId = null;
    this.resolvedAttemptId = null; this.promoCode = null;
    this.state = initial(); this.latest = new LatestRequest(); this.identity = null; this.polls = 0;
  }
  get canEditBasket() {
    // Keep only the verified terminal ID across privacy suspension. This permits
    // basket edits, never preparation/confirmation while an attempt is retained.
    return !this.state.attempt || Boolean(this.state.attempt.id && this.state.attempt.id === this.resolvedAttemptId);
  }
  emit() { this.onChange(this.state); }
  setIdentity(id) {
    const next = this.enabled && Number.isSafeInteger(id) && id > 0 ? id : null;
    if (this.identity !== next) {
      this.resolvedAttemptId = null; this.promoCode = null;
      this.latest.invalidate(); this.identity = next; this.state = initial(); this.polls = 0; this.emit();
      this.recoveryReady = !this.accountEnabled; this.defaultsRead = false; this.dismissedAttemptId = null;
    }
  }
  suspend(reason = 'paused') {
    this.latest.invalidate();
    if (this.accountEnabled && this.state.attempt?.id) {
      // A known owned ID is sufficient for GET recovery. Remove private delivery
      // fields and any no-longer-needed acceptance key while the page is hidden.
      this.state.attempt = immutable({ id: this.state.attempt.id, quote: this.state.attempt.quote,
        payload: null, recovered: true });
    }
    // Preserve ONLY an already accepted/possibly sent attempt for same-identity explicit recovery.
    // An unexpired quote holds no delivery details; Confirm & Pay re-checks it on the server.
    const kept = !this.state.attempt && KEEPS_QUOTE.has(reason) && this.state.prepared &&
      Date.parse(this.state.prepared.expiresAt) > this.now() ? this.state.prepared : null;
    Object.assign(this.state, { prepared: kept, review: null, result: null, busy: false, background: false,
      suspended: true, ambiguous: this.state.ambiguous || Boolean(this.state.attempt && !this.state.attempt.id),
      message: this.state.attempt ? 'Refresh payment status or contact the bakery before ordering or paying again.' : '' });
    this.emit();
  }
  cancelReview() {
    if (this.state.attempt) { this.suspend('paused by you'); return; }
    this.latest.invalidate();
    Object.assign(this.state, { prepared: null, review: null, busy: false, background: false,
      message: 'Review your basket when ready.' });
    this.emit();
  }
  // Customer clicks wait for a background check instead of being silently dropped.
  async settled() {
    while (this.state.busy && this.state.background) {
      const running = this.running;
      await running;
      // An abandoned check (page hidden, identity lost) never clears busy itself.
      if (this.running === running && this.state.busy) return false;
    }
    return !this.state.busy;
  }
  changed() {
    if (resolved(this.state.result?.status)) {
      // A newer basket is independent of this receipt. Only explicit Continue
      // dismisses it; privacy suspension still removes it synchronously.
      this.state.dirty = true; this.emit(); return;
    }
    this.suspend('basket changed');
    this.state.dirty = true; this.emit();
  }
  async run(action, { acceptance = false, background = false } = {}) {
    if (!this.enabled || !this.identity || this.state.busy || !this.isActive()) return;
    const identity = this.identity;
    const recovering = Boolean(this.state.attempt);
    const wasAmbiguous = this.state.ambiguous;
    let recoverRejected = false;
    const ticket = this.latest.begin();
    const current = () => this.latest.current(ticket) && this.identity === identity && this.isActive();
    let finished;
    this.running = new Promise(resolve => { finished = resolve; });
    this.state.busy = true; this.state.background = background;
    if (!background) { this.state.message = 'Checking your order…'; this.onActivity(); }
    this.emit();
    let sent = false;
    try {
      const session = await this.api.session(ticket.signal);
      if (!current()) return;
      if (!session.authenticated || session.customer?.id !== identity) { this.setIdentity(null); this.onIdentityLost(); return; }
      await action({ signal: ticket.signal, current, sending: () => { sent = true; } });
    } catch (error) {
      if (!current()) return;
      this.state.prepared = null; this.state.review = null; this.state.result = null;
      this.state.dirty = true;
      if ([401, 403].includes(error.status)) { this.setIdentity(null); this.onIdentityLost(); return; }
      if (error.code === 'CART_CONFLICT') { this.state.needsReload = true; this.onCartConflict(); }
      // Any non-contract response after POST may hide a committed order. NEVER create a new key.
      this.state.ambiguous = acceptance && (wasAmbiguous ||
        (sent || recovering) && (!error.code || error.status >= 500));
      if (acceptance && sent && !wasAmbiguous && !this.state.attempt?.id &&
          error.status === 409 && error.code === 'CHECKOUT_IN_PROGRESS') {
        // This fresh snapshot was definitively rejected, not an uncertain original
        // submission. Recover the other tab's owned order with GET, never POST.
        this.state.attempt = null;
        this.recoveryReady = !this.accountEnabled;
        recoverRejected = true;
      }
      this.state.message = this.state.ambiguous ?
        'Order status uncertain. Use Recover this order or contact the bakery. Do not order or pay again.' :
        problemMessage(error.code) + problemReference(error);
      if (acceptance && sent && !this.state.ambiguous && !['CHECKOUT_IN_PROGRESS', 'IDEMPOTENCY_CONFLICT'].includes(error.code)) this.state.attempt = null;
    } finally {
      if (current()) { this.state.busy = false; this.state.background = false; this.emit(); }
      finished();
    }
    if (recoverRejected && current() && !this.state.attempt) return this.resume();
  }
  async load() {
    if (this.state.attempt) return;
    return this.run(async ({ signal, current }) => {
      const value = validateCart(await this.api.request('/api/cart', undefined, signal));
      if (!current()) return;
      const unavailable = value.lines.some(line => !this.allowedIds.has(line.itemId));
      Object.assign(this.state, { cart: value, prepared: null, review: null, result: null, needsReload: false, suspended: false, dirty: unavailable,
        message: unavailable ?
          'Saved bakes are unavailable and were not loaded. Your entire local basket is unchanged. Choose Save to replace the saved basket, or contact the bakery.' :
          'Basket loaded. Choose Save to keep edits.' });
      if (!unavailable) this.onBasket({ lines: value.lines.map(l => ({ ...l })), date: value.date || '' });
    });
  }
  async save() {
    if (this.state.attempt || this.state.needsReload) return;
    // Snapshot the user-selected local basket BEFORE requesting the account version.
    const basket = structuredClone(this.getBasket());
    return this.run(async ({ signal, current }) => {
      let cart = this.state.cart;
      if (!cart) cart = validateCart(await this.api.request('/api/cart', undefined, signal));
      if (!current()) return;
      const input = cartInput(cart.version, basket, this.allowedIds, this.now());
      const value = validateCart(await this.api.request('/api/cart', input, signal, 'PUT'));
      if (!current()) return;
      if (value.version !== input.version + 1 || JSON.stringify(value.lines) !== JSON.stringify(input.lines) || value.date !== input.date) throw new Error('Invalid saved basket');
      Object.assign(this.state, { cart: value, prepared: null, review: null, result: null, suspended: false, dirty: false,
        message: 'Basket saved. Review your order.' });
    });
  }
  async prepare() {
    if (this.state.busy && !await this.settled()) return;
    if (!this.recoveryReady || !await this.beforePrepare()) return;
    if (this.state.busy && !await this.settled()) return;
    if (!this.state.cart || this.state.dirty || this.state.needsReload || this.state.attempt) return;
    const cart = this.state.cart;
    const promoCode = this.promoCode;
    const body = promoCode ? { cartVersion: cart.version, promoCode } : { cartVersion: cart.version };
    this.state.prepared = null; this.state.review = null;
    return this.run(async ({ signal, current }) => {
      const value = validatePrepared(await this.api.request('/api/checkout/prepare', body, signal), cart, this.now());
      if (!current()) return;
      if (this.state.cart?.version !== cart.version || this.state.dirty || this.state.needsReload) {
        this.state.message = 'Basket changed while reviewing. Choose Review order again.';
        return;
      }
      if (value.promo?.status === 'INVALID' && this.promoCode === promoCode) this.promoCode = null;
      if (value.quote.creditApplied > 0 || value.quote.totalAmount <= 0) {
        this.state.message = problemMessage(value.quote.creditApplied > 0 ? 'CREDIT_SUPPORT_REQUIRED' : 'ZERO_PAYABLE_SUPPORT_REQUIRED'); return;
      }
      this.state.prepared = value; this.state.suspended = false;
      this.state.message = promoCode ? `${promoMessage(value.promo)} Check your total and delivery details.` :
        'Check your total and delivery details.';
    });
  }
  // A code is only a request: the server decides, and keeps whichever price is lower.
  async applyPromoCode(raw) {
    if (this.state.busy || this.state.attempt) return;
    const typed = String(raw ?? '').trim();
    const code = normalizePromoCode(typed);
    if (typed && !code) {
      this.promoCode = null; this.state.message = promoMessage({ status: 'INVALID' }); this.emit(); return;
    }
    this.promoCode = code;
    return this.prepare();
  }
  review(details) {
    if (!this.state.prepared || this.state.attempt || this.state.busy || this.state.suspended) return;
    try {
      if (Date.parse(this.state.prepared.expiresAt) <= this.now()) throw new Error('Expired');
      this.state.review = fulfillment(details);
      this.state.message = 'Confirm & Pay places your order.';
    } catch { this.state.message = 'Check your name, one-line address (10–2000 characters) and both preferences. If needed, review your order again.'; }
    this.emit();
  }
  async confirm(details = this.state.review) {
    if (this.state.busy && !await this.settled()) return;
    if (this.state.attempt || !this.state.prepared || this.state.busy || this.state.suspended || !details) return;
    let snapshot;
    try { snapshot = fulfillment(details); } catch { return; }
    const quote = this.state.prepared;
    if (Date.parse(quote.expiresAt) <= this.now()) { this.suspend('quote expired'); return; }
    let key;
    try { key = this.uuid(); } catch { this.state.message = 'Secure checkout is unavailable in this browser.'; this.emit(); return; }
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(key)) return;
    this.state.attempt = immutable({ payload: { idempotencyKey: key, cartVersion: quote.cartVersion, quoteToken: quote.quoteToken, ...snapshot },
      quote: quote.quote, id: null });
    this.state.prepared = null; this.state.review = null;
    return this.send();
  }
  async send() {
    const attempt = this.state.attempt;
    return this.run(async ({ signal, current, sending }) => {
      sending();
      const value = await this.api.request('/api/checkout', attempt.payload, signal);
      const result = validateCheckout(value, attempt.id, this.now());
      if (!current()) return;
      this.accept(result, attempt, value.status);
    }, { acceptance: true });
  }
  accept(result, attempt, verifiedStatus = result.status) {
    // A browser deadline can hide a link, never verify server termination.
    if (result.status === 'EXPIRED' && verifiedStatus === 'PAYABLE') {
      result = immutable({ ...result, status: 'PAYABLE' });
    }
    this.resolvedAttemptId = resolved(result.status) ? result.id : null;
    this.state.attempt = immutable({ ...attempt, id: result.id });
    Object.assign(this.state, { result, prepared: null, review: null, suspended: false, ambiguous: false,
      message: result.status === 'PAYABLE' && Date.parse(result.expiresAt) <= this.now() ?
        'Payment link expired. Do not use it. Refresh payment status or contact support before ordering again.' : stateMessage(result.status) });
  }
  async retry() {
    if (!this.state.attempt || this.state.attempt.id || !this.state.ambiguous || this.state.busy) return;
    return this.send(); // Explicit only; the same frozen payload/key, even after token expiry.
  }
  async check() {
    const attempt = this.state.attempt;
    if (!attempt?.id) return;
    return this.run(async ({ signal, current }) => {
      if (attempt.recovered) {
        const value = await this.api.request(`/api/account/orders/${attempt.id}`, undefined, signal);
        const detail = validateOrderDetail(value, attempt.id, this.now());
        if (current()) this.accept(detail, immutable({ ...attempt, payload: detail.fulfillment }), value.status);
        return;
      }
      const value = await this.api.request(`/api/checkout/${attempt.id}`, undefined, signal);
      const result = validateCheckout(value, attempt.id, this.now());
      if (current()) this.accept(result, attempt, value.status);
    }, { background: true });
  }
  async poll() {
    if (this.state.suspended || this.state.busy || !['PAYABLE', 'CREATING', 'UNKNOWN'].includes(this.state.result?.status) || this.polls >= 10) return;
    this.polls++; return this.check();
  }
  // The server closes the payment link before cancelling, so it can never be paid afterwards.
  async cancelOrder() {
    const attempt = this.state.attempt;
    if (!attempt?.id || this.state.suspended || this.state.result?.status !== 'PAYABLE') return;
    if (this.state.busy && !await this.settled()) return;
    if (this.state.attempt !== attempt || this.state.result?.status !== 'PAYABLE') return;
    await this.run(async ({ signal, current }) => {
      const value = await this.api.request(`/api/checkout/${attempt.id}/cancel`, undefined, signal, 'POST');
      const result = validateCheckout(value, attempt.id, this.now());
      if (current()) this.accept(result, attempt, value.status);
    });
    if (this.state.attempt?.id !== attempt.id || !['CANCELLED', 'EXPIRED'].includes(this.state.result?.status)) return;
    this.startNewOrder();
    await this.resume();
    if (!this.state.attempt && !this.state.busy) {
      this.state.message = 'Order cancelled and its payment link closed. Your basket is unchanged — edit it, then review again.';
      this.emit();
    }
  }
  async resume() {
    if (!this.accountEnabled || !this.identity || !this.isActive()) return;
    if (this.state.busy) return;
    if (!this.state.suspended && resolved(this.state.result?.status)) return;
    // Every visible return checks for another window's order. Unchanged reads
    // must not reset the poll bound, invalidate a review or churn its message.
    const recovering = this.state.suspended || !this.recoveryReady;
    if (this.state.suspended || !this.recoveryReady) this.polls = 0;
    if (this.state.prepared && (Date.parse(this.state.prepared.expiresAt) <= this.now() ||
        this.state.cart?.version !== this.state.prepared.cartVersion || this.state.dirty)) this.state.prepared = null;
    if (this.state.attempt?.id) {
      await this.check();
      if (this.state.result && !this.defaultsRead) {
        return this.run(async ({ signal, current }) => {
          await this.readDefaults(signal, current);
          if (current() && this.state.result) this.state.message = stateMessage(this.state.result.status);
        }, { background: true });
      }
      return;
    }
    // An ambiguous create keeps its exact original payload/key for explicit retry only.
    if (this.state.attempt) return;
    return this.run(async ({ signal, current }) => {
      const value = await this.api.request('/api/account/checkout', undefined, signal);
      if (!current()) return;
      if (!value || Object.keys(value).join(',') !== 'checkout') throw new Error('Invalid recovery');
      const detail = value.checkout === null ? null : validateOrderDetail(value.checkout, undefined, this.now());
      this.recoveryReady = true;
      // Only a validated SERVER terminal status belongs to history. Local link
      // expiry must retain the owned pending fence until server resolution.
      if (detail && !resolved(value.checkout.status) && detail.id !== this.dismissedAttemptId) {
        const attempt = immutable({ id: detail.id, quote: detail.quote, payload: detail.fulfillment, recovered: true });
        this.accept(detail, attempt, value.checkout.status);
      } else if (recovering) {
        this.state.suspended = false;
        this.state.message = this.state.prepared ? 'Check your total and delivery details.' : 'Review your basket when ready.';
      }
      await this.readDefaults(signal, current);
    }, { background: !recovering });
  }
  async readDefaults(signal, current) {
    if (this.defaultsRead) return;
    try {
      const profile = validateProfile(await this.api.request('/api/account/profile', undefined, signal));
      if (!current()) return;
      this.defaultsRead = true; this.onDefaults(profile);
    } catch (error) {
      if (!current()) return;
      if ([401, 403].includes(error.status)) { this.setIdentity(null); this.onIdentityLost(); }
      // Optional suggestions must never erase a validated payment result or
      // imply that an accepted order failed. A later visible return may retry GET.
      else if (!this.state.result) this.state.message = 'Saved details unavailable. Enter delivery details for this order.';
    }
  }
  startNewOrder() {
    if (this.state.busy || !resolved(this.state.result?.status)) return;
    this.latest.invalidate(); this.dismissedAttemptId = this.state.attempt.id;
    this.resolvedAttemptId = null;
    this.recoveryReady = !this.accountEnabled;
    const cart = this.state.cart, dirty = this.state.dirty, needsReload = this.state.needsReload;
    this.state = { ...initial(), cart, dirty, needsReload,
      message: 'Your basket is unchanged. Check the bakes and date before reviewing another order.' };
    this.polls = 0; this.emit();
  }
}