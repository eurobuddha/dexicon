/**
 * door — Dexicon's glue around the vendored AtomiX taker engine (doors/): naming (the Minima dollar token is
 * MxUSD everywhere Dexicon speaks, whatever label the engine persisted), the transaction ids of a swap's two legs,
 * and the FORWARD queue — "when this swap completes, move what arrived on by one send": MxUSD to a Minima address
 * the user named (SWAP lane) or USDT to an Ethereum address (EXIT / SWAP lane). Forward records live in ax_kv
 * (`door_fwd_<hash>`) so they survive a reload and the service.js tick carries them out even with the page closed.
 * Rhino-safe (both hosts load it). Requires AX.swapdb, AX.trading, AX.dec, AX.wallet, AX.htlc at call time.
 * Attaches to AX.door.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};

    var MXUSD = '0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90';
    var MAKER_LIVE_MS = 30000;   // F5 (0.0.204): the maker check before a part locks answers "no" after this
    var MAX_ATTEMPTS = 20;   // forward retries (one per service poll ≈ one per block) before the row is marked failed
    /** 0.0.210 (review "Buy-side maker gas"): every app on this node signs Ethereum with the SAME key (seedrandom
     *  modifier:ethbridge), and an AtomiX MiniDapp on the node keeps open swaps Dexicon cannot see (its own database).
     *  The vendored ethtx keeps the gas of Dexicon's own open swaps; this keeps that of FOREIGN_SWAPS more on top, so a
     *  forward or a take never spends the gas an AtomiX withdraw or refund on this node may need.
     *  ponytail: a fixed share, not AtomiX's real count (unreadable from here); a count over MDS comms if it ever matters. */
    var FOREIGN_SWAPS = 2;
    if (AX.ethtx && AX.ethtx.useReserve) AX.ethtx.useReserve('atomix-on-this-node', function (cb) { cb(null, FOREIGN_SWAPS); });

    /** Display label for an engine token label or token id. The engine persists the legacy spelling; we never show it. */
    function label(t) {
        var s = String(t == null ? '' : t).trim(), l = s.toLowerCase();
        if (l === 'mxusdt' || l === 'mxusd' || l === MXUSD.toLowerCase()) return 'MxUSD';
        if (l === 'minima' || l === '0x00') return 'MINIMA';
        if (l === 'usdt' || l.indexOf('eth:') === 0) return 'USDT';
        return s;
    }
    function isEthAddr(a) { return /^0x[0-9a-fA-F]{40}$/.test(String(a == null ? '' : a).trim()); }
    /** A Minima address as the node prints it (Mx…) or its 0x hex form. Interpolated into `send` — nothing else passes. */
    function isMxAddr(a) { return /^(Mx[0-9A-Z]{20,80}|0x[0-9a-fA-F]{64})$/.test(String(a == null ? '' : a).trim()); }
    function norm(h) { return AX.swapdb ? AX.swapdb.norm(h) : String(h || '').toLowerCase().replace(/^0x/, ''); }
    function fwdKey(hash) { return 'door_fwd_' + norm(hash); }

    /** The transaction ids a swap's event log recorded, per chain. Minima-leg events carry token 'minima' or a
     *  Minima token id (the claim/refund rows); ETH-leg events carry 'ETH:<token>' or 'ETH'. Full ids, deduped. */
    function txIds(events) {
        var out = { eth: [], minima: [] }, i, e, tok, id, bucket;
        for (i = 0; i < (events || []).length; i++) {
            e = events[i] || {}; id = String(e.note == null ? '' : e.note); tok = String(e.token == null ? '' : e.token);
            if (!/^0x[0-9a-fA-F]{64}$/.test(id)) continue;
            bucket = tok.slice(0, 3).toUpperCase() === 'ETH' ? out.eth : out.minima;
            if (bucket.indexOf(id) < 0) bucket.push(id);
        }
        return out;
    }

    /** 0.0.208 (sixth review X2): a forward in review names its transaction in full whenever it is known, and never asks
     *  for a second send while that transaction can still go through (an unmined transfer has not "arrived" yet). */
    function reviewText(s, fwd) {
        var amt = (fwd.amount || s.buyAmount) + ' ' + label(s.buyToken), eth = label(s.buyToken) === 'USDT';
        var head = 'Swap done — the forward of ' + amt + ' to ' + fwd.to + ' may already have been sent' + (fwd.err ? ' (' + fwd.err + ')' : '') + '. Dexicon never sends it again. ';
        if (eth && fwd.tx) return head + 'Check Ethereum transaction ' + fwd.tx + (fwd.nonce != null ? ' (nonce ' + fwd.nonce + ' of this node’s ETH wallet)' : '')
            + ' first: if it is mined, or another transfer of ' + amt + ' to ' + fwd.to + ' at that nonce is, the forward is paid. Do not send it yourself while that transaction is pending: '
            + 'only once that nonce has been used by a different transaction can it no longer go through.';
        if (fwd.tx) return head + 'Check transaction ' + fwd.tx + ' in this node’s history first; send it yourself only if that transaction failed.';
        return head + (eth ? 'Check this node’s ETH wallet on an Ethereum explorer, including its pending transactions,' : 'Check this node’s wallet history')
            + ' for a transfer to ' + fwd.to + ' first; send it yourself only once you are sure none went out or is pending.';
    }

    /** Plain-language state of a door swap for the progress card (taker role only — Dexicon never makes). */
    function statusText(s, fwd) {
        var sell = s.sellToken, buy = s.buyToken, st = s.status;
        if (st === 'STARTED') return 'Locked your ' + s.sellAmount + ' ' + label(sell) + ' — waiting for the AtomiX maker to lock ' + label(buy) + '.';
        if (st === 'LOCKED' || st === 'CLAIMING') return 'Maker locked ' + label(buy) + ' — claiming your ' + s.buyAmount + ' ' + label(buy) + ' now.';
        if (st === 'COMPLETE') {
            if (!fwd) return 'Done — ' + s.buyAmount + ' ' + label(buy) + ' received in this node’s wallet' + (label(buy) !== 'USDT' ? ' (less the 0.0001 ' + label(buy) + ' notify output).' : '.');
            if (fwd.status === 'sent') return 'Done — forwarded ' + fwd.amount + ' ' + label(buy) + ' to ' + fwd.to + '.';
            if (fwd.status === 'failed') return 'Swap done, forward FAILED: ' + (fwd.err || 'unknown') + ' — tap RETRY.';
            if (fwd.status === 'review') return reviewText(s, fwd);
            if (fwd.err && /^ETH_RESERVE: /.test(fwd.err)) return 'Done — forwarding ' + label(buy) + ' to ' + fwd.to + ' waits for ETH for its gas: ' + fwd.err.replace(/^ETH_RESERVE: /, '') + ' It goes out by itself once the ETH is there.';
            return 'Done — forwarding ' + label(buy) + ' to ' + fwd.to + (fwd.err ? ' (retrying: ' + fwd.err + ')' : '…');
        }
        if (st === 'REFUNDED') return 'Timed out — your ' + s.sellAmount + ' ' + label(sell) + ' was refunded to this node' + (label(sell) === 'USDT' ? '’s ETH wallet.' : '’s wallet.');
        if (st === 'ERROR') return 'Failed — see the recorded transactions; the counterparty took the leg you paid or refunded theirs.';
        return st || '';
    }

    function parse(v) { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } }

    /** 0.0.205 (fifth review V3/V4): a forward's status only moves FORWARD. pending → sending (claimed for one send) →
     *  sent | review (the send's outcome is unknown: never sent again by Dexicon) | pending or failed (proven not sent);
     *  failed → pending (RETRY); pending → void (the swap was refunded). sent, review and void are final. Every write is a
     *  compare-and-set on the whole stored record, so a stale copy (another page, an older callback) is refused.
     *  0.0.206/0.0.207 (sixth review W1): 0.0.205 decided the CAS by reading the record back, and two passes claiming in the
     *  same millisecond wrote the same JSON, so both read their own value back and both sent. Now each claim carries its
     *  own random `owner` token, and a write counts only if the UPDATE's OWN result (H2's FINAL TABLE, in the same
     *  statement; MDS reports no update count for a bare UPDATE) is exactly one row holding this write's value, token
     *  included. The outcome write is a CAS on the claimed record, so it too lands only for the owner. */
    // sending → sending: only to note the USDT transaction (full hash, nonce) before its broadcast (0.0.208, X2)
    var NEXT = { pending: ['sending', 'void', 'failed'], sending: ['sending', 'sent', 'review', 'pending', 'failed'], failed: ['pending'] };
    function move(mds, old, f, cb) {
        if ((NEXT[old.status] || []).indexOf(f.status) < 0) return cb(new Error('a forward cannot go from ' + old.status + ' to ' + f.status));
        var k = fwdKey(f.hash), ov = JSON.stringify(old), nv = JSON.stringify(f);
        once(mds, "UPDATE ax_kv SET v='" + esc(nv) + "' WHERE k='" + esc(k) + "' AND v='" + esc(ov) + "'", nv, function (ok) {
            cb(ok ? null : new Error('the forward changed meanwhile; this write was refused'));
        });
    }
    /** Run one INSERT/UPDATE; cb(true) only if THIS statement's own result is exactly one row and it holds nv. The store
     *  runs statements one at a time, so of two callers making the same change one gets that row; the other gets no row
     *  (or an error) and must not act. */
    function once(mds, change, nv, cb) {
        mds.sql('SELECT v FROM FINAL TABLE (' + change + ')', function (r) {
            var rows = (r && r.status && r.rows) || [];
            cb(rows.length === 1 && (rows[0].V !== undefined ? rows[0].V : rows[0].v) === nv);
        });
    }
    var OWNS = 0;
    /** A token for one claim: unique per attempt (counter) and per runtime (random), never just a timestamp. */
    function ownerToken() { return Date.now().toString(36) + '.' + (++OWNS) + '.' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2); }
    function esc(x) { return String(x).split("'").join("''"); }
    function copy(f) { return JSON.parse(JSON.stringify(f)); }

    /** Queue a forward for a swap just started. kind 'minima' (MxUSD → Mx address) or 'usdt' (USDT → ETH address). cb(err).
     *  Written once (an INSERT: a swap that already has a forward keeps it as it is). */
    function queueForward(mds, hash, kind, to, cb) {
        to = String(to || '').trim();
        if (kind === 'minima' ? !isMxAddr(to) : !isEthAddr(to)) return cb(new Error('bad forward address'));
        var k = fwdKey(hash), nv = JSON.stringify({ hash: norm(hash), kind: kind, to: to, status: 'pending', attempts: 0, ts: Date.now() });
        once(mds, "INSERT INTO ax_kv (k, v) VALUES ('" + esc(k) + "', '" + esc(nv) + "')", nv, function (ok) {
            cb(ok ? null : new Error('a forward for this swap is already recorded; it was left as it is'));
        });
    }
    /** All forward records (any status), newest first. cb(list). */
    function listForwards(mds, cb) {
        mds.sql("SELECT k, v FROM ax_kv WHERE k LIKE 'door_fwd_%'", function (r) {
            var rows = (r && r.rows) || [], out = [], i, f;
            for (i = 0; i < rows.length; i++) { f = parse(rows[i].V || rows[i].v); if (f) out.push(f); }
            out.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
            cb(out);
        });
    }
    function byHash(list) { var m = {}, i; for (i = 0; i < list.length; i++) m[list[i].hash] = list[i]; return m; }
    /** A FAILED forward (proven not sent) back to pending, so the next service poll sends it again. cb(err|null): a
     *  forward in any other state (sent, review: it may have gone) is refused. */
    function retryForward(mds, hash, cb) {
        mds.kvGet(fwdKey(hash), '', function (v) {
            var old = parse(v); if (!old) return cb(new Error('no forward for this swap'));
            var f = copy(old); f.status = 'pending'; f.attempts = 0; f.err = '';
            move(mds, old, f, cb);
        });
    }

    /**
     * Service side, once per poll: every pending forward whose swap is COMPLETE is carried out — ONE send,
     * recorded as 'sent' with its transaction id; a refunded/failed swap voids its forward. deps = { mds, rpc,
     * ctx (boot ctx), log }. cb() always.
     * 0.0.167 (review, MINOR): the record moved to 'sent' only AFTER the send and a failed save was ignored, so a stop or a
     * failed write between the two sent the forward twice on the next poll. Now 'sending' is SAVED (and checked) before
     * the send — nothing is sent if that save fails — and a 'sending' record this runtime did not start (Dexicon stopped
     * mid-send) becomes 'review': never sent again blindly; the owner checks the chain and taps RETRY.
     */
    var SENDING = {};   // hash → owner token: forwards this runtime is sending now (until their outcome is saved)
    var UNSAVED = {};   // hash → { from: JSON of the claimed record, to: the outcome record } whose write was refused
    function processForwards(deps, cb) {
        var mds = deps.mds, DB = AX.swapdb, TR = AX.trading, D = AX.dec;
        function log(m) { if (deps.log) deps.log(m); }
        listForwards(mds, function (list) {
            AX.flow.each(list, function (old, i, next) {
                var f = copy(old), u = UNSAVED[old.hash];
                // 0.0.208 (X2): an outcome this runtime could not save is written again, from the same claimed record
                if (u && old.status === 'sending' && JSON.stringify(old) === u.from) {
                    return move(mds, old, u.to, function (eU) {
                        if (!eU) { delete UNSAVED[old.hash]; if (SENDING[old.hash] === old.owner) delete SENDING[old.hash]; }
                        log('forward ' + old.hash + ': its outcome (' + u.to.status + (u.to.tx ? ', tx ' + u.to.tx : '') + ') ' + (eU ? 'still could not be saved (' + eU.message + ')' : 'is saved now'));
                        next();
                    });
                }
                if (old.status === 'sending' && (!SENDING[old.hash] || SENDING[old.hash] !== old.owner)) {
                    f.status = 'review'; f.err = 'Dexicon stopped while sending it';
                    log('forward ' + f.hash + ' → ' + f.to + ': was being sent when Dexicon stopped — marked for REVIEW (never re-sent)');
                    return move(mds, old, f, function () { next(); });
                }
                if (old.status !== 'pending') return next();
                DB.getSwap(f.hash, function (e, s) {
                    if (e || !s) return next();
                    if (s.status === 'REFUNDED' || s.status === 'ERROR') { f.status = 'void'; return move(mds, old, f, function () { next(); }); }
                    if (s.status !== 'COMPLETE') return next();
                    var fail = function (why) { f.status = 'failed'; f.err = why; move(mds, old, f, function () { next(); }); };
                    var tokenId = MXUSD, eth = f.kind !== 'minima';
                    if (!eth) {
                        if (!isMxAddr(f.to)) return fail('bad address');
                        var c = TR.forCoinLabel(s.buyToken); if (c) tokenId = c.tokenId;
                        f.amount = D.sub(s.buyAmount, AX.htlc.NOTIFY_AMOUNT);   // the claim paid the 0.0001 notify output from the coin
                        if (!AX.htlc.isDecimal(f.amount) || !D.gt0(f.amount)) return fail('nothing to forward');
                    } else {
                        if (!isEthAddr(f.to)) return fail('bad address');
                        if (!deps.rpc || !deps.ctx) return next();   // the ETH side is not ready yet: nothing is written, tried next poll
                        f.amount = s.buyAmount;
                    }
                    // claim it: pending → sending, only if nobody changed the record since it was read (another pass, a
                    // stale callback); the send starts only once that is durably written
                    f.status = 'sending'; f.sendingAt = Date.now(); f.attempts = (f.attempts || 0) + 1; f.owner = ownerToken();
                    var claimed = copy(f);
                    move(mds, old, claimed, function (eC) {
                        if (eC) { log('forward ' + f.hash + ': not sent — ' + eC.message); return next(); }
                        SENDING[f.hash] = claimed.owner;
                        var done = function (err, tx) {
                            // V4: only a send PROVEN not to have gone out is tried again; an unknown outcome is final (review)
                            var definite = err && (!eth || err.notSent);
                            if (!err) { f.status = 'sent'; f.tx = tx || f.tx || ''; f.err = ''; }
                            else if (definite && err.reserve) { f.err = String(err.message || err); f.status = 'pending'; f.attempts--; delete f.tx; delete f.nonce; }   // 0.0.210: waits for ETH, never counted as a try
                            else if (definite) { f.err = String(err.message || err); f.status = f.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending'; delete f.tx; delete f.nonce; }
                            else {
                                f.status = 'review'; f.err = 'the network gave no clear answer: ' + String(err.message || err);
                                if (err.txHash) f.tx = err.txHash;
                                if (err.nonce != null) f.nonce = err.nonce;
                            }
                            log('forward ' + f.hash + ' ' + f.kind + ' → ' + f.to + ': ' + (err ? f.status + ' (' + f.err + ')' : 'sent ' + f.tx) + (f.tx && err ? ' tx ' + f.tx : ''));
                            move(mds, claimed, f, function (e2) {
                                if (!e2) { if (SENDING[f.hash] === claimed.owner) delete SENDING[f.hash]; return next(); }
                                // X2: kept, with its transaction, and written again on the next pass; until then it stays "sending"
                                // and this runtime's own (never re-sent, never turned into a review that has lost its hash)
                                UNSAVED[f.hash] = { from: JSON.stringify(claimed), to: copy(f) };
                                log('forward ' + f.hash + ': its outcome could not be saved (' + e2.message + ') — kept with tx ' + (f.tx || '(none)') + ' and written again on the next pass; never re-sent');
                                next();
                            });
                        };
                        // X2 (0.0.208): the USDT transfer's full hash and nonce are written on the claimed record BEFORE its broadcast,
                        // so whatever happens after (a lost reply, a refused outcome write, a stop) the record names its transaction
                        var before = function (info, go) {
                            var noted = copy(claimed); noted.tx = info.hash; noted.nonce = info.nonce;
                            move(mds, claimed, noted, function (eN) { if (eN) return go(eN); claimed = noted; f.tx = info.hash; f.nonce = info.nonce; go(null); });
                        };
                        if (!eth) mds.cmdR('send amount:' + f.amount + ' address:' + f.to + ' tokenid:' + tokenId, function (err, resp) { done(err, resp && resp.txpowid); });
                        else AX.wallet.sendUsdt(deps.rpc, deps.ctx.eth.privKey, deps.ctx.eth.address, f.to, f.amount, done, before);
                    });
                });
            }, function () { cb(); });
        });
    }


    // ---------- BOTH AtomiX markets (owner 2026-10-22: "offer both, show both quotes") ----------
    // AtomiX runs two independent books: the MxUSD market (sentinel USDTSWAP, AX.trading.MXUSDT) and the MINIMA
    // market (MINIMASWAP, AX.trading.MINIMA). The vendored engine reads its market from ONE selection —
    // AX.trading.active() — so Dexicon never edits doors/*.js: it flips that selection through the engine's own API
    // (AX.trading.setActive). Book scans read the sentinel synchronously on entry (orderbook.scan), so withMarket()
    // restores the selection before any callback runs. A take reads label/token/take-sentinel synchronously at
    // startLeg and at the post-lock take.send, so the page selects the route (selectMarket) and holds it — no other
    // take may start — until every part's callback has fired. Settlement (service.js) never consults the selection:
    // settle.js attributes each swap by its own recorded label (AX.trading.forCoinLabel).
    var ROUTES = ['mxusdt', 'minima'];
    var BUY_SLIPPAGE = 0.02, EPS = 1e-9, SYM = 'USDT';

    /** Display coin of a route key. */
    function coinOf(key) { return key === 'minima' ? 'MINIMA' : 'MxUSD'; }
    /** Run fn with the engine's market selection set to `key`, restoring the previous selection on return. */
    function withMarket(key, fn) {
        var TR = AX.trading, prev = TR.active();
        TR.setActive(TR.byKey(key));
        try { return fn(); } finally { TR.setActive(prev); }
    }
    /** Select the route for a take (left selected — see above). */
    function selectMarket(key) { return AX.trading.setActive(AX.trading.byKey(key)); }
    /** Scan both books, one after the other. cb({ mxusdt: book|null, minima: book|null }). */
    function scanBoth(cb) {
        var out = {}, i = 0;
        (function next() {
            if (i >= ROUTES.length) return cb(out);
            var k = ROUTES[i++];
            withMarket(k, function () { AX.book.scan(function (err, b) { out[k] = err ? null : (b || {}); next(); }); });
        })();
    }
    /** Makers (not me) with a fillable level on the side a taker needs: sell → their bids, buy → their asks. */
    function liveMakers(book, sell, myId) {
        var n = 0, pk, o, lv, i, B = AX.book, O = AX.order;
        for (pk in (book || {})) {
            o = book[pk];
            if (B.isMine(o, myId)) continue;
            lv = sell ? O.effectiveBids(o, SYM) : O.effectiveAsks(o, SYM);
            for (i = 0; i < lv.length; i++) if (B.levelCap(o, lv[i], sell) > 0) { n++; break; }
        }
        return n;
    }
    /**
     * Quote ONE route for a typed amount — atomix-mds lib/app.js onReview math, unchanged: SELL → `amt` of the route
     * coin straight into the sweep planner; BUY → the USDT typed is converted at the best ask into a coin target,
     * planned within BUY_SLIPPAGE and shaved once if ceil-rounding would overshoot what was typed.
     * Returns { key, coin, sell, plan|null, err|null, best, depth, makers }.
     */
    function planRoute(book, key, sell, amt, myId) {
        var SP = AX.swapplan, B = AX.book, coin = coinOf(key);
        book = book || {};
        var q = B.bestMakers(book, myId), r = { key: key, coin: coin, sell: !!sell, plan: null, err: null,
            best: sell ? q.bestBid : q.bestAsk, depth: SP.sweepDepthMinima(book, sell, myId, sell ? 0 : BUY_SLIPPAGE),
            makers: liveMakers(book, sell, myId) };
        if (amt === '' || amt == null) return r;
        var n = Number(amt);
        if (!(n > 0)) { r.err = 'Enter a valid amount.'; return r; }
        if (!(r.best > 0)) { r.err = 'No AtomiX maker is ' + (sell ? 'buying ' : 'selling ') + coin + ' right now.'; return r; }
        if (sell) r.plan = SP.buildSweepPlan(book, true, String(amt), 0, myId);
        else {
            var target = SP.computeMinima(String(amt), q.bestAsk);
            if (!target) { r.err = 'Amount too small.'; return r; }
            r.plan = SP.buildSweepPlan(book, false, target, BUY_SLIPPAGE, myId);
            if (r.plan.legs.length && r.plan.totalUsdt > n + EPS) {
                var less = SP.legMinima(Number(target) - (r.plan.totalUsdt - n) / q.bestAsk - 1e-6);
                r.plan = SP.buildSweepPlan(book, false, less, BUY_SLIPPAGE, myId);
            }
        }
        if (!r.plan.legs.length) {
            var st = r.plan.stopReason;   // doors 0.1.75+: a swap worth under TAKE_MIN_USD is never started (same words as AtomiX)
            r.err = st === 'below-take-min' ? 'The smallest swap is $' + AX.order.TAKE_MIN_USD + '; this one is worth $' + AX.order.usdWorth(r.plan.underTakeMin) + '.'
                : st === 'below-min' ? 'Below the makers’ minimum trade size.' : 'No liquidity to fill that right now.';
            r.plan = null;
        }
        return r;
    }
    /** Both routes for one form: [mxusdt quote, minima quote]. ids = { mxusdt: myPublicId, minima: myPublicId }. */
    function quoteBoth(books, sell, amt, ids) {
        return ROUTES.map(function (k) { return planRoute((books || {})[k], k, sell, amt, (ids || {})[k]); });
    }

    // ---- the take: the engine's own sweep drivers (doors 0.1.89+, owner 7 Dec 2026: every part of a sweep is an
    // independent swap, started at once, best price first; no part waits on another) ----
    /** The hooks one part takes (atomix-mds lib/app.js makeHooks): right before the lock, a FRESH scan of this route's
     *  book; the maker must still be live AND its current level must still take this part (leg = {minima, usdt}) at its
     *  price and size. A scan that fails proves nothing, so nothing is locked. base = { me, myPublicId, onWithdrawn,
     *  onBook(book) }. */
    function legHooks(key, maker, sell, leg, base) {
        base = base || {};
        return {
            makerLive: function (cb0) {
                // F5 (0.0.204): a scan that never answers (stock mds.js drops a 4xx/5xx) is a "no" after MAKER_LIVE_MS,
                // so nothing is locked; a late answer is ignored
                var t = null, cb = AX.flow.once(function (ok, why) { if (t && g.clearTimeout) g.clearTimeout(t); cb0(ok, why || null); });
                if (typeof g.setTimeout === 'function') t = g.setTimeout(function () { cb(false, 'Not started, nothing was locked: the maker check (book scan) did not answer within ' + MAKER_LIVE_MS / 1000 + ' s.'); }, MAKER_LIVE_MS);
                try { withMarket(key, function () {
                    AX.book.scan(function (err, book) {
                        if (err || !book) return cb(false);
                        if (base.onBook) base.onBook(book);
                        var cur = book[maker.signerPk];
                        if (!AX.book.makerLive(cur, sell)) return cb(false);
                        var why = leg ? AX.book.levelCovers(cur, sell, leg.minima, leg.usdt) : null;
                        cb(!why, why ? 'Not started, nothing was locked: ' + why + '.' : null);
                    });
                }); } catch (e) { cb(false); }
            },
            me: base.me, myPublicId: base.myPublicId, onWithdrawn: base.onWithdrawn
        };
    }
    /** Run one take as the engine's sweep (sweepSell / sweepBuy), holding this route's market selection until it has
     *  finished. say(text) gets every status line (every part, in the engine's words). done(text, rows): the final line,
     *  and the swap row of each part that locked or MAY have locked, matched by the swap hash the engine reports for that
     *  part (0.0.204, fourth review F4: never by time, direction or role: a take in another window at the same moment
     *  is not this one), each with outcome 'locked' or 'unknown'. A part with a hash but no row yet is still listed. */
    function sweep(plan, key, base, say, done) {
        var EN = AX.engine, last = '';
        selectMarket(key);
        (plan.sell ? EN.sweepSell : EN.sweepBuy)(plan.legs, function (leg) { return legHooks(key, leg.maker, !!plan.sell, leg, base); },
            function (text) { last = text; say(text); },
            AX.flow.once(function (parts) {
                var mine = (parts || []).filter(function (p) { return p.hash && p.outcome !== 'notsent'; });
                AX.swapdb.allSwaps(function (e, rows) {
                    var by = {};
                    (rows || []).forEach(function (r) { by[AX.swapdb.norm(r.hash)] = r; });
                    done(last, mine.map(function (p) {
                        var r = by[AX.swapdb.norm(p.hash)] || { hash: p.hash };
                        return Object.assign({}, r, { outcome: p.outcome });
                    }));
                });
            }));
    }

    /** The activity line for one part of a finished take (a row from sweep's done). F6 (0.0.204): a part whose lock
     *  outcome is unknown is said as such, never as locked. */
    function partLine(r) {
        var what = r.sellAmount ? r.sellAmount + ' ' + r.sellToken + ' for ' + r.buyAmount + ' ' + r.buyToken : 'a sweep part';
        return 'AtomiX: ' + (r.outcome === 'unknown' ? 'MAY have locked ' + what + ' (outcome unknown; its card stays open until the lock is found or refunded)' : 'locked ' + what) + ' — swap ' + r.hash;
    }

    AX.door = { partLine: partLine, ROUTES: ROUTES, MAKER_LIVE_MS: MAKER_LIVE_MS, legHooks: legHooks, sweep: sweep, BUY_SLIPPAGE: BUY_SLIPPAGE, coinOf: coinOf, withMarket: withMarket, selectMarket: selectMarket, scanBoth: scanBoth,
        liveMakers: liveMakers, planRoute: planRoute, quoteBoth: quoteBoth,
        MXUSD: MXUSD, MAX_ATTEMPTS: MAX_ATTEMPTS, FOREIGN_SWAPS: FOREIGN_SWAPS, label: label, isEthAddr: isEthAddr, isMxAddr: isMxAddr, fwdKey: fwdKey, txIds: txIds, statusText: statusText,
        queueForward: queueForward, listForwards: listForwards, byHash: byHash, retryForward: retryForward, processForwards: processForwards };
})(typeof globalThis !== 'undefined' ? globalThis : this);
