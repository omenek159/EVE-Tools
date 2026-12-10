<?php
/*
 * EVE Tools: move the visitor statistics of one instance from files (cache/usage/) into its MySQL database.
 * Temporary: run it by hand once per instance after deploying the database version of lib/usage.php, then delete it.
 *
 *   php usage-import.php <site folder> [--prefix=usage_] [--verbose]
 *
 * Needs the database set up (cron/db-setup.php, cache/db.json). Then:
 *  1. creates the statistics tables (<prefix>beats, <prefix>days, <prefix>months) if they aren't there;
 *  2. switches the instance to the database ("usage": true and "usagePrefix" in cache/db.json), so heartbeats
 *     from now on go to the database and none are lost while the files are copied;
 *  3. copies summary.json (finished days and months), then every raw day file (heartbeats of the last 30 days,
 *     today's included).
 * Safe to run again: rows already in the database are kept as they are (a heartbeat with the same page load,
 * second and tool, a day or a month already there), nothing is counted twice. The files are left where they
 * are; check stats.php, then delete cache/usage/ by hand.
 *
 * --prefix: table name prefix, letters/digits/underscores (default usage_, or the one already in db.json). Give
 * live and test different prefixes if they share one database (e.g. --prefix=test_usage_ for the test site).
 */

require __DIR__ . '/lib.php';

$site = siteFolder('usage-import');
require "$site/lib/db.php";
require "$site/lib/usage.php";

$cfg = dbConfig($site);
if (!$cfg) { say("ERROR: the database isn't set up ($site/cache/db.json): run db-setup.php first"); exit(1); }

$prefix = usagePrefix($cfg);
foreach ($FLAGS as $f) if (strpos($f, '--prefix=') === 0) {
    $prefix = substr($f, 9);
    if (!preg_match('/^[a-z][a-z0-9_]{0,31}$/', $prefix)) { say('ERROR: --prefix takes lower-case letters, digits and _ (starting with a letter)'); exit(1); }
    if (!empty($cfg['usage']) && $prefix !== usagePrefix($cfg)) {
        say('ERROR: this instance already keeps its statistics in ' . usagePrefix($cfg) . '* tables; run it without --prefix');
        exit(1);
    }
}

try {
    $db = dbConnect($cfg);
    usageCreateTables($db, $prefix);
    say("tables {$prefix}beats, {$prefix}days, {$prefix}months ready");

    // no housekeeping (folding days, deleting old beats) while the import runs
    $lock = "eveTools.$prefix.housekeep";
    if (!(int)$db->query('SELECT GET_LOCK(' . $db->quote($lock) . ', 60)')->fetchColumn()) { say('ERROR: housekeeping is running, try again in a minute'); exit(1); }

    if (empty($cfg['usage']) || usagePrefix($cfg) !== $prefix) {
        $cfg['usage'] = true;
        $cfg['usagePrefix'] = $prefix;
        writeJsonAtomic("$site/cache/db.json", $cfg);
        @chmod("$site/cache/db.json", 0640);
        say('switched to the database: new heartbeats go to it from now on');
    } else sayV('already using the database');

    // summary first, so a day already folded in the files is never folded again from its raw beats
    $sum = usageFileSummary($site);
    $q = $db->prepare("INSERT IGNORE INTO {$prefix}days (day, data) VALUES (?, ?)");
    $days = 0;
    foreach ($sum['days'] as $day => $d) {
        if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $day) || !is_array($d)) continue;
        $q->execute([$day, json_encode($d, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
        $days += $q->rowCount();
    }
    $q = $db->prepare("INSERT IGNORE INTO {$prefix}months (month, visitors) VALUES (?, ?)");
    $months = 0;
    foreach ($sum['months'] as $month => $m) {
        if (!preg_match('/^\d{4}-\d{2}$/', $month)) continue;
        $q->execute([$month, (int)($m['visitors'] ?? 0)]);
        $months += $q->rowCount();
    }
    say("summary: $days of " . count($sum['days']) . ' days and ' . "$months of " . count($sum['months']) . ' months added');

    $total = 0; $added = 0;
    foreach (array_reverse(usageFileRawDays($site)) as $day) {
        $beats = usageFileReadDay($site, $day);
        $db->beginTransaction();
        $n = usageDbInsertBeats($db, $prefix, $beats);
        $db->commit();
        $total += count($beats); $added += $n;
        sayV("$day: $n of " . count($beats) . ' heartbeats added');
    }
    say("raw days: $added of $total heartbeats added");
    $db->query('SELECT RELEASE_LOCK(' . $db->quote($lock) . ')');
} catch (Throwable $e) {
    if (isset($db) && $db->inTransaction()) $db->rollBack();
    say('ERROR: ' . $e->getMessage());
    say('Run it again once that is fixed: nothing is counted twice.');
    exit(1);
}

say('done. Check stats.php; the files in ' . usageDir($site) . ' are no longer used and can be deleted.');
