<?php
/*
 * EVE Tools: connect the site to its MySQL database (used for shared links, link.php). Run by hand, never from the web.
 *
 *   php db-setup.php <site folder>
 *
 * Asks for host, port, database, user and password (or reads them, one per line, from standard input), checks
 * that they work, creates the table if it isn't there and saves the settings in <site>/cache/db.json.
 * Running it again changes the settings and keeps the links already saved.
 */

require __DIR__ . '/lib.php';

$site = siteFolder('db-setup');
require "$site/lib/db.php";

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
if ($c['name'] === '' || $c['user'] === '') { echo "ERROR: database and user are needed.\n"; exit(1); }

try {
    $db = dbConnect($c);
    dbCreateTables($db);
    $n = $db->query('SELECT COUNT(*) FROM ' . LINK_TABLE)->fetchColumn();
} catch (Throwable $e) {
    echo 'ERROR: ', $e->getMessage(), "\nNothing saved.\n";
    exit(1);
}

if (!is_dir("$site/cache") && !mkdir("$site/cache", 0775, true)) { echo "ERROR: can't create $site/cache\n"; exit(1); }
writeJsonAtomic("$site/cache/db.json", $c);
@chmod("$site/cache/db.json", 0640);
echo "Connected; table " . LINK_TABLE . " ready ($n links). Saved in $site/cache/db.json.\n";
