/* lib/door.js — naming, leg tx ids, forward queue. */
(function () {
    var D = AX.door;
    T.eq('label: engine legacy label → MxUSD', D.label('mxUSDT'), 'MxUSD');
    T.eq('label: token id → MxUSD', D.label('0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90'), 'MxUSD');
    T.eq('label: ETH leg → USDT', D.label('ETH:0xdac17f958d2ee523a2206206994597c13d831ec7'), 'USDT');
    T.eq('label: 0x00 → MINIMA', D.label('0x00'), 'MINIMA');
    T.ok('isMxAddr: Mx form', D.isMxAddr('MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G'));
    T.ok('isMxAddr: hex form', D.isMxAddr('0x0CDCD61692F186EB0BBCFA289F438043F586FF7B3F6864193358E29166E8454A'));
    T.ok('isMxAddr: rejects injection', !D.isMxAddr('MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G amount:1'));
    T.ok('isEthAddr', D.isEthAddr('0xdAC17F958D2ee523a2206206994597C13D831ec7') && !D.isEthAddr('0xdac1'));
    T.eq('fwdKey normalises', D.fwdKey('0xABCD'), 'door_fwd_abcd');

    var H1 = '0x' + '11'.repeat(32), H2 = '0x' + '22'.repeat(32), H3 = '0x' + '33'.repeat(32);
    var ids = D.txIds([{ token: 'ETH:0xdac17f958d2ee523a2206206994597c13d831ec7', note: H1 }, { token: '0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90', note: H2 },
        { token: 'minima', note: H2 }, { token: 'ETH', note: 'confirmed on-chain' }, { token: 'minima', note: H3 }]);
    T.eq('txIds: ETH leg', ids.eth, [H1]);
    T.eq('txIds: Minima leg, deduped, full ids', ids.minima, [H2, H3]);

    var s = { sellToken: 'USDT', sellAmount: '10', buyToken: 'mxUSDT', buyAmount: '9.9', status: 'COMPLETE' };
    T.ok('statusText never says the legacy label', D.statusText(s, null).indexOf('mxUSDT') < 0 && D.statusText(s, null).indexOf('MxUSD') >= 0);
    T.ok('statusText: forward sent names the full destination', D.statusText(s, { status: 'sent', amount: '9.8999', to: 'MxABC' }).indexOf('MxABC') > 0);

    // ---- forward queue against a mock kv + mock swapdb ----
    var kv = {}, cmds = [], mds = {
        kvSet: function (k, v, cb) { kv[k] = String(v); cb && cb(null); },
        kvGet: function (k, d, cb) { cb(kv[k] === undefined ? d : kv[k]); },
        // the store's SQL as H2 runs it: the list, a compare-and-set UPDATE, a create-once INSERT; a bare UPDATE/INSERT
        // answers nothing (MDS: results:false); one wrapped in SELECT v FROM FINAL TABLE (...) answers the rows IT changed
        sql: function (q, cb) {
            var S = "'((?:[^']|'')*)'", un = function (x) { return x.split("''").join("'"); }, m, n = null, W = 'SELECT v FROM FINAL TABLE (';
            if (q.indexOf(W) === 0 && q.charAt(q.length - 1) === ')') { q = q.slice(W.length, -1); n = true; }
            var out = function (v) { return cb(n ? { status: true, rows: v === null ? [] : [{ V: v }] } : { status: true, results: false }); };
            if ((m = new RegExp('^UPDATE ax_kv SET v=' + S + ' WHERE k=' + S + ' AND v=' + S + '$').exec(q))) {
                if (mds.failWrite && mds.failWrite(un(m[2]))) return cb({ status: false, error: 'sql failed: Database is closed' });
                if (kv[un(m[2])] !== un(m[3])) return out(null);
                kv[un(m[2])] = un(m[1]); return out(un(m[1]));
            }
            if ((m = new RegExp('^INSERT INTO ax_kv \\(k, v\\) VALUES \\(' + S + ', ' + S + '\\)$').exec(q))) {
                if (kv[un(m[1])] !== undefined) return cb({ status: false, error: 'Unique index or primary key violation' });
                kv[un(m[1])] = un(m[2]); return out(un(m[2]));
            }
            var rows = []; for (var k in kv) if (k.indexOf('door_fwd_') === 0) rows.push({ K: k, V: kv[k] }); cb({ status: true, rows: rows });
        },
        cmdR: function (c, cb) { cmds.push(c); cb(null, { txpowid: '0x' + 'aa'.repeat(32) }); }
    };
    var swaps = {}; var realGet = AX.swapdb.getSwap; AX.swapdb.getSwap = function (h, cb) { cb(null, swaps[AX.swapdb.norm(h)] || null); };
    var realSend = AX.wallet.sendUsdt, usdtSends = [];
    AX.wallet.sendUsdt = function (rpc, priv, from, to, amt, cb) { usdtSends.push([to, amt]); cb(null, '0x' + 'bb'.repeat(32)); };
    D.queueForward(mds, H1, 'minima', 'bad address', function (e) { T.ok('queueForward rejects a bad Mx address', !!e); });
    D.queueForward(mds, H1, 'minima', 'MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G', function (e) { T.ok('queueForward minima ok', !e); });
    D.queueForward(mds, H2, 'usdt', '0xdAC17F958D2ee523a2206206994597C13D831ec7', function (e) { T.ok('queueForward usdt ok', !e); });
    D.queueForward(mds, H3, 'usdt', '0xdAC17F958D2ee523a2206206994597C13D831ec7', function (e) { T.ok('queueForward usdt ok (2)', !e); });
    swaps[AX.swapdb.norm(H1)] = { hash: H1, status: 'STARTED', buyToken: 'mxUSDT', buyAmount: '9.9' };
    swaps[AX.swapdb.norm(H2)] = { hash: H2, status: 'COMPLETE', buyToken: 'USDT', buyAmount: '4.95' };
    swaps[AX.swapdb.norm(H3)] = { hash: H3, status: 'REFUNDED', buyToken: 'USDT', buyAmount: '1' };
    D.processForwards({ mds: mds, rpc: {}, ctx: { eth: { privKey: '0x01', address: '0x' + '00'.repeat(20) } } }, function () {
        D.listForwards(mds, function (list) {
            var m = D.byHash(list);
            T.eq('pending swap: forward still pending, untouched', m[AX.swapdb.norm(H1)].status, 'pending');
            T.eq('complete swap: USDT forwarded once', usdtSends, [['0xdAC17F958D2ee523a2206206994597C13D831ec7', '4.95']]);
            T.eq('complete swap: recorded as sent with the full tx id', [m[AX.swapdb.norm(H2)].status, m[AX.swapdb.norm(H2)].tx], ['sent', '0x' + 'bb'.repeat(32)]);
            T.eq('refunded swap: forward voided', m[AX.swapdb.norm(H3)].status, 'void');
            T.eq('no Minima send fired yet', cmds.length, 0);
            swaps[AX.swapdb.norm(H1)].status = 'COMPLETE';
            D.processForwards({ mds: mds }, function () {
                T.eq('MxUSD forward = buyAmount minus the 0.0001 notify output, one send, exact token id',
                    cmds, ['send amount:9.8999 address:MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G tokenid:0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90']);
                D.processForwards({ mds: mds }, function () {
                    T.eq('a sent forward is never re-sent', cmds.length, 1);
                    // failure path: a failing send keeps the row pending (with the reason) until MAX_ATTEMPTS
                    var H4 = '0x' + '44'.repeat(32);
                    swaps[AX.swapdb.norm(H4)] = { hash: H4, status: 'COMPLETE', buyToken: 'mxUSDT', buyAmount: '1' };
                    mds.cmdR = function (c, cb) { cb(new Error('cmd failed: send — Insufficient funds')); };
                    D.queueForward(mds, H4, 'minima', 'MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G', function () {
                        D.processForwards({ mds: mds }, function () {
                            D.listForwards(mds, function (l2) {
                                var f = D.byHash(l2)[AX.swapdb.norm(H4)];
                                T.eq('failed send: still pending with the reason, attempts counted', [f.status, f.attempts, /Insufficient/.test(f.err)], ['pending', 1, true]);
                                f.attempts = D.MAX_ATTEMPTS - 1; kv[D.fwdKey(H4)] = JSON.stringify(f);
                                D.processForwards({ mds: mds }, function () {
                                    D.listForwards(mds, function (l3) {
                                        T.eq('after MAX_ATTEMPTS the forward is marked failed', D.byHash(l3)[AX.swapdb.norm(H4)].status, 'failed');
                                        D.retryForward(mds, H4, function () {
                                            D.listForwards(mds, function (l4) { T.eq('retry resets to pending', D.byHash(l4)[AX.swapdb.norm(H4)].status, 'pending'); });
                                        });
                                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    });
    // F4 (0.0.204): a forward is written once; queueing the same swap again never replaces it (a sent one stays sent)
    (function () {
        var H7 = '0x' + '77'.repeat(32), got = null;
        kv[D.fwdKey(H7)] = JSON.stringify({ hash: AX.swapdb.norm(H7), kind: 'minima', to: 'MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G', status: 'sent', attempts: 1, txid: '0x' + 'dd'.repeat(32), ts: 1 });
        D.queueForward(mds, H7, 'minima', 'MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G', function (e) { got = e; });
        T.eq('F4: queueing a forward for a swap that already has one (sent) is refused, and the sent record stays sent',
            [!!got, JSON.parse(kv[D.fwdKey(H7)]).status], [true, 'sent']);
        delete kv[D.fwdKey(H7)];
    })();
    // 0.0.205, fifth review V3/V4: a forward's status only moves forward; an unknown send outcome is never sent again
    (function () {
        var ADDR = '0xdAC17F958D2ee523a2206206994597C13D831ec7', H8 = '0x' + '88'.repeat(32), H9 = '0x' + '99'.repeat(32), HA = '0x' + 'a8'.repeat(32);
        var deps = { mds: mds, rpc: {}, ctx: { eth: { privKey: '0x01', address: '0x' + '00'.repeat(20) } } };
        var realUsdt = AX.wallet.sendUsdt, realGetSwap = AX.swapdb.getSwap, pays = [], answer = null;
        AX.wallet.sendUsdt = function (rpc, priv, from, to, amt, cb) { pays.push(to + ':' + amt); answer(cb); };
        Object.keys(kv).forEach(function (k) { if (k.indexOf('door_fwd_') === 0) delete kv[k]; });
        [H8, H9, HA].forEach(function (h) { swaps[AX.swapdb.norm(h)] = { hash: h, status: 'COMPLETE', buyToken: 'USDT', buyAmount: '10' }; });
        var st = function (h) { return JSON.parse(kv[D.fwdKey(h)]).status; };
        // V4: a 10 USDT transfer whose reply was lost (MAY have gone out) → review; later polls never pay it again
        D.queueForward(mds, H8, 'usdt', ADDR, function () { });
        answer = function (cb) { var e = new Error('eth_sendRawTransaction failed on all RPCs: transport'); e.txHash = '0x' + 'f8'.repeat(32); e.nonce = 7; cb(e); };
        D.processForwards(deps, function () { });
        answer = function (cb) { cb(null, '0x' + 'f9'.repeat(32)); };
        D.processForwards(deps, function () { }); D.processForwards(deps, function () { });
        T.eq('V4: an unknown send outcome → review (with the full tx hash), never paid again by a later poll (0.0.204: pending, paid again)',
            [pays.length, st(H8), JSON.parse(kv[D.fwdKey(H8)]).tx === '0x' + 'f8'.repeat(32)], [1, 'review', true]);   // 0.0.208: the hash is the record's tx
        var rv = null; D.retryForward(mds, H8, function (e) { rv = e; });
        T.eq('V3: RETRY of a forward in review is refused: it stays review, nothing is sent', [!!rv, st(H8), pays.length], [true, 'review', 1]);
        // a send PROVEN not to have gone out is tried again
        pays = []; D.queueForward(mds, H9, 'usdt', ADDR, function () { });
        answer = function (cb) { var e = new Error('ETH_FEE_REFUSED: nothing was signed'); e.notSent = true; cb(e); };
        D.processForwards(deps, function () { });
        T.eq('V4: a send proven not to have gone out stays pending', [pays.length, st(H9)], [1, 'pending']);
        answer = function (cb) { cb(null, '0x' + 'fa'.repeat(32)); };
        D.processForwards(deps, function () { });
        T.eq('V4: and is sent on the next poll', [pays.length, st(H9)], [2, 'sent']);
        var r9 = null; D.retryForward(mds, H9, function (e) { r9 = e; });
        T.eq('V3: RETRY of a SENT forward is refused and it stays sent (0.0.204: back to pending, paid twice)', [!!r9, st(H9)], [true, 'sent']);
        // V3: a stale pass (its swap read answered late) after a newer pass sent the forward: refused, paid once
        pays = []; D.queueForward(mds, HA, 'usdt', ADDR, function () { });
        var held = [];
        AX.swapdb.getSwap = function (h, cb) { if (held.length === 0 && AX.swapdb.norm(h) === AX.swapdb.norm(HA)) return held.push(function () { cb(null, swaps[AX.swapdb.norm(h)]); }); cb(null, swaps[AX.swapdb.norm(h)] || null); };
        D.processForwards(deps, function () { });          // pass 1 waits on its swap read
        D.processForwards(deps, function () { });          // pass 2 sends it
        held.shift()();                                     // pass 1 resumes with its stale copy
        T.eq('V3: a stale pass resumed after a newer pass sent the forward is refused: paid once, stays sent (0.0.204: paid twice)', [pays.length, st(HA)], [1, 'sent']);
        // review of 0.0.205: two passes claim the same forward in the same millisecond. Both read it pending and write the
        // same 'sending' JSON; only the one whose UPDATE changed the row may send (0.0.205 read the record back: both sent)
        var HB = '0x' + 'b8'.repeat(32), realNow = Date.now; swaps[AX.swapdb.norm(HB)] = { hash: HB, status: 'COMPLETE', buyToken: 'USDT', buyAmount: '10' };
        pays = []; held = []; D.queueForward(mds, HB, 'usdt', ADDR, function () { });
        var sends = []; answer = function (cb) { sends.push(cb); };                           // a send answers late
        AX.swapdb.getSwap = function (h, cb) { if (AX.swapdb.norm(h) === AX.swapdb.norm(HB)) return held.push(function () { cb(null, swaps[AX.swapdb.norm(h)]); }); cb(null, swaps[AX.swapdb.norm(h)] || null); };
        Date.now = function () { return 1796700000000; };
        D.processForwards(deps, function () { }); D.processForwards(deps, function () { });   // both read it pending
        T.eq('review: two passes, both holding the pending record', held.length, 2);
        held.shift()(); held.shift()();                                     // both claim in the same ms, before either send answers
        Date.now = realNow;
        var claimB = JSON.parse(kv[D.fwdKey(HB)]);
        T.ok('W1: the claim stores its own owner token', claimB.status === 'sending' && typeof claimB.owner === 'string' && claimB.owner.length > 16);
        while (sends.length) sends.shift()(null, '0x' + 'fb'.repeat(32));
        T.eq('review: two passes claiming one forward in the same millisecond send it ONCE (0.0.205: twice)', [pays.length, st(HB)], [1, 'sent']);
        // W1: the outcome is written only by the owner: a claim whose stored owner is no longer its own token writes nothing
        var HC = '0x' + 'c8'.repeat(32); swaps[AX.swapdb.norm(HC)] = { hash: HC, status: 'COMPLETE', buyToken: 'USDT', buyAmount: '10' };
        pays = []; D.queueForward(mds, HC, 'usdt', ADDR, function () { });
        D.processForwards(deps, function () { });                          // claims and sends; the send answers late
        var other = JSON.parse(kv[D.fwdKey(HC)]); other.owner = 'another-attempt'; kv[D.fwdKey(HC)] = JSON.stringify(other);
        while (sends.length) sends.shift()(null, '0x' + 'fc'.repeat(32));
        var fC = JSON.parse(kv[D.fwdKey(HC)]);
        T.eq('W1: an outcome write from an attempt that no longer owns the claim is refused', [pays.length, fC.status, fC.owner], [1, 'sending', 'another-attempt']);

        // X2 (sixth review, part 2): a USDT forward names its transaction (full hash, nonce) on the record BEFORE the broadcast
        var HD = '0x' + 'd8'.repeat(32), TXD = '0x' + 'e7'.repeat(32), atBroadcast = null;
        swaps[AX.swapdb.norm(HD)] = { hash: HD, status: 'COMPLETE', buyToken: 'USDT', buyAmount: '10' };
        AX.wallet.sendUsdt = function (rpc, priv, from, to, amt, cb, before) {
            pays.push(to + ':' + amt);
            if (!before) { var e0 = new Error('eth_sendRawTransaction failed on all RPCs: transport'); e0.txHash = TXD; e0.nonce = 7; return cb(e0); }
            before({ hash: TXD, nonce: 7 }, function (eb) {
                if (eb) { var en = new Error('not recorded: ' + eb.message); en.notSent = true; return cb(en); }
                atBroadcast = JSON.parse(kv[D.fwdKey(HD)]);
                var e = new Error('eth_sendRawTransaction failed on all RPCs: transport'); e.txHash = TXD; e.nonce = 7; cb(e);
            });
        };
        pays = []; D.queueForward(mds, HD, 'usdt', ADDR, function () { });
        D.processForwards(deps, function () { });
        var fD = JSON.parse(kv[D.fwdKey(HD)]), sD = D.statusText(swaps[AX.swapdb.norm(HD)], fD);
        T.eq('X2: the transfer\'s full hash and nonce are on the record before its broadcast; its reply lost → review with them',
            [!!atBroadcast && atBroadcast.status, atBroadcast && atBroadcast.tx, atBroadcast && atBroadcast.nonce, fD.status, fD.tx, fD.nonce, pays.length], ['sending', TXD, 7, 'review', TXD, 7, 1]);
        T.ok('X2: the review card shows that transaction in full, says to check it first, and never invites a send while it is pending',
            sD.indexOf(TXD) > 0 && sD.indexOf('nonce 7') > 0 && /Check Ethereum transaction 0x[0-9a-f]{64}/.test(sD)
            && /Do not send it yourself while that transaction is pending/.test(sD) && !/if nothing arrived, send it yourself/.test(sD));
        // X2: a sent forward whose outcome write is refused keeps its transaction: written again on the next pass, never review
        var HE = '0x' + 'e8'.repeat(32), refuseOutcome = 1;
        swaps[AX.swapdb.norm(HE)] = { hash: HE, status: 'COMPLETE', buyToken: 'mxUSDT', buyAmount: '2' };
        var realCmdE = mds.cmdR, sendsE = 0;
        mds.cmdR = function (c, cb) { sendsE++; cb(null, { txpowid: '0x' + 'f1'.repeat(32) }); };
        mds.failWrite = function (k) { if (k !== D.fwdKey(HE)) return false; var rec = JSON.parse(kv[k]); return rec.status === 'sending' && refuseOutcome-- > 0; };
        D.queueForward(mds, HE, 'minima', 'MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G', function () { });
        D.processForwards(deps, function () { });
        var e1 = JSON.parse(kv[D.fwdKey(HE)]).status;
        D.processForwards(deps, function () { });
        var fE = JSON.parse(kv[D.fwdKey(HE)]);
        T.eq('X2: a sent forward whose outcome could not be saved stays "sending" (not review), and the next pass saves it as sent with its transaction; sent once (0.0.207: review, its tx lost)',
            [e1, fE.status, fE.tx, sendsE], ['sending', 'sent', '0x' + 'f1'.repeat(32), 1]);
        mds.failWrite = null; mds.cmdR = realCmdE;
        // X2: a record left "sending" by a runtime that stopped keeps the transaction it noted: review names it
        var HF = '0x' + 'f8'.repeat(32), TXF = '0x' + 'ab'.repeat(32);
        swaps[AX.swapdb.norm(HF)] = { hash: HF, status: 'COMPLETE', buyToken: 'USDT', buyAmount: '3' };
        kv[D.fwdKey(HF)] = JSON.stringify({ hash: AX.swapdb.norm(HF), kind: 'usdt', to: ADDR, status: 'sending', attempts: 1, owner: 'a-runtime-that-stopped', tx: TXF, nonce: 9, amount: '3', ts: 1 });
        D.processForwards(deps, function () { });
        var fF = JSON.parse(kv[D.fwdKey(HF)]);
        T.eq('X2: stopped mid-send → review, the noted transaction kept, and the card shows it in full', [fF.status, fF.tx, fF.nonce, D.statusText(swaps[AX.swapdb.norm(HF)], fF).indexOf(TXF + ' (nonce 9') > 0], ['review', TXF, 9, true]);
        AX.wallet.sendUsdt = realUsdt; AX.swapdb.getSwap = realGetSwap;
    })();
    // 0.0.167 (review, MINOR): 'sending' is saved (checked) BEFORE the send; a failed save sends nothing; a 'sending' record
    // this runtime did not start (Dexicon stopped mid-send) becomes 'review' — never sent again blindly
    (function () {
        var H5 = '0x' + '55'.repeat(32), H6 = '0x' + '66'.repeat(32), failSave = false, seenSending = null;
        swaps[AX.swapdb.norm(H5)] = { hash: H5, status: 'COMPLETE', buyToken: 'mxUSDT', buyAmount: '2' };
        swaps[AX.swapdb.norm(H6)] = { hash: H6, status: 'COMPLETE', buyToken: 'mxUSDT', buyAmount: '3' };
        var realCmd = mds.cmdR;
        mds.failWrite = function (k) { return failSave && k === 'door_fwd_' + AX.swapdb.norm(H5); };
        mds.cmdR = function (c, cb) { seenSending = JSON.parse(kv['door_fwd_' + AX.swapdb.norm(H5)]).status; cmds.push(c); cb(null, { txpowid: '0x' + 'cc'.repeat(32) }); };
        Object.keys(kv).forEach(function (k) { if (k.indexOf('door_fwd_') === 0) delete kv[k]; });
        D.queueForward(mds, H5, 'minima', 'MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G', function () { });
        cmds.length = 0; failSave = true;
        D.processForwards({ mds: mds }, function () {
            T.eq('0.0.167: the sending record could not be saved → nothing sent, still pending', [cmds.length, JSON.parse(kv['door_fwd_' + AX.swapdb.norm(H5)]).status], [0, 'pending']);
        });
        failSave = false;
        D.processForwards({ mds: mds }, function () {
            T.eq('0.0.167: sent only once "sending" was saved', [seenSending, JSON.parse(kv['door_fwd_' + AX.swapdb.norm(H5)]).status, cmds.length], ['sending', 'sent', 1]);
        });
        // a record left 'sending' by a runtime that stopped mid-send
        kv['door_fwd_' + AX.swapdb.norm(H6)] = JSON.stringify({ hash: AX.swapdb.norm(H6), kind: 'minima', to: 'MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G', status: 'sending', attempts: 1, ts: 1 });
        cmds.length = 0;
        D.processForwards({ mds: mds }, function () {
            var f6 = JSON.parse(kv['door_fwd_' + AX.swapdb.norm(H6)]);
            T.eq('0.0.167: "sending" from a stopped runtime → review, never re-sent', [f6.status, cmds.length], ['review', 0]);
            T.ok('0.0.167: review says to check the chain', /may already have been sent/.test(D.statusText(swaps[AX.swapdb.norm(H6)], f6)));
        });
        mds.failWrite = null; mds.cmdR = realCmd;
    })();
    AX.swapdb.getSwap = realGet; AX.wallet.sendUsdt = realSend;
})();

/* lib/door.js — BOTH AtomiX markets: route selection through the engine's own AX.trading API, both quotes. */
(function () {
    var D = AX.door, TR = AX.trading;
    T.eq('routes: MxUSD market then MINIMA market', D.ROUTES, ['mxusdt', 'minima']);
    T.eq('coinOf names MxUSD, never the legacy label', [D.coinOf('mxusdt'), D.coinOf('minima')], ['MxUSD', 'MINIMA']);

    TR.setActive(TR.MXUSDT);
    var seen = D.withMarket('minima', function () { return TR.active().orderBookAddr; });
    T.eq('withMarket: engine sees the MINIMA sentinel inside', seen, TR.MINIMA.orderBookAddr);
    T.ok('withMarket: selection restored after', TR.active() === TR.MXUSDT);
    try { D.withMarket('minima', function () { throw new Error('x'); }); } catch (e) { }
    T.ok('withMarket: selection restored after a throw', TR.active() === TR.MXUSDT);
    D.selectMarket('minima');
    T.ok('selectMarket: take path holds the MINIMA market', TR.active() === TR.MINIMA && AX.take.address() === TR.MINIMA.takeAddr);
    D.selectMarket('mxusdt');

    // scanBoth asks the node for BOTH sentinels, each with the selection it belongs to, and leaves the selection alone.
    var realCmd = AX.mds.cmd, realCmdR = AX.mds.cmdR, asked = [];
    AX.mds.cmd = function (c, cb) { var m = /address:(0x[0-9A-F]+)/i.exec(c); if (/^coins /.test(c)) asked.push(m && m[1]); cb({ status: true, response: [] }); };
    AX.mds.cmdR = function (c, cb) { cb(c === 'block' ? null : new Error('unexpected ' + c), { block: '1000' }); };   // doors 0.1.89+: the scan reads the tip
    var got = null; D.scanBoth(function (b) { got = b; });
    AX.mds.cmd = realCmd; AX.mds.cmdR = realCmdR;
    T.eq('scanBoth: scans USDTSWAP then MINIMASWAP', asked, [TR.MXUSDT.orderBookAddr, TR.MINIMA.orderBookAddr]);
    T.eq('scanBoth: one (empty) book per market', got, { mxusdt: {}, minima: {} });
    T.ok('scanBoth: selection untouched', TR.active() === TR.MXUSDT);

    // Synthetic books: the MxUSD market quotes ~1 USDT, the MINIMA market ~0.02 USDT; two makers each.
    function mk(pk, bid, ask, depth) {
        var o = AX.order.fromJson({ mpk: '0x01', eth: '0x' + '02'.repeat(20), cid: '', ts: 1, bal: { m: depth, u: depth * bid },
            pairs: { USDT: { en: true, buy: ask, sell: bid, min: 0, bids: [{ p: bid, a: depth }], asks: [{ p: ask, a: depth }] } } });
        o.signerPk = pk; return o;
    }
    var books = {
        mxusdt: { '0xa1': mk('0xa1', 0.99, 1.01, 100), '0xa2': mk('0xa2', 0.98, 1.02, 100) },
        minima: { '0xb1': mk('0xb1', 0.019, 0.021, 10000), '0xb2': mk('0xb2', 0.018, 0.022, 10000) }
    };
    var buy = D.quoteBoth(books, false, '10', {});
    T.eq('ENTER quotes both routes in order', buy.map(function (r) { return r.key + ':' + r.coin; }), ['mxusdt:MxUSD', 'minima:MINIMA']);
    T.ok('ENTER MxUSD route: 10 USDT buys ~9.9 MxUSD at the best ask', buy[0].plan && Math.abs(buy[0].plan.filledMinima - 9.90099) < 1e-4 && buy[0].plan.totalUsdt <= 10 + 1e-9);
    T.ok('ENTER MINIMA route: 10 USDT buys ~476 MINIMA, never over budget', buy[1].plan && Math.abs(buy[1].plan.filledMinima - 476.190476) < 1e-3 && buy[1].plan.totalUsdt <= 10 + 1e-9);
    T.eq('ENTER: live makers counted per market', [buy[0].makers, buy[1].makers], [2, 2]);
    T.ok('ENTER: ceilings are each market’s own depth (MINIMA: second ask is beyond 2% slippage)', buy[0].depth === 200 && buy[1].depth === 10000);
    var sell = D.quoteBoth(books, true, '5', {});
    T.ok('EXIT MxUSD route: 5 MxUSD → 4.95 USDT at the best bid', sell[0].plan && Math.abs(sell[0].plan.totalUsdt - 4.95) < 1e-9);
    // doors 0.1.75+ (owner, 30 Nov 2026): a swap worth under $1 is never started — 5 MINIMA at 0.019 is $0.095
    T.eq('EXIT MINIMA route: 5 MINIMA → 0.095 USDT is under the $1 smallest swap: refused, in AtomiX\'s words', [sell[1].plan, sell[1].err],
        [null, 'The smallest swap is $1; this one is worth $0.095.']);
    var sell100 = D.quoteBoth(books, true, '100', {});
    T.ok('EXIT MINIMA route: 100 MINIMA → 1.9 USDT at the best bid', sell100[1].plan && Math.abs(sell100[1].plan.totalUsdt - 1.9) < 1e-9);
    T.eq('no-amount quote: best prices only, no plan', [D.planRoute(books.minima, 'minima', true, '', null).plan, D.planRoute(books.minima, 'minima', true, '', null).best], [null, 0.019]);
    var none = D.planRoute({}, 'minima', false, '10', null);
    T.ok('empty book: names the coin and refuses', !none.plan && /selling MINIMA/.test(none.err));
    // ---------- the take (doors 0.1.89+): the engine's own sweep, every part at once; hooks re-check the maker's level ----------
    (function () {
        var B = AX.book, EN = AX.engine, DBX = AX.swapdb, keep = { scan: B.scan, ss: EN.sweepSell, sb: EN.sweepBuy, all: DBX.allSwaps };
        try {
            var scanned = [], fresh = books.minima, seen = null;
            B.scan = function (cb) { scanned.push(TR.active().key); cb(null, fresh); };
            var hk = D.legHooks('minima', fresh['0xb1'], true, { minima: '100', usdt: '1.9' }, { onBook: function (b) { seen = b; } });
            var live = null; hk.makerLive(function (ok, why) { live = [ok, why]; });
            T.eq('legHooks: a fresh scan of the ROUTE\'s book (MINIMA market), the level still takes the part → live', [scanned, live, seen === fresh], [['minima'], [true, null], true]);
            live = null; D.legHooks('minima', fresh['0xb1'], true, { minima: '20000', usdt: '380' }, {}).makerLive(function (ok, why) { live = [ok, why]; });
            T.ok('legHooks: a part bigger than the maker\'s current level → not live, says why, nothing locked', live && live[0] === false && /^Not started, nothing was locked: /.test(live[1]));
            B.scan = function (cb) { cb(new Error('no tip')); };
            live = null; hk.makerLive(function (ok) { live = ok; });
            T.eq('legHooks: a scan that fails proves nothing → not live', live, false);
            // F5 (0.0.204): a scan that never answers is a "no" after MAKER_LIVE_MS; its late answer is ignored
            var late = null, timers = [], realST = globalThis.setTimeout;
            B.scan = function (cb) { late = cb; };
            globalThis.setTimeout = function (fn, ms) { timers.push([fn, ms]); return timers.length; };
            var hung = [];
            try { hk.makerLive(function (ok, why) { hung.push([ok, why]); }); } finally { globalThis.setTimeout = realST; }
            var t5 = timers.filter(function (x) { return x[1] === D.MAKER_LIVE_MS; })[0];
            if (t5) t5[0]();
            if (late) late(null, fresh);
            T.eq('F5: a maker scan that never answers → not live after ' + (D.MAKER_LIVE_MS / 1000) + ' s, nothing locked, and its late answer is ignored',
                [hung.length, hung[0] && hung[0][0], !!(hung[0] && /did not answer within 30 s/.test(hung[0][1]))], [1, false, true]);

            var t0 = Date.now(), driver = null, lines = [], fin = null;
            EN.sweepSell = function (legs, hooksFor, say, ended) { driver = { sell: true, n: legs.length, hooks: hooksFor(legs[0]), say: say, ended: ended }; };
            EN.sweepBuy = function (legs, hooksFor, say, ended) { driver = { sell: false, n: legs.length, hooks: hooksFor(legs[0]), say: say, ended: ended }; };
            // F4 (0.0.204): 'ee' is a take in ANOTHER window at the same moment (same role, direction, time): never this one's
            DBX.allSwaps = function (cb) { cb(null, [
                { hash: 'aa', role: 'INITIATOR', direction: 'MINIMA_TO_ERC20', status: 'LOCKED', created: t0 + 5, sellAmount: '100', sellToken: 'MINIMA', buyAmount: '1.9', buyToken: 'USDT' },
                { hash: 'bb', role: 'INITIATOR', direction: 'MINIMA_TO_ERC20', status: 'STARTED', created: t0 + 6, sellAmount: '100', sellToken: 'MINIMA', buyAmount: '1.8', buyToken: 'USDT' },
                { hash: 'cc', role: 'INITIATOR', direction: 'MINIMA_TO_ERC20', status: 'LOCKED', created: t0 - 60000 },
                { hash: 'dd', role: 'RESPONDER', direction: 'MINIMA_TO_ERC20', status: 'LOCKED', created: t0 + 7 },
                { hash: 'ee', role: 'INITIATOR', direction: 'MINIMA_TO_ERC20', status: 'LOCKED', created: t0 + 8 }]); };
            var plan = { sell: true, legs: [{ maker: fresh['0xb1'], minima: '100', usdt: '1.9' }, { maker: fresh['0xb2'], minima: '100', usdt: '1.8' }] };
            D.selectMarket('mxusdt');
            var finRows = null;
            D.sweep(plan, 'minima', { me: 'ME', myPublicId: 'PUB' }, function (t) { lines.push(t); }, function (t, rows) { finRows = rows; fin = [t, rows.map(function (r) { return r.hash + ':' + r.outcome; })]; });
            T.eq('sweep: a SELL plan goes to the engine\'s sweepSell with every part at once, its hooks per part, the route selected',
                [driver.sell, driver.n, typeof driver.hooks.makerLive, driver.hooks.me, TR.active() === TR.MINIMA], [true, 2, 'function', 'ME', true]);
            driver.say('Sweep in progress — part 1/2: locking…'); driver.say('Sweep finished — part 1/2: locked · part 2/2: MAY have locked · part 3/3: failed');
            if (driver.ended) driver.ended([{ i: 0, outcome: 'locked', hash: '0xAA', note: '' }, { i: 1, outcome: 'unknown', hash: 'bb', note: 'POSTED' }, { i: 2, outcome: 'notsent', hash: 'ff', note: 'refused' }]);
            T.eq('F4: at the end, exactly this take\'s parts, matched by the hash each part reports (never by time: another window\'s take at the same moment is not included), each with its outcome',
                [lines.length, fin], [2, ['Sweep finished — part 1/2: locked · part 2/2: MAY have locked · part 3/3: failed', ['aa:locked', 'bb:unknown']]]);
            T.eq('F6: the activity line says locked only for a locked part; an unknown one says it MAY have locked',
                (finRows || []).map(D.partLine || function () { return ''; }), ['AtomiX: locked 100 MINIMA for 1.9 USDT — swap aa',
                    'AtomiX: MAY have locked 100 MINIMA for 1.8 USDT (outcome unknown; its card stays open until the lock is found or refunded) — swap bb']);
            D.sweep({ sell: false, legs: plan.legs }, 'mxusdt', {}, function () {}, function () {});
            T.eq('sweep: a BUY plan goes to the engine\'s sweepBuy', [driver.sell, driver.n], [false, 2]);
        } finally { B.scan = keep.scan; EN.sweepSell = keep.ss; EN.sweepBuy = keep.sb; DBX.allSwaps = keep.all; D.selectMarket('mxusdt'); }
    })();
    T.ok('statusText names the MINIMA notify output', D.statusText({ sellToken: 'USDT', sellAmount: '1', buyToken: 'MINIMA', buyAmount: '47', status: 'COMPLETE' }, null).indexOf('0.0001 MINIMA') > 0);
})();
