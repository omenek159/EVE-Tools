<?php
/*
 * EVE Tools: live market prices from ESI, for Appraisal (prices.php?live=1, see there).
 *
 * For each item asked for, the server fetches that item's orders in the market's region from ESI
 * (GET /markets/{region_id}/orders?type_id=..., public: no login) and keeps only the numbers the pages use:
 * lowest sell and highest buy at each hub station of data/markets.json in that region, and across the whole
 * region. One fetch serves every market in the region (Jita IV-4 and The Forge share one). PLEX trades only on
 * ESI's global PLEX market (region 19000001), so it is read there, the whole market, for every hub.
 *
 * Caching (see CLAUDE.md, Hosting → Live prices):
 *   cache/esi/<region>.json  {"types": {typeID: {"s": {where: price}, "b": {where: price}, "at": last-modified,
 *                            "exp": ESI's expires, "etag", "used": last asked}}}   where = station ID or "r" (region)
 *   - an item is never fetched again before ESI's "expires" (ESI refreshes orders every 5 minutes; asking
 *     earlier goes around ESI's cache, which CCP can ban for);
 *   - after that, the saved ETag is sent: an unchanged item answers 304 (1 token instead of 2) and keeps its numbers;
 *   - items nobody asked for in DROP_AFTER are dropped when the file is written;
 *   - one fetch per region at a time (a lock): a second request for the same items waits, then reads the file.
 *
 * Limits (https://developers.eveonline.com/docs/services/esi/rate-limiting/): the market-order group allows
 * 12,000 tokens per 15 minutes per source IP (no login), 2 per 200, 1 per 304, 5 per 4xx; 429 + Retry-After when
 * spent. Routes without that system still count errors (100 a minute, then 420 on every route).
 * cache/esi/state.json keeps what ESI last reported: {"remain","limit","seenAt","pauseUntil","why"}.
 * Live fetching pauses while fewer than RESERVE tokens are left (checked again after RECHECK), after a 429 (until
 * Retry-After), when the error limit runs low (until it resets), or when ESI fails (PAUSE_FAIL). While paused,
 * items get the price job's Fuzzwork price instead (src "fw"), so the page still works.
 */

const ESI_ORDERS    = 'https://esi.evetech.net/markets/%d/orders?order_type=all&type_id=%d';
const ESI_COMPAT    = 'X-Compatibility-Date: 2025-08-26';
const ESI_UA        = 'EVE-Tools by omenek';
const LIVE_MAX      = 300;      // items fetched from ESI per request (the page sends bigger pastes in parts)
const LIVE_PARALLEL = 20;       // ESI requests at a time
const LIVE_TIMEOUT  = 15;       // seconds per ESI request
const RESERVE       = 2000;     // tokens always left unused (more than one request can spend: 300 items × 2 + pages)
const RECHECK       = 60;       // with fewer than RESERVE tokens left, try again after this long
const PAUSE_FAIL    = 60;       // ESI failed (5xx, timeouts, 420): no live fetching for this long
const ERR_RESERVE   = 20;       // pause when ESI's error limit has fewer errors left than this
const DROP_AFTER    = 86400;    // forget items nobody asked for in this long
const MAX_PAGES     = 10;       // pages of orders per item (almost every item has one: 1,000 orders a page)

// PLEX trades only on ESI's global PLEX market (a region of its own), wherever the buyer is.
const GLOBAL_REGION = 19000001;
const GLOBAL_TYPES  = [44992];

// The region of each hub station (station IDs of data/markets.json). A station missing here has no live prices.
const HUB_REGION = [
    60003760 => 10000002,   // Jita IV-4: The Forge
    60008494 => 10000043,   // Amarr VIII: Domain
    60011866 => 10000032,   // Dodixie IX: Sinq Laison
    60004588 => 10000030,   // Rens VI: Heimatar
    60005686 => 10000042,   // Hek VIII: Metropolis
];

