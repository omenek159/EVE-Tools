<?php
/*
 * EVE Tools: the MySQL database behind shared links (link.php, cron/links.php, cron/db-setup.php).
 *
 * Connection settings live in <site>/cache/db.json, written by hand with cron/db-setup.php:
 *   {"host","port","name","user","pass","salt"}   salt: random, for hashing visitors' IP addresses (rate limit)
 * cache/ is never committed or deployed and isn't reachable from the web (.htaccess), so the password stays
 * on the server. Each instance (live, test) has its own copy and may use its own database.
 *
 * Table shared_states: one row per shared link.
 *   id          8 random letters/digits, the link's code (#<module>/<id>)
 *   module      the tool the state belongs to (an id from MODULES in js/app.js)
 *   state       the tool's inputs and settings, JSON (at most LINK_MAX_STATE bytes)
 *   state_hash  sha256 of module + state: sharing the same state again gives the same link
 *   created_at, opened_at   unix seconds (UTC); opened_at is refreshed whenever the link is opened or shared again
 *   opens       how many times the link was opened
 *   ip_hash     sha256(salt + IP) of whoever created it, for the rate limit only
 * cron/links.php deletes links not opened for LINK_KEEP_DAYS days.
 */

const LINK_TABLE     = 'shared_states';
const LINK_KEEP_DAYS = 90;
const LINK_MAX_STATE = 65536;

function dbConfig(string $site): ?array {
    $file = "$site/cache/db.json";
    if (!is_file($file)) return null;
    $c = json_decode((string)file_get_contents($file), true);
    return is_array($c) && !empty($c['name']) && isset($c['user']) ? $c : null;
}

function dbConnect(array $c): PDO {
    $dsn = sprintf('mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4', $c['host'] ?? 'localhost', (int)($c['port'] ?? 3306), $c['name']);
    return new PDO($dsn, $c['user'], $c['pass'] ?? '', [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES   => false,
        PDO::ATTR_TIMEOUT            => 5,
    ]);
}

function dbCreateTables(PDO $db): void {
    $db->exec('CREATE TABLE IF NOT EXISTS ' . LINK_TABLE . ' (
        id         CHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        module     VARCHAR(32) CHARACTER SET ascii NOT NULL,
        state      MEDIUMTEXT NOT NULL,
        state_hash CHAR(64) CHARACTER SET ascii NOT NULL,
        created_at INT UNSIGNED NOT NULL,
        opened_at  INT UNSIGNED NOT NULL,
        opens      INT UNSIGNED NOT NULL DEFAULT 0,
        ip_hash    CHAR(64) CHARACTER SET ascii NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY state_hash (state_hash),
        KEY opened_at (opened_at),
        KEY ip_created (ip_hash, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
}
