<?php
/*
 * EVE Tools: connect the site to its MySQL database (shared links, link.php; visitor statistics, lib/usage.php).
 * Run by hand, never from the web.
 *
 *   php db-setup.php <site folder>
 *
 * Asks for host, port, database, user and password (or reads them, one per line, from standard input), checks
 * that they work, creates the tables that aren't there and saves the settings in <site>/cache/db.json.
 * Running it again changes the settings and keeps the links and statistics already saved.
 *
 * Visitor statistics: a new instance keeps them in the database from the start ("usage": true in db.json). An
 * instance that still has statistics in cache/usage/ (from before the database version) keeps using those files.
 */

require __DIR__ . '/lib.php';

$site = siteFolder('db-setup');
require "$site/lib/db.php";
require "$site/lib/usage.php";

$tty = function_exists('posix_isatty') && posix_isatty(STDIN);
$old = dbConfig($site) ?? [];
function ask(string $q, string $default = '', bool $hidden = false): string {
    global $tty;
    if ($tty) { echo $q, $default !== '' && !$hidden ? " [$default]" : ($default !== '' ? ' [keep]' : ''), ': '; if ($hidden) @shell_exec('stty -echo'); }
    $a = trim((string)fgets(STDIN), "\r\n");
    if ($tty && $hidden) { @shell_exec('stty echo'); echo PHP_EOL; }
    return $a === '' ? $default : $a;
}

$c = [
    'host' => ask('MySQL host', $old['host'] ?? 'localhost'),
    'port' => (int)ask('Port', (string)($old['port'] ?? 3306)),
    'name' => ask('Database', $old['name'] ?? ''),
    'user' => ask('User', $old['user'] ?? ''),
    'pass' => ask('Password', $old['pass'] ?? '', true),
    'salt' => $old['salt'] ?? bin2hex(random_bytes(16)),
];
foreach (['usage', 'usagePrefix'] as $k) if (isset($old[$k])) $c[$k] = $old[$k];
$usageFiles = (bool)glob(usageDir($site) . '/*.json*');
if (!isset($c['usage']) && !$usageFiles) $c['usage'] = true;   // nothing to move: statistics go to the database
if ($c['name'] === '' || $c['user'] === '') { echo "ERROR: database and user are needed.\n"; exit(1); }

try {
    $db = dbConnect($c);
    dbCreateTables($db);
    $n = $db->query('SELECT COUNT(*) FROM ' . LINK_TABLE)->fetchColumn();
    if (!empty($c['usage'])) usageCreateTables($db, usagePrefix($c));
} catch (Throwable $e) {
    echo 'ERROR: ', $e->getMessage(), "\nNothing saved.\n";
    exit(1);
}

if (!is_dir("$site/cache") && !mkdir("$site/cache", 0775, true)) { echo "ERROR: can't create $site/cache\n"; exit(1); }
writeJsonAtomic("$site/cache/db.json", $c);
@chmod("$site/cache/db.json", 0640);
echo "Connected; table " . LINK_TABLE . " ready ($n links). Saved in $site/cache/db.json.\n";
echo !empty($c['usage']) ? 'Visitor statistics are kept in the database (tables ' . usagePrefix($c) . "*).\n"
    : "Visitor statistics are still kept in files ($site/cache/usage); moving them needs cron/usage-import.php from git history (removed in 2026-12).\n";