function esiJson(string $file): ?array {
    if (!is_file($file)) return null;
    $j = json_decode((string)@file_get_contents($file), true);
    return is_array($j) ? $j : null;
}
function esiWrite(string $file, array $c): void {
    $tmp = $file . '.' . getmypid() . '.tmp';
    if (@file_put_contents($tmp, json_encode($c, JSON_UNESCAPED_SLASHES)) !== false) @rename($tmp, $file);
}

/** [region ID, where] for a market key ("station:60003760" -> [10000002, "60003760"], "region:10000002" -> [.., "r"]), or null. */
function esiMarket(string $market): ?array {
    [$kind, $id] = array_pad(explode(':', $market, 2), 2, '');
    if ($kind === 'region' && ctype_digit($id)) return [(int)$id, 'r'];
    if ($kind === 'station' && isset(HUB_REGION[(int)$id])) return [HUB_REGION[(int)$id], (string)(int)$id];
    return null;
}

/** Why live fetching is paused now ("" when it isn't). */
function esiPaused(array $st): string {
    $now = time();
    if (($st['pauseUntil'] ?? 0) > $now) return (string)($st['why'] ?? 'ESI is paused');
    if (isset($st['remain']) && $st['remain'] < RESERVE && $now - ($st['seenAt'] ?? 0) < RECHECK)
        return 'ESI request budget nearly used up';
    return '';
}

/**
 * Fetch the orders of $ids in $region (all at once, LIVE_PARALLEL at a time) and fold them into $types.
 * $stations: the hub stations of this region to keep prices for. Updates $st from ESI's headers.
 * Returns the IDs that couldn't be fetched.
 */
