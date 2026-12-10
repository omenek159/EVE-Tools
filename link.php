<?php
/*
 * EVE Tools: shared links. A tool's inputs and settings are saved in MySQL (lib/db.php) under a short code;
 * the link <page>#<module>/<id> opens the tool with them (js/links.js, js/app.js).
 *
 * POST link.php   body: {"module":"reprocessing","state":{...}}   -> {"id":"Ab3dE9xK"}
 *     The same state shared again gets the same id. At most PER_HOUR new links per IP address per hour.
 * GET  link.php?id=Ab3dE9xK                                        -> {"module":"...","createdAt":<unix>,"state":{...}}
 *     Opening a link keeps it for another LINK_KEEP_DAYS days (cron/links.php deletes the rest).
 * Errors: {"error":"message"} with a 4xx/5xx status.
 */

const MODULES  = ['reprocessing', 'rdf', 'mining', 'incursions', 'appraisal'];   // tools that can share their state
const PER_HOUR = 30;
const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

require __DIR__ . '/lib/db.php';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function fail(int $code, string $msg): void {
    http_response_code($code);
    echo json_encode(['error' => $msg]);
    exit;
}
function isObject($v): bool {          // a JSON object with something in it (not a list, not a scalar)
    return is_array($v) && $v && array_keys($v) !== range(0, count($v) - 1);
}
function newId(): string {
    $id = '';
    for ($i = 0; $i < 8; $i++) $id .= ID_CHARS[random_int(0, strlen(ID_CHARS) - 1)];
    return $id;
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method !== 'GET' && $method !== 'POST') fail(405, 'Use GET or POST.');

$cfg = dbConfig(__DIR__);
if (!$cfg) fail(503, 'Shared links aren\'t set up on this server yet.');
try { $db = dbConnect($cfg); }
catch (Throwable $e) { error_log('link.php: ' . $e->getMessage()); fail(503, 'The link database isn\'t available right now. Try again later.'); }

try {
    $now = time();

    /* ----- open a link ----- */
    if ($method === 'GET') {
        $id = (string)($_GET['id'] ?? '');
        if (!preg_match('/^[A-Za-z0-9]{8}$/', $id)) fail(400, 'That isn\'t a valid link.');
        $q = $db->prepare('SELECT module, state, created_at FROM ' . LINK_TABLE . ' WHERE id = ?');
        $q->execute([$id]);
        $row = $q->fetch();
        if (!$row) fail(404, 'This link doesn\'t exist or has expired (links are kept for ' . LINK_KEEP_DAYS . ' days after they were last opened).');
        $db->prepare('UPDATE ' . LINK_TABLE . ' SET opened_at = ?, opens = opens + 1 WHERE id = ?')->execute([$now, $id]);
        echo '{"module":', json_encode($row['module']), ',"createdAt":', (int)$row['created_at'], ',"state":', $row['state'], '}';
        exit;
    }

    /* ----- share a state ----- */
    $body = (string)file_get_contents('php://input', false, null, 0, LINK_MAX_STATE + 1025);
    if (strlen($body) > LINK_MAX_STATE + 1024) fail(413, 'Too much to share in one link.');
    $in = json_decode((string)$body, true);
    if (!is_array($in)) fail(400, 'Send {"module","state"} as JSON.');
    $module = (string)($in['module'] ?? '');
    if (!in_array($module, MODULES, true)) fail(400, 'This tool can\'t share links.');
    if (!isObject($in['state'] ?? null)) fail(400, 'Nothing to share.');
    $state = json_encode($in['state'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if ($state === false || strlen($state) > LINK_MAX_STATE) fail(413, 'Too much to share in one link.');
    $hash = hash('sha256', $module . "\n" . $state);

    $find = $db->prepare('SELECT id FROM ' . LINK_TABLE . ' WHERE state_hash = ?');
    $find->execute([$hash]);
    if ($id = $find->fetchColumn()) {      // shared before: same link, kept for another LINK_KEEP_DAYS days
        $db->prepare('UPDATE ' . LINK_TABLE . ' SET opened_at = ? WHERE id = ?')->execute([$now, $id]);
        echo json_encode(['id' => $id]);
        exit;
    }

    $ip = hash('sha256', ($cfg['salt'] ?? '') . ($_SERVER['REMOTE_ADDR'] ?? ''));
    $n = $db->prepare('SELECT COUNT(*) FROM ' . LINK_TABLE . ' WHERE ip_hash = ? AND created_at > ?');
    $n->execute([$ip, $now - 3600]);
    if ($n->fetchColumn() >= PER_HOUR) fail(429, 'Too many links from your address. Try again in an hour.');

    $ins = $db->prepare('INSERT INTO ' . LINK_TABLE . ' (id, module, state, state_hash, created_at, opened_at, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for ($try = 0; $try < 5; $try++) {
        $id = newId();
        try {
            $ins->execute([$id, $module, $state, $hash, $now, $now, $ip]);
            echo json_encode(['id' => $id]);
            exit;
        } catch (PDOException $e) {
            if ($e->getCode() !== '23000') throw $e;             // not a duplicate key
            $find->execute([$hash]);                           // someone shared the same state just now
            if ($id = $find->fetchColumn()) { echo json_encode(['id' => $id]); exit; }
        }                                                      // else the id was taken: try another one
    }
    fail(500, 'Couldn\'t create the link. Try again.');
} catch (Throwable $e) {
    error_log('link.php: ' . $e->getMessage());
    fail(500, 'The link database isn\'t available right now. Try again later.');
}
