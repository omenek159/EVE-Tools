<?php
/*
 * EVE Tools: visitor statistics (used by prices.php, which logs, and stats.php, which shows them).
 *
 * Every open page sends a heartbeat (POST prices.php, beat=1; see js/app.js) when it loads, when its tool tab
 * changes, every 2 minutes while it is visible, and once when it is hidden or closed (empty tool). Each one is
 * stored in MySQL (see "storage" below) or, on an instance not moved to it yet, appended as a line of JSON to
 *
 *   cache/usage/<YYYY-MM-DD>.jsonl   (UTC day)
 *   {"t":unix,"pv":page load id,"ip","tool","m":market,"n":1 first beat of the page load,"r":1 browser seen before,
 *    "dev":"desktop|mobile|tablet","br","os","cc","country","region","city"}
 *
 * The page load id is a random id the page makes when it loads (kept in memory only: no cookie, no storage).
 * The location comes from cache/geoip/dbip-city-lite.mmdb (cron/geoip.php; lib/geoip.php) at the moment of the
 * request. Raw files (they hold IP addresses) are deleted after RAW_DAYS days. Before that, each finished day is
 * folded into cache/usage/summary.json, which holds counts only and is kept for good:
 *
 *   {"days": {"YYYY-MM-DD": daySummary()}, "months": {"YYYY-MM": {"visitors": n}}}
 *
 * Distinct visitors per month need the visitor ids of every day of the month ("ids", a short hash of IP + browser);
 * once a month is over they are replaced by the month's count. Housekeeping (folding days, deleting old raw
 * files) runs on the first heartbeat of each UTC day and whenever stats.php is opened.
 *
 * Time on a tool: each beat counts the time to the next beat of the same page load (at most GAP_MAX), for the
 * tool it named; a hidden page sends an empty tool, so time in the background is not counted.
 */

if (get_included_files()[0] === __FILE__) { http_response_code(404); exit; }

require_once __DIR__ . '/geoip.php';

const USAGE_RAW_DAYS = 30;               // raw heartbeats (with IP addresses) are kept this many days
const USAGE_GAP_MAX  = 150;              // seconds a beat can count for (the page beats every 120 s)
const USAGE_DAY_MAX  = 50 * 1024 * 1024; // stop logging a day whose file grew past this (a flood, not visitors)
const USAGE_LEN      = [[60, '< 1 min'], [300, '1–5 min'], [900, '5–15 min'], [3600, '15–60 min'], [PHP_INT_MAX, '> 1 h']];
const USAGE_BOTS     = '/bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|phantom|puppeteer|playwright|python|curl|wget/i';

function usageDir(string $site): string { return "$site/cache/usage"; }
function usageGeoFile(string $site): string { return "$site/cache/geoip/dbip-city-lite.mmdb"; }

// cache/ is hidden by the site's .htaccess; this second one keeps the IP logs private even without mod_alias.
function usageEnsureDir(string $dir): bool {
    if (!is_dir($dir) && !@mkdir($dir, 0775, true)) return false;
    if (!is_file("$dir/.htaccess"))
        @file_put_contents("$dir/.htaccess", "<IfModule mod_authz_core.c>\n  Require all denied\n</IfModule>\n<IfModule !mod_authz_core.c>\n  Deny from all\n</IfModule>\n");
    return true;
}