function esiFetch(int $region, array $ids, array $stations, array &$types, array &$st): array {
    $failed = [];
    $mh = curl_multi_init();
    $queue = $ids; $running = []; $now = time();
    $start = function (int $id, int $page = 1) use ($region, &$types, $mh, &$running) {
        $h = curl_init(sprintf(ESI_ORDERS, $region, $id) . ($page > 1 ? "&page=$page" : ''));
        $hdr = [ESI_COMPAT, 'Accept: application/json'];
        if ($page === 1 && !empty($types[$id]['etag'])) $hdr[] = 'If-None-Match: ' . $types[$id]['etag'];
        $meta = ['id' => $id, 'page' => $page, 'headers' => []];
        curl_setopt_array($h, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => LIVE_TIMEOUT, CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_USERAGENT => ESI_UA, CURLOPT_ENCODING => '', CURLOPT_HTTPHEADER => $hdr,
            CURLOPT_HEADERFUNCTION => function ($h, $line) use (&$running) {
                $k = (int)$h;
                if (strpos($line, ':') !== false) {
                    [$n, $v] = explode(':', $line, 2);
                    $running[$k]['headers'][strtolower(trim($n))] = trim($v);
                }
                return strlen($line);
            }]);
        $running[(int)$h] = $meta + ['h' => $h];
        curl_multi_add_handle($mh, $h);
    };
    $orders = [];          // typeID => orders gathered over its pages
    $pages = [];           // typeID => number of pages
    $stop = false;
    do {
        while (!$stop && count($running) < LIVE_PARALLEL && $queue) { $x = array_shift($queue); is_array($x) ? $start($x[0], $x[1]) : $start($x); }
        curl_multi_exec($mh, $active);
        if ($active) curl_multi_select($mh, 1.0);
        while ($done = curl_multi_info_read($mh)) {
            $h = $done['handle']; $r = $running[(int)$h]; unset($running[(int)$h]);
            $code = (int)curl_getinfo($h, CURLINFO_RESPONSE_CODE);
            $body = curl_multi_getcontent($h);
            curl_multi_remove_handle($mh, $h);   // no curl_close(): deprecated no-op since PHP 8, the handle is freed when dropped
            $hd = $r['headers']; $id = $r['id'];
            if (isset($hd['x-ratelimit-remaining'])) {
                $st['remain'] = (int)$hd['x-ratelimit-remaining']; $st['seenAt'] = time();
                if (isset($hd['x-ratelimit-limit'])) $st['limit'] = $hd['x-ratelimit-limit'];
            }
            if (isset($hd['x-esi-error-limit-remain']) && (int)$hd['x-esi-error-limit-remain'] < ERR_RESERVE) {
                $st['pauseUntil'] = time() + max(1, (int)($hd['x-esi-error-limit-reset'] ?? PAUSE_FAIL)); $st['why'] = 'ESI error limit nearly reached';
            }
            if ($code === 429 || $code === 420) {
                $st['pauseUntil'] = time() + max(1, (int)($hd['retry-after'] ?? $hd['x-esi-error-limit-reset'] ?? PAUSE_FAIL));
                $st['why'] = $code === 429 ? 'ESI request budget used up' : 'ESI error limit reached';
                $stop = true;
            }
            if ($code === 304 && isset($types[$id]) && $r['page'] === 1) {           // unchanged: keep the numbers
                $types[$id]['exp'] = esiTime($hd['expires'] ?? '', time() + 300);
                $types[$id]['used'] = $now;
                continue;
            }
            $rows = $code === 200 ? json_decode((string)$body, true) : null;
            if (!is_array($rows)) {
                $failed[$id] = true;
                if ($code >= 500 || $code === 0) { $st['pauseUntil'] = time() + PAUSE_FAIL; $st['why'] = 'ESI isn\'t answering'; $stop = true; }
                continue;
            }
            $orders[$id] = array_merge($orders[$id] ?? [], $rows);
            if ($r['page'] === 1) {
                $pages[$id] = min(MAX_PAGES, max(1, (int)($hd['x-pages'] ?? 1)));
                for ($p = 2; $p <= $pages[$id]; $p++) $queue[] = [$id, $p];
                $types[$id] = ['s' => [], 'b' => [], 'at' => esiTime($hd['last-modified'] ?? '', time()),
                    'exp' => esiTime($hd['expires'] ?? '', time() + 300), 'used' => $now]
                    + ($pages[$id] === 1 && !empty($hd['etag']) ? ['etag' => $hd['etag']] : []);
            }
        }
    } while ($running || (!$stop && $queue));
    curl_multi_close($mh);
    foreach ($queue as $x) $failed[is_array($x) ? $x[0] : $x] = true;     // not started (stopped early)

    $keep = array_flip(array_merge(['r'], array_map('strval', $stations)));
    foreach ($orders as $id => $rows) {
        if (isset($failed[$id])) { unset($types[$id]); continue; }        // a page missing: don't keep half the orders
        $s = []; $b = [];
        foreach ($rows as $o) {
            $p = (float)($o['price'] ?? 0); if ($p <= 0) continue;
            foreach (['r', (string)($o['location_id'] ?? '')] as $w) {
                if (!isset($keep[$w])) continue;
                if (!empty($o['is_buy_order'])) { if (!isset($b[$w]) || $p > $b[$w]) $b[$w] = $p; }
                else if (!isset($s[$w]) || $p < $s[$w]) $s[$w] = $p;
            }
        }
        $types[$id]['s'] = $s; $types[$id]['b'] = $b;
    }
    return array_keys($failed);
}
function esiTime(string $http, int $default): int { $t = $http === '' ? false : strtotime($http); return $t ?: $default; }

/**
 * Live prices of $ids in one region, read at $where (a station ID, or "r": the whole region); fetches what has
 * expired (see the top of this file). $stations: the hub stations to keep prices for. Returns the items it has a
 * live price for ({typeID: {sell, buy, at, exp, src: "esi"}}); sets $why when some are missing.
 */
