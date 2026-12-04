<?php
/*
 * EVE Tools: deletes shared links (link.php) that nobody has opened for LINK_KEEP_DAYS days (90). Run daily:
 *
 *   php links.php <site folder> [--verbose]
 *
 * Does nothing (quietly) until the database is set up with cron/db-setup.php. Exits 1 on database errors.
 */

require __DIR__ . '/lib.php';

$site = siteFolder('links');
require "$site/lib/db.php";
$lock = lockOrExit("$site/cache", 'links');

$cfg = dbConfig($site);
if (!$cfg) { sayV('shared links aren\'t set up (no cache/db.json; run db-setup.php): nothing to do'); exit(0); }
try {
    $db = dbConnect($cfg);
    $q = $db->prepare('DELETE FROM ' . LINK_TABLE . ' WHERE opened_at < ?');
    $q->execute([time() - LINK_KEEP_DAYS * 86400]);
    $left = $db->query('SELECT COUNT(*) FROM ' . LINK_TABLE)->fetchColumn();
    sayV("deleted {$q->rowCount()} expired links, $left kept");
} catch (Throwable $e) {
    say('ERROR: ' . $e->getMessage());
    exit(1);
}