/** Device type, browser and system from a User-Agent string. */
function usageAgent(string $ua): array {
    $dev = preg_match('/iPad|Tablet|PlayBook|Silk|Android(?!.*Mobile)/i', $ua) ? 'tablet'
         : (preg_match('/Mobi|iPhone|iPod|Android|Windows Phone/i', $ua) ? 'mobile' : 'desktop');
    $br = 'Other';
    foreach (['Edg' => 'Edge', 'OPR' => 'Opera', 'Opera' => 'Opera', 'Vivaldi' => 'Vivaldi', 'YaBrowser' => 'Yandex',
              'SamsungBrowser' => 'Samsung', 'Firefox' => 'Firefox', 'FxiOS' => 'Firefox', 'CriOS' => 'Chrome',
              'Chrome' => 'Chrome', 'Safari' => 'Safari'] as $k => $v)
        if (strpos($ua, $k) !== false) { $br = $v; break; }
    $os = 'Other';
    foreach (['Windows' => 'Windows', 'iPhone' => 'iOS', 'iPad' => 'iOS', 'Android' => 'Android', 'CrOS' => 'ChromeOS',
              'Mac OS X' => 'macOS', 'Macintosh' => 'macOS', 'Linux' => 'Linux'] as $k => $v)
        if (strpos($ua, $k) !== false) { $os = $v; break; }
    return ['dev' => $dev, 'br' => $br, 'os' => $os];
}

// ---------------------------------------------------------------- storage: MySQL or files
/*
 * MySQL (lib/db.php) holds the statistics once cache/db.json has "usage": true (set by cron/db-setup.php on a new
 * database, or by cron/usage-import.php, which moves an instance's files into the database). Tables, named with
 * the prefix "usagePrefix" from db.json (default "usage_"; live and test sharing one database need different ones):
 *   <prefix>beats   one row per heartbeat (the fields above, plus day = UTC day); kept USAGE_RAW_DAYS days
 *   <prefix>days    day, data = daySummary() as JSON; kept for good
 *   <prefix>months  month, visitors (distinct visitors of a finished month)
 * Without it, the files in cache/usage/ as described above. If the database can't be reached, heartbeats are dropped.
 */

/** The statistics database ([PDO, table prefix]) when it is in use, else null. Throws if it can't be reached. */
function usageDb(string $site): ?array {
    static $cache = [];
    if (array_key_exists($site, $cache)) return $cache[$site];
    require_once __DIR__ . '/db.php';
    $c = dbConfig($site);
    if (!$c || empty($c['usage'])) return $cache[$site] = null;
    return $cache[$site] = [dbConnect($c), usagePrefix($c)];
}
function usagePrefix(array $c): string {
    $p = (string)($c['usagePrefix'] ?? 'usage_');
    return preg_match('/^[a-z][a-z0-9_]{0,31}$/', $p) ? $p : 'usage_';
}
const USAGE_FIELDS = ['dev', 'br', 'os', 'cc', 'country', 'region', 'city'];