function esiRegion(string $dir, int $region, string $where, array $ids, array $stations, string &$why): array {
    $out = []; $now = time();
    $file = "$dir/$region.json";
    $c = esiJson($file) ?? ['types' => []];
    $stale = array_values(array_filter($ids, function ($id) use ($c, $now) { return ($c['types'][$id]['exp'] ?? 0) <= $now; }));
    $touch = array_filter($ids, function ($id) use ($c, $now) { return isset($c['types'][$id]) && $now - ($c['types'][$id]['used'] ?? 0) > 3600; });
    if ($stale || $touch) {
        $lock = fopen("$file.lock", 'c');
        if ($lock) flock($lock, LOCK_EX);
        $c = esiJson($file) ?? ['types' => []];      // someone may have fetched them while we waited
        $stFile = "$dir/state.json";
        $st = esiJson($stFile) ?? [];
        $stale = array_values(array_filter($ids, function ($id) use ($c) { return ($c['types'][$id]['exp'] ?? 0) <= time(); }));
        $paused = $stale ? esiPaused($st) : '';
        if ($paused) $why = $paused;
        elseif ($stale) {
            $failed = esiFetch($region, array_slice($stale, 0, LIVE_MAX), $stations, $c['types'], $st);
            if (count($stale) > LIVE_MAX) $why = 'too many items in one request';
            elseif ($failed) $why = esiPaused($st) ?: 'ESI didn\'t answer for some items';
            esiWrite($stFile, $st);
        }
        foreach ($ids as $id) if (isset($c['types'][$id])) $c['types'][$id]['used'] = $now;
        $c['types'] = array_filter($c['types'], function ($t) use ($now) { return $now - ($t['used'] ?? 0) < DROP_AFTER; });
        ksort($c['types']);
        esiWrite($file, $c);
        if ($lock) { flock($lock, LOCK_UN); fclose($lock); }
    }
    foreach ($ids as $id) {
        $t = $c['types'][$id] ?? null;
        if ($t && ($t['exp'] ?? 0) > $now - 3600)       // a live price at most an hour past its refresh (kept while paused)
            $out[$id] = ['sell' => $t['s'][$where] ?? null, 'buy' => $t['b'][$where] ?? null, 'at' => $t['at'], 'exp' => $t['exp'], 'src' => 'esi'];
    }
    return $out;
}

/**
 * Live prices of $ids on $market: {typeID: {sell, buy, at, exp, src: "esi"}} for what ESI gave, and the price
 * job's Fuzzwork prices ({..., src: "fw"}) for the rest (paused, failed, more than LIVE_MAX new items, or a
 * market without live prices). PLEX comes from ESI's global PLEX market on every market.
 * Returns [data, why live prices are missing for some items ("" if not)].
 */
function esiQuotes(string $cacheDir, string $market, array $ids, array $hubs): array {
    $out = []; $why = ''; $now = time();
    $dir = "$cacheDir/esi";
    if (!function_exists('curl_multi_init')) $why = 'the server has no curl';
    else {
        if (!is_dir($dir)) @mkdir($dir, 0775, true);
        $global = array_values(array_intersect($ids, GLOBAL_TYPES));
        $local = array_values(array_diff($ids, GLOBAL_TYPES));
        if ($global) $out += esiRegion($dir, GLOBAL_REGION, 'r', $global, [], $why);
        $m = esiMarket($market);
        if ($m && $local) {
            [$region, $where] = $m;
            $stations = [];                             // hub stations of this region (data/markets.json)
            foreach ($hubs as $key) { $x = esiMarket($key); if ($x && $x[0] === $region && $x[1] !== 'r') $stations[] = $x[1]; }
            $out += esiRegion($dir, $region, $where, $local, $stations, $why);
        } elseif ($local) $why = 'no live prices for this market';
    }

    // The rest: the price job's Fuzzwork prices.
    $miss = array_values(array_filter($ids, function ($id) use ($out) { return !isset($out[$id]); }));
    if ($miss) {
        $fw = esiJson("$cacheDir/prices_" . str_replace(':', '_', $market) . '.json');
        foreach ($miss as $id) {
            $d = $fw['data'][$id] ?? null;
            $n = function ($v) { return $v === null || $v === '' || (float)$v <= 0 ? null : (float)$v; };
            $out[$id] = ['sell' => $n($d['sell']['min'] ?? null), 'buy' => $n($d['buy']['max'] ?? null),
                'at' => $fw['fetchedAt'] ?? null, 'exp' => $now + RECHECK, 'src' => 'fw'];
        }
    }
    return [$out, $miss ? ($why ?: 'ESI didn\'t answer for some items') : ''];
}
