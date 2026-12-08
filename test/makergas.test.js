/* 0.0.210 (review "Buy-side maker gas"): a USDT forward never spends the ETH kept for open withdraws and refunds — the
 * vendored ethtx (0.1.97) keeps it for Dexicon's own swaps, lib/door.js adds AtomiX's share on this node (same key) —
 * and a forward refused for that waits for ETH without using up its tries. Real door + wallet + ethtx, fake node. */
(function () {
    var D = AX.door, ETX = AX.ethtx, GWEI = 1000000000n, PRICED = 10n * GWEI * 9n / 8n, WD = BigInt(AX.ethhtlc.NET.gas.withdraw);
    var PRIV = '0x' + '42'.repeat(32), ADDR = AX.eth.addressFromPriv(PRIV), TO = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
    var bal = 0n, pool = [];
    var rpc = {
        url: 'fake', endpoints: ['fake'],
        getTransactionCount: function (a, cb) { cb(null, BigInt(pool.length)); },
        getMinedCount: function (a, cb) { cb(null, 0n); },
        getBalance: function (a, cb) { cb(null, bal); },
        gasPrice: function (cb) { cb(null, 10n * GWEI); },
        baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
        callOn: function (ep, m, p, cb) { cb(null, null); },
        sendRawTransaction: function (raw, cb) { pool.push(raw); cb(null, '0x' + 'ab'.repeat(31) + ('0' + pool.length.toString(16)).slice(-2)); }
    };
    var kv = {}, mds = {
        sql: function (q, cb) {
            var S = "'((?:[^']|'')*)'", un = function (x) { return x.split("''").join("'"); }, m, n = null, W = 'SELECT v FROM FINAL TABLE (';
            if (q.indexOf(W) === 0 && q.charAt(q.length - 1) === ')') { q = q.slice(W.length, -1); n = true; }
            var out = function (v) { return cb(n ? { status: true, rows: v === null ? [] : [{ V: v }] } : { status: true, results: false }); };
            if ((m = new RegExp('^UPDATE ax_kv SET v=' + S + ' WHERE k=' + S + ' AND v=' + S + '$').exec(q))) {
                if (kv[un(m[2])] !== un(m[3])) return out(null);
                kv[un(m[2])] = un(m[1]); return out(un(m[1]));
            }
            if ((m = new RegExp('^INSERT INTO ax_kv \\(k, v\\) VALUES \\(' + S + ', ' + S + '\\)$').exec(q))) {
                if (kv[un(m[1])] !== undefined) return cb({ status: false, error: 'Unique index or primary key violation' });
                kv[un(m[1])] = un(m[2]); return out(un(m[2]));
            }
            var rows = []; for (var k in kv) if (k.indexOf('door_fwd_') === 0) rows.push({ K: k, V: kv[k] }); cb({ status: true, rows: rows });
        },
        kvSet: function (k, v, cb) { kv[k] = String(v); cb && cb(null); }, kvGet: function (k, d, cb) { cb(kv[k] === undefined ? d : kv[k]); },
        cmdR: function (c, cb) { cb(null, {}); }
    };
    var DB = AX.swapdb, real = { getSwap: DB.getSwap, hasStore: DB.hasStore, activeHashes: DB.activeHashes };
    var H = '0x' + '5a'.repeat(32), open = [H, '0x' + '5b'.repeat(32)];   // this Dexicon's own open swaps: one forward-able, one still running
    var swaps = {}; swaps[DB.norm(H)] = { hash: H, status: 'COMPLETE', buyToken: 'USDT', buyAmount: '10' };
    DB.getSwap = function (h, cb) { cb(null, swaps[DB.norm(h)] || null); };
    DB.hasStore = function () { return true; };
    DB.activeHashes = function (cb) { cb(null, open.slice(1)); };   // H is COMPLETE: only the running one counts
    var deps = { mds: mds, rpc: rpc, ctx: { eth: { privKey: PRIV, address: ADDR } } };
    try {
        ETX.resetAll();
        T.eq('door adds AtomiX\'s share on this node to the reserve (same Ethereum key)', D.FOREIGN_SWAPS, 2);
        var kept = PRICED * WD * BigInt(1 + (D.FOREIGN_SWAPS || 2)), fwdCost = PRICED * 100000n;
        bal = kept + fwdCost - 1n;   // one wei short of the forward on top of what is kept
        D.queueForward(mds, H, 'usdt', TO, function () { });
        for (var i = 0; i < D.MAX_ATTEMPTS + 5; i++) D.processForwards(deps, function () { });
        var f = JSON.parse(kv[D.fwdKey(H)]);
        T.eq('a forward that would use the kept ETH is not sent, and stays pending through more polls than MAX_ATTEMPTS (never "failed")',
            [pool.length, f.status, f.attempts || 0], [0, 'pending', 0]);
        T.ok('its line says it waits for ETH, with the full address and the ETH missing',
            /waits for ETH for its gas: .*Send at least [0-9.]+ ETH more on Ethereum to 0x[0-9a-fA-F]{40} first/.test(D.statusText(swaps[DB.norm(H)], f)) && D.statusText(swaps[DB.norm(H)], f).indexOf(ADDR) > 0);
        bal = kept + fwdCost;
        D.processForwards(deps, function () { });
        T.eq('once the ETH is there it goes out by itself', [pool.length, JSON.parse(kv[D.fwdKey(H)]).status], [1, 'sent']);
    } finally { DB.getSwap = real.getSwap; DB.hasStore = real.hasStore; DB.activeHashes = real.activeHashes; ETX.resetAll(); }
})();