function usageCreateTables(PDO $db, string $p): void {
    $db->exec("CREATE TABLE IF NOT EXISTS {$p}beats (
        id      BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        day     CHAR(10) CHARACTER SET ascii NOT NULL,
        t       INT UNSIGNED NOT NULL,
        pv      VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        ip      VARCHAR(45) CHARACTER SET ascii NOT NULL,
        tool    VARCHAR(32) CHARACTER SET ascii NOT NULL,
        m       VARCHAR(32) CHARACTER SET ascii NOT NULL,
        n       TINYINT UNSIGNED NOT NULL DEFAULT 0,
        r       TINYINT UNSIGNED NOT NULL DEFAULT 0,
        dev     VARCHAR(16) NOT NULL,
        br      VARCHAR(16) NOT NULL,
        os      VARCHAR(16) NOT NULL,
        cc      VARCHAR(2) CHARACTER SET ascii NOT NULL,
        country VARCHAR(100) NOT NULL,
        region  VARCHAR(100) NOT NULL,
        city    VARCHAR(100) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY beat (pv, t, tool),
        KEY day_t (day, t)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    $db->exec("CREATE TABLE IF NOT EXISTS {$p}days (
        day  CHAR(10) CHARACTER SET ascii NOT NULL,
        data MEDIUMTEXT NOT NULL,
        PRIMARY KEY (day)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    $db->exec("CREATE TABLE IF NOT EXISTS {$p}months (
        month    CHAR(7) CHARACTER SET ascii NOT NULL,
        visitors INT UNSIGNED NOT NULL,
        PRIMARY KEY (month)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
}

/**
 * Add heartbeats (the fields above) to the database; one already there (same pv, t, tool) is skipped, so the
 * import can be run again. Returns how many were added.
 */
function usageDbInsertBeats(PDO $db, string $p, array $beats): int {
    $q = $db->prepare("INSERT IGNORE INTO {$p}beats (day, t, pv, ip, tool, m, n, r, dev, br, os, cc, country, region, city)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    $n = 0;
    foreach ($beats as $b) {
        $row = [gmdate('Y-m-d', (int)$b['t']), (int)$b['t'], (string)$b['pv'], (string)($b['ip'] ?? ''), (string)($b['tool'] ?? ''),
                (string)($b['m'] ?? ''), empty($b['n']) ? 0 : 1, empty($b['r']) ? 0 : 1];
        foreach (USAGE_FIELDS as $k) $row[] = (string)($b[$k] ?? '');
        $q->execute($row);
        $n += $q->rowCount();
    }
    return $n;
}

/**
 * Log one heartbeat from $_POST. Returns true when it was the first of a new UTC day (time for housekeeping).
 * Ignores bots and malformed requests.
 */
function usageLog(string $site): bool {
    $pv   = (string)($_POST['pv'] ?? '');
    $tool = (string)($_POST['tool'] ?? '');
    $m    = (string)($_POST['m'] ?? '');
    $ua   = (string)($_SERVER['HTTP_USER_AGENT'] ?? '');
    $ip   = (string)($_SERVER['REMOTE_ADDR'] ?? '');
    if (!preg_match('/^[A-Za-z0-9]{8,24}$/', $pv) || !preg_match('/^[a-z0-9-]{0,32}$/', $tool)
        || !preg_match('/^([a-z]{1,12}:\d{1,12})?$/', $m) || $ip === '' || $ua === '' || preg_match(USAGE_BOTS, $ua)) return false;

    $line = ['t' => time(), 'pv' => $pv, 'ip' => $ip, 'tool' => $tool, 'm' => $m];
    if (!empty($_POST['n'])) $line['n'] = 1;
    if (!empty($_POST['r'])) $line['r'] = 1;

    try { $store = usageDb($site); } catch (Throwable $e) { return false; }     // database down: the beat is lost
    if ($store) {
        [$db, $p] = $store;
        try {
            $q = $db->prepare("SELECT 1 FROM {$p}beats WHERE day = ? LIMIT 1");
            $q->execute([gmdate('Y-m-d', $line['t'])]);
            $new = !$q->fetchColumn();
            usageDbInsertBeats($db, $p, [$line + usageAgent($ua) + geoLocate(usageGeoFile($site), $ip)]);
            return $new;
        } catch (Throwable $e) { return false; }
    }

    $dir = usageDir($site);
    if (!usageEnsureDir($dir)) return false;
    $file = "$dir/" . gmdate('Y-m-d') . '.jsonl';
    $new = !is_file($file);
    if (!$new && filesize($file) > USAGE_DAY_MAX) return false;

    $line += usageAgent($ua) + geoLocate(usageGeoFile($site), $ip);
    $fh = @fopen($file, 'a');
    if (!$fh) return false;
    flock($fh, LOCK_EX);
    fwrite($fh, json_encode($line, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
    flock($fh, LOCK_UN);
    fclose($fh);
    return $new;
}

/** The heartbeats of one UTC day (oldest first). */
function usageReadDay(string $site, string $day): array {
    if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $day)) return [];
    if ($store = usageDb($site)) {
        [$db, $p] = $store;
        $q = $db->prepare("SELECT t, pv, ip, tool, m, n, r, dev, br, os, cc, country, region, city FROM {$p}beats WHERE day = ? ORDER BY t, id");
        $q->execute([$day]);
        $out = [];
        foreach ($q as $b) { $b['t'] = (int)$b['t']; $b['n'] = (int)$b['n']; $b['r'] = (int)$b['r']; $out[] = $b; }
        return $out;
    }
    return usageFileReadDay($site, $day);
}
function usageFileReadDay(string $site, string $day): array {
    $file = usageDir($site) . "/$day.jsonl";
    $out = [];
    if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $day) || !is_file($file)) return $out;
    $fh = fopen($file, 'rb');
    while (($l = fgets($fh)) !== false) { $j = json_decode($l, true); if (is_array($j) && isset($j['t'], $j['pv'])) $out[] = $j; }
    fclose($fh);
    return $out;
}

/** Days that still have raw heartbeats, newest first. */
function usageRawDays(string $site): array {
    if ($store = usageDb($site)) {
        [$db, $p] = $store;
        return $db->query("SELECT DISTINCT day FROM {$p}beats ORDER BY day DESC")->fetchAll(PDO::FETCH_COLUMN);
    }
    return usageFileRawDays($site);
}
function usageFileRawDays(string $site): array {
    $days = [];
    foreach (glob(usageDir($site) . '/*.jsonl') ?: [] as $f)
        if (preg_match('/(\d{4}-\d{2}-\d{2})\.jsonl$/', $f, $m)) $days[] = $m[1];
    rsort($days);
    return $days;
}

/**
 * Heartbeats grouped into visits (one per page load), newest first. Each visit:
 * pv, start, end, sec (time on tools), tools {tool: sec}, toolOrder [tools in the order opened], hours {hour: 1},
 * markets {market: 1}, ip, vid (visitor id), new (first visit in this browser), dev, br, os, cc, country, region, city.
 */
function usageVisits(array $beats): array {
    $by = [];
    foreach ($beats as $b) $by[$b['pv']][] = $b;
    $visits = [];
    foreach ($by as $pv => $list) {
        usort($list, function ($a, $b) { return $a['t'] <=> $b['t']; });
        $f = $list[0];
        $v = ['pv' => $pv, 'start' => $f['t'], 'end' => end($list)['t'], 'sec' => 0, 'tools' => [], 'toolOrder' => [],
              'hours' => [], 'markets' => [], 'ip' => $f['ip'] ?? '',
              'vid' => substr(md5(($f['ip'] ?? '') . '|' . ($f['br'] ?? '') . '|' . ($f['os'] ?? '') . '|' . ($f['dev'] ?? '')), 0, 12),
              'first' => !empty($f['n']), 'new' => !empty($f['n']) && empty($f['r'])];
        foreach (['dev', 'br', 'os', 'cc', 'country', 'region', 'city'] as $k) $v[$k] = (string)($f[$k] ?? '');
        foreach ($list as $i => $b) {
            $tool = (string)($b['tool'] ?? '');
            if ($tool === '') continue;
            if (!isset($v['tools'][$tool])) { $v['tools'][$tool] = 0; $v['toolOrder'][] = $tool; }
            $v['hours'][(int)gmdate('G', $b['t'])] = 1;
            if (!empty($b['m']) && $tool !== 'incursions') $v['markets'][$b['m']] = 1;
            if (isset($list[$i + 1])) {
                $gap = min(USAGE_GAP_MAX, max(0, $list[$i + 1]['t'] - $b['t']));
                $v['tools'][$tool] += $gap;
                $v['sec'] += $gap;
            }
        }
        $visits[] = $v;
    }
    usort($visits, function ($a, $b) { return $b['start'] <=> $a['start']; });
    return $visits;
}

/** Counts for one day's visits (what summary.json keeps). */
function usageDaySummary(array $visits): array {
    $s = ['visitors' => 0, 'visits' => count($visits), 'newVisits' => 0, 'sec' => 0, 'hours' => array_fill(0, 24, 0),
          'tools' => [], 'markets' => [], 'countries' => [], 'cities' => [], 'dev' => [], 'br' => [], 'os' => [],
          'len' => array_fill(0, count(USAGE_LEN), 0), 'ids' => []];
    $seen = [];
    $inc = function (array &$a, string $k, int $by = 1) { $a[$k] = ($a[$k] ?? 0) + $by; };
    foreach ($visits as $v) {
        $s['sec'] += $v['sec'];
        if ($v['new']) $s['newVisits']++;
        foreach ($v['hours'] as $h => $_) $s['hours'][$h]++;
        foreach ($v['tools'] as $t => $sec) {
            $s['tools'][$t]['visits'] = ($s['tools'][$t]['visits'] ?? 0) + 1;
            $s['tools'][$t]['sec'] = ($s['tools'][$t]['sec'] ?? 0) + $sec;
        }
        foreach ($v['markets'] as $mk => $_) $inc($s['markets'], $mk);
        foreach (USAGE_LEN as $i => [$max]) if ($v['sec'] < $max) { $s['len'][$i]++; break; }
        if (isset($seen[$v['vid']])) continue;                        // the rest is per visitor
        $seen[$v['vid']] = true;
        $s['ids'][] = $v['vid'];
        $inc($s['countries'], $v['cc'] !== '' ? $v['cc'] . '|' . $v['country'] : '');
        if ($v['city'] !== '') $inc($s['cities'], $v['city'] . '|' . $v['region'] . '|' . $v['cc']);
        $inc($s['dev'], $v['dev']); $inc($s['br'], $v['br']); $inc($s['os'], $v['os']);
    }
    $s['visitors'] = count($seen);
    foreach (['markets', 'countries', 'cities', 'dev', 'br', 'os'] as $k) arsort($s[$k]);
    return $s;
}

function usageReadSummary(string $site): array {
    if ($store = usageDb($site)) {
        [$db, $p] = $store;
        $sum = ['days' => [], 'months' => []];
        foreach ($db->query("SELECT day, data FROM {$p}days ORDER BY day") as $r) {
            $d = json_decode($r['data'], true);
            if (is_array($d)) $sum['days'][$r['day']] = $d;
        }
        foreach ($db->query("SELECT month, visitors FROM {$p}months ORDER BY month") as $r)
            $sum['months'][$r['month']] = ['visitors' => (int)$r['visitors']];
        return $sum;
    }
    return usageFileSummary($site);
}
function usageFileSummary(string $site): array {
    $j = json_decode((string)@file_get_contents(usageDir($site) . '/summary.json'), true);
    return ['days' => $j['days'] ?? [], 'months' => $j['months'] ?? []];
}

/**
 * Fold finished days into the summary, replace finished months' visitor ids by their count, and delete raw
 * heartbeats older than USAGE_RAW_DAYS (only once their day is in the summary). Safe to run any time, by anyone.
 */
function usageHousekeep(string $site): void {
    try { $store = usageDb($site); } catch (Throwable $e) { return; }
    if ($store) { usageDbHousekeep($site, ...$store); return; }
    $dir = usageDir($site);
    if (!is_dir($dir)) return;
    $lock = @fopen("$dir/summary.lock", 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) return;          // another request is already doing it
    $sum = usageReadSummary($site);
    $today = gmdate('Y-m-d');
    $changed = false;
    foreach (usageRawDays($site) as $day) {
        if ($day >= $today || isset($sum['days'][$day])) continue;
        $sum['days'][$day] = usageDaySummary(usageVisits(usageReadDay($site, $day)));
        $changed = true;
    }
    ksort($sum['days']);
    $thisMonth = gmdate('Y-m');
    $byMonth = [];
    foreach ($sum['days'] as $day => $d) if (isset($d['ids'])) $byMonth[substr($day, 0, 7)][] = $day;
    foreach ($byMonth as $month => $days) {
        if ($month >= $thisMonth) continue;
        $raw = array_filter(usageRawDays($site), function ($d) use ($month, $sum) { return strpos($d, $month) === 0 && !isset($sum['days'][$d]); });
        if ($raw) continue;                                             // wait until every day of it is folded
        $ids = [];
        foreach ($days as $day) { foreach ($sum['days'][$day]['ids'] as $id) $ids[$id] = true; unset($sum['days'][$day]['ids']); }
        $sum['months'][$month] = ['visitors' => count($ids) + ($sum['months'][$month]['visitors'] ?? 0)];
        $changed = true;
    }
    ksort($sum['months']);
    if ($changed) {
        $tmp = "$dir/summary.json." . getmypid() . '.tmp';
        if (@file_put_contents($tmp, json_encode($sum, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)) !== false) @rename($tmp, "$dir/summary.json");
        else @unlink($tmp);
    }
    $sum = usageReadSummary($site);
    $oldest = gmdate('Y-m-d', time() - USAGE_RAW_DAYS * 86400);
    foreach (usageRawDays($site) as $day)
        if ($day < $oldest && isset($sum['days'][$day])) @unlink("$dir/$day.jsonl");
    flock($lock, LOCK_UN);
    fclose($lock);
}

/** The same in the database. One run at a time (a MySQL named lock, shared with cron/usage-import.php). */
function usageDbHousekeep(string $site, PDO $db, string $p): void {
    $lock = "eveTools.$p.housekeep";
    if (!(int)$db->query('SELECT GET_LOCK(' . $db->quote($lock) . ', 0)')->fetchColumn()) return;
    try {
        $today = gmdate('Y-m-d');
        $have = array_flip($db->query("SELECT day FROM {$p}days")->fetchAll(PDO::FETCH_COLUMN));
        $raw = usageRawDays($site);
        $add = $db->prepare("INSERT IGNORE INTO {$p}days (day, data) VALUES (?, ?)");
        foreach ($raw as $day) {
            if ($day >= $today || isset($have[$day])) continue;
            $add->execute([$day, json_encode(usageDaySummary(usageVisits(usageReadDay($site, $day))), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
            $have[$day] = true;
        }
        // finished months: once every day with raw beats is folded, the days' visitor ids become the month's count
        $thisMonth = gmdate('Y-m');
        $byMonth = [];
        foreach ($db->query("SELECT day, data FROM {$p}days WHERE data LIKE '%\"ids\":%' ORDER BY day") as $r)
            if (substr($r['day'], 0, 7) < $thisMonth) $byMonth[substr($r['day'], 0, 7)][$r['day']] = json_decode($r['data'], true);
        $set = $db->prepare("UPDATE {$p}days SET data = ? WHERE day = ?");
        $mon = $db->prepare("INSERT INTO {$p}months (month, visitors) VALUES (?, ?) ON DUPLICATE KEY UPDATE visitors = visitors + VALUES(visitors)");
        foreach ($byMonth as $month => $days) {
            foreach ($raw as $d) if (strpos($d, $month) === 0 && !isset($have[$d])) continue 2;
            $ids = [];
            $db->beginTransaction();
            foreach ($days as $day => $d) {
                if (!is_array($d)) continue;
                foreach ($d['ids'] ?? [] as $id) $ids[$id] = true;
                unset($d['ids']);
                $set->execute([json_encode($d, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), $day]);
            }
            $mon->execute([$month, count($ids)]);
            $db->commit();
        }
        $q = $db->prepare("DELETE b FROM {$p}beats b JOIN {$p}days d ON d.day = b.day WHERE b.day < ?");
        $q->execute([gmdate('Y-m-d', time() - USAGE_RAW_DAYS * 86400)]);
    } finally {
        if ($db->inTransaction()) $db->rollBack();
        $db->query('SELECT RELEASE_LOCK(' . $db->quote($lock) . ')');
    }
}
