<?php
/*
 * EVE Tools: SDE update job. Run by cron, never from the web (see cron/.htaccess and the check below).
 *
 *   php sde.php <site folder>            check for a new SDE build; download and extract it only when it changed
 *   php sde.php <site folder> --force    extract again even if the build hasn't changed
 *
 * <site folder> is the instance's web root (see cron/lib.php). Prints nothing when the build hasn't changed,
 * unless --verbose.
 *
 * CCP publishes the Static Data Export (SDE) some time after downtime when game data changed. This job
 * reads the tiny "latest" file (build number), and when the build is newer than the one already extracted
 * it downloads the JSONL zip (~100 MB), reads only the files it needs line by line, and writes:
 *
 *   <site>/cache/sde/reprocessing.json   what the Reprocessing module needs (see extractReprocessing below)
 *   <site>/cache/sde/market.json         every item sold on the market, for Appraisal (see extractMarket below)
 *   <site>/cache/sde/ships.json          ship, NPC and drone names -> overview bracket class, for Combat log (extractShips)
 *   <site>/cache/sde/state.json          {"build","released","checkedAt","extractedAt","error"}
 *
 * A new file replaces the old one only after it passes checks (validateReprocessing, validateMarket, validateShips); the previous copy
 * is kept as *.prev.json. The download and unpacked files are deleted afterwards.
 * Pages read the result through sde.php (cache/ itself isn't reachable from the web).
 *
 * Suggested cron: every hour (a check is one small request; a run that finds nothing new takes < 1 s).
 * Needs PHP 7.4+ CLI with curl and zip, and ~700 MB of free disk space while extracting.
 */

require __DIR__ . '/lib.php';

const LATEST_URL = 'https://developers.eveonline.com/static-data/tranquility/latest.jsonl';
const ZIP_URL    = 'https://developers.eveonline.com/static-data/tranquility/eve-online-static-data-%d-jsonl.zip';

// Dogma attribute IDs (names as in the SDE's dogmaAttributes)
const A_REPRO_SKILL  = 790;   // reprocessingSkillType: the processing skill that applies to an ore
const A_YIELD_MUT    = 379;   // refiningYieldMutator: % per skill level, or % of an implant
const A_STR_BONUS    = 2722;  // strRefiningYieldBonus: structure's own yield bonus %
const A_RIG_YIELD    = 717;   // refiningYieldMultiplier: base yield of a reprocessing facility or rig (0.5, 0.51, 0.53)
const A_SEC_HIGH     = 2355;  // hiSecModifier
const A_SEC_LOW      = 2356;  // lowSecModifier
const A_SEC_NULL     = 2357;  // nullSecModifier
const A_IMPLANTNESS  = 331;   // implant slot: only real implants have it (not boosters)
const T_SCRAPMETAL = 12196;       // Scrapmetal Processing: the skill for everything without its own reprocessingSkillType
const T_REPRO_FACILITY = 35899;   // Standup Reprocessing Facility I: its 0.5 is the base yield without a rig
const CAT_SKILL = 16, CAT_IMPLANT = 20, CAT_STRUCTURE = 65, CAT_STRUCTURE_MODULE = 66;

$force = flag('force');
define('SDE_DIR', siteFolder('sde') . '/cache/sde');

// Calls $fn(array $row) for each line of a JSONL file. $want(int $key) can skip a line before it's decoded.
function eachRow(string $file, callable $fn, ?callable $want = null): void {
    $fh = fopen($file, 'rb');
    if (!$fh) throw new RuntimeException("can't read $file");
    while (($line = fgets($fh)) !== false) {
        if ($want && preg_match('/^\{"_key":\s*(\d+)/', $line, $m) && !$want((int)$m[1])) continue;
        $row = json_decode($line, true);
        if (is_array($row)) $fn($row);
    }
    fclose($fh);
}
function en($name): string { return is_array($name) ? (string)($name['en'] ?? reset($name)) : (string)$name; }

/*
 * cache/sde/reprocessing.json:
 *   items      {typeID: {name, group, class, portion, volume, skill, materials {typeID: qty per batch}}}
 *              every published type that reprocesses into a fixed list of materials: ores (raw and compressed),
 *              moon ore, ice, and everything else (modules, ships, charges, ...: scrapmetal)
 *              class = "ore" | "moon" | "ice" (which M-set rig applies) | "scrap" (skill: Scrapmetal Processing)
 *   compressed {rawTypeID: compressedTypeID}
 *   materials  {typeID: {name, volume}}       what the items reprocess into
 *   baseYield  % yield of a structure's reprocessing service without a rig
 *   skills     {typeID: {name, bonus}}        % per level (Reprocessing 3, Reprocessing Efficiency 2, ore skills 2)
 *   implants   {typeID: {name, bonus}}        %
 *   structures {typeID: {name, bonus}}        structures with their own yield bonus % (Athanor 2, Tatara 5.5, ...)
 *   rigs       {typeID: {name, class, yield, security {high, low, null}}}
 *              class "ore" | "moon" | "ice" for M-set rigs, "all" for L/XL-set rigs; yield in % (51, 53);
 *              security = multiplier by system security, applied together with the rig
 */
function extractReprocessing(string $dir, array $sde): array {
    $groups = [];                                         // groupID => [categoryID, name]
    eachRow("$dir/groups.jsonl", function ($r) use (&$groups) {
        $groups[$r['_key']] = [(int)$r['categoryID'], en($r['name'] ?? '')];
    });

    $wanted = [A_REPRO_SKILL, A_YIELD_MUT, A_STR_BONUS, A_RIG_YIELD, A_SEC_HIGH, A_SEC_LOW, A_SEC_NULL, A_IMPLANTNESS];
    $attrs = [];                                          // typeID => [attributeID => value], only types with one of $wanted
    eachRow("$dir/typeDogma.jsonl", function ($r) use (&$attrs, $wanted) {
        $a = [];
        foreach ($r['dogmaAttributes'] ?? [] as $x) if (in_array($x['attributeID'], $wanted, true)) $a[$x['attributeID']] = $x['value'];
        if ($a) $attrs[$r['_key']] = $a;
    });

    $mats = [];                                           // typeID => [materialTypeID => qty per batch]
    eachRow("$dir/typeMaterials.jsonl", function ($r) use (&$mats) {
        foreach ($r['materials'] ?? [] as $m) $mats[$r['_key']][(int)$m['materialTypeID']] = (int)$m['quantity'];
    });

    $types = [];                                          // typeID => row, only for types with materials or interesting attributes
    eachRow("$dir/types.jsonl", function ($r) use (&$types) { unset($r['description']); $types[$r['_key']] = $r; },
        function ($id) use ($attrs, $mats) { return isset($attrs[$id]) || isset($mats[$id]); });

    $matIds = [];
    $out = ['sde' => $sde, 'generatedAt' => time(), 'items' => [], 'compressed' => [], 'materials' => [],
            'baseYield' => null, 'skills' => [], 'implants' => [], 'structures' => [], 'rigs' => []];

    foreach ($types as $id => $t) {
        $a = $attrs[$id] ?? [];
        if (!$t || empty($t['published'])) continue;
        [$cat, $group] = $groups[$t['groupID']] ?? [0, ''];
        $name = en($t['name'] ?? '');

        if (isset($mats[$id])) {
            $class = !isset($a[A_REPRO_SKILL]) ? 'scrap' : (stripos($group, 'Ice') !== false ? 'ice'
                   : (stripos($group, 'Moon Asteroids') !== false ? 'moon' : 'ore'));
            $out['items'][$id] = ['name' => $name, 'group' => $group, 'class' => $class,
                'portion' => (int)($t['portionSize'] ?? 1), 'volume' => (float)($t['volume'] ?? 0),
                'skill' => (int)($a[A_REPRO_SKILL] ?? T_SCRAPMETAL), 'materials' => $mats[$id]];
            foreach ($mats[$id] as $m => $q) $matIds[$m] = true;
        }
        if (isset($a[A_YIELD_MUT]) && $cat === CAT_SKILL)
            $out['skills'][$id] = ['name' => $name, 'bonus' => (float)$a[A_YIELD_MUT]];
        if (isset($a[A_YIELD_MUT]) && $cat === CAT_IMPLANT && isset($a[A_IMPLANTNESS]))
            $out['implants'][$id] = ['name' => $name, 'bonus' => (float)$a[A_YIELD_MUT]];
        if (isset($a[A_STR_BONUS]) && $cat === CAT_STRUCTURE)
            $out['structures'][$id] = ['name' => $name, 'bonus' => (float)$a[A_STR_BONUS]];
        if ($id === T_REPRO_FACILITY && isset($a[A_RIG_YIELD]))
            $out['baseYield'] = round($a[A_RIG_YIELD] * 100, 4);
        if (isset($a[A_RIG_YIELD]) && $cat === CAT_STRUCTURE_MODULE && stripos($group, 'Structure Resource Rig') === 0) {
            $class = stripos($group, 'Asteroid Ore') !== false ? 'ore' : (stripos($group, 'Moon Ore') !== false ? 'moon'
                   : (stripos($group, 'Ice') !== false ? 'ice' : 'all'));
            $out['rigs'][$id] = ['name' => $name, 'class' => $class, 'yield' => round($a[A_RIG_YIELD] * 100, 4),
                'security' => ['high' => (float)($a[A_SEC_HIGH] ?? 1), 'low' => (float)($a[A_SEC_LOW] ?? 1), 'null' => (float)($a[A_SEC_NULL] ?? 1)]];
        }
    }

    eachRow("$dir/types.jsonl", function ($r) use (&$out) {
        $out['materials'][$r['_key']] = ['name' => en($r['name'] ?? ''), 'volume' => (float)($r['volume'] ?? 0)];
    }, function ($id) use ($matIds) { return isset($matIds[$id]); });

    eachRow("$dir/compressibleTypes.jsonl", function ($r) use (&$out) {
        $out['compressed'][$r['_key']] = (int)$r['compressedTypeID'];
    }, function ($id) use ($out) { return isset($out['items'][$id]); });

    foreach (['items', 'materials', 'skills', 'implants', 'structures', 'rigs', 'compressed'] as $k) ksort($out[$k]);
    return $out;
}

// Known values (confirmed in game); a file that disagrees is not published.
function validateReprocessing(array $r): void {
    $check = function (bool $ok, string $what) { if (!$ok) throw new RuntimeException("check failed: $what"); };
    $check(count($r['items']) > 5000, 'fewer than 5000 reprocessable items');
    $check(count(array_filter($r['items'], function ($i) { return $i['class'] !== 'scrap'; })) > 300, 'fewer than 300 ores');
    $v = $r['items'][62518] ?? null;                                    // Compressed Veldspar III-Grade
    $check($v && $v['portion'] === 100 && ($v['materials'][34] ?? 0) === 440 && $v['skill'] === 60377, 'Compressed Veldspar III-Grade');
    $check(($r['materials'][34]['name'] ?? '') === 'Tritanium', 'Tritanium');
    $check(($r['compressed'][1230] ?? 0) === 62516, 'Veldspar compresses into Compressed Veldspar');
    $check($r['baseYield'] == 50, 'base yield 50 %');
    $check(($r['skills'][3385]['bonus'] ?? 0) == 3 && ($r['skills'][3389]['bonus'] ?? 0) == 2, 'Reprocessing / Reprocessing Efficiency');
    $check(($r['structures'][35835]['bonus'] ?? 0) == 2, 'Athanor bonus');
    $rig = $r['rigs'][46634] ?? null;                                   // Standup M-Set Asteroid Ore Grading Processor II
    $check($rig && $rig['class'] === 'ore' && $rig['yield'] == 53 && $rig['security']['high'] == 1, 'M-Set Asteroid Ore Grading Processor II');
}

/*
 * cache/sde/market.json:
 *   types  {typeID: [name, packaged volume m³]}   every published type with a market group (what can be sold on
 *          the market: ~20,000). Packaged volume (ships, containers) where the SDE has one, else volume.
 * Used by Appraisal (names in a paste -> type IDs) and by prices.php (which items it may fetch on demand).
 */
function extractMarket(string $dir, array $sde): array {
    $out = ['sde' => $sde, 'generatedAt' => time(), 'types' => []];
    eachRow("$dir/types.jsonl", function ($r) use (&$out) {
        if (empty($r['published']) || !isset($r['marketGroupID'])) return;
        $out['types'][$r['_key']] = [en($r['name'] ?? ''), (float)($r['packagedVolume'] ?? $r['volume'] ?? 0)];
    });
    ksort($out['types']);
    return $out;
}
function validateMarket(array $m): void {
    $check = function (bool $ok, string $what) { if (!$ok) throw new RuntimeException("check failed: $what"); };
    $check(count($m['types']) > 15000, 'fewer than 15000 market items');
    $check(($m['types'][34][0] ?? '') === 'Tritanium' && ($m['types'][34][1] ?? 0) == 0.01, 'Tritanium');
    $check(($m['types'][587][0] ?? '') === 'Rifter' && ($m['types'][587][1] ?? 0) == 2500, 'Rifter, packaged 2,500 m³');
}

/*
 * cache/sde/ships.json:
 *   classes  {class: [names]}   English type names of ships (published), NPCs (category Entity) and drones/fighters,
 *            by overview bracket class: the icons in img/brackets/<class>.png. ~6,700 names.
 * The SDE has no bracket data (the client keeps it), so the class comes from the group:
 *   - player ships: SHIP_GROUPS (group name -> class)
 *   - NPCs: the first class word in the group name, bigger hulls first ("Fabricator Rogue Drone Battlecruiser",
 *     "Irregular Frigate", "Asteroid Sansha's Nation Cruiser"); else the class of a published ship with the same
 *     graphic (Triglavian "Abyssal Spaceship Entities": Damavik frigate, Vedmak cruiser, Leshak battleship)
 *   - drones and fighters: their category
 * Names that fit nothing (Sleepers, containers, some Abyssal NPCs) are left out: no icon. A name used by types of
 * different classes keeps the first.
 * Used by Combat log (sde.php?set=ships): a name in the log -> its bracket icon.
 */
const CAT_SHIP = 6, CAT_ENTITY = 11, CAT_DRONE = 18, CAT_FIGHTER = 87;
const SHIP_GROUPS = [
    'Frigate' => 'frigate', 'Assault Frigate' => 'frigate', 'Covert Ops' => 'frigate', 'Electronic Attack Ship' => 'frigate',
    'Interceptor' => 'frigate', 'Logistics Frigate' => 'frigate', 'Prototype Exploration Ship' => 'frigate', 'Stealth Bomber' => 'frigate',
    'Expedition Frigate' => 'mining_frigate', 'Corvette' => 'rookie',
    'Destroyer' => 'destroyer', 'Command Destroyer' => 'destroyer', 'Interdictor' => 'destroyer', 'Tactical Destroyer' => 'destroyer',
    'Cruiser' => 'cruiser', 'Combat Recon Ship' => 'cruiser', 'Flag Cruiser' => 'cruiser', 'Force Recon Ship' => 'cruiser',
    'Heavy Assault Cruiser' => 'cruiser', 'Heavy Interdiction Cruiser' => 'cruiser', 'Logistics' => 'cruiser',
    'Strategic Cruiser' => 'cruiser', 'Special Edition Yachts' => 'cruiser',
    'Attack Battlecruiser' => 'battlecruiser', 'Combat Battlecruiser' => 'battlecruiser', 'Command Ship' => 'battlecruiser',
    'Battleship' => 'battleship', 'Black Ops' => 'battleship', 'Marauder' => 'battleship',
    'Carrier' => 'carrier', 'Command Carrier' => 'carrier', 'Force Auxiliary' => 'force_auxiliary',
    'Dreadnought' => 'dreadnought', 'Lancer Dreadnought' => 'dreadnought', 'Supercarrier' => 'supercarrier', 'Titan' => 'titan',
    'Hauler' => 'industrial', 'Blockade Runner' => 'industrial', 'Deep Space Transport' => 'industrial',
    'Freighter' => 'industrial_capital', 'Jump Freighter' => 'industrial_capital', 'Capital Industrial Ship' => 'industrial_capital',
    'Industrial Command Ship' => 'industrial_command_ship', 'Expedition Command Ship' => 'industrial_command_ship',
    'Mining Barge' => 'mining_barge', 'Exhumer' => 'mining_barge', 'Capsule' => 'capsule', 'Shuttle' => 'shuttle',
];
const NPC_WORDS = [   // checked in this order (a word inside a later one must come after it)
    'titan' => 'titan', 'supercarrier' => 'supercarrier', 'dreadnought' => 'dreadnought', 'force auxiliary' => 'force_auxiliary',
    'carrier' => 'carrier', 'battleship' => 'battleship', 'battlecruiser' => 'battlecruiser', 'cruiser' => 'cruiser',
    'destroyer' => 'destroyer', 'frigate' => 'frigate', 'freighter' => 'industrial_capital', 'hauler' => 'industrial',
    'industrial' => 'industrial', 'transport' => 'industrial', 'mining barge' => 'mining_barge',
    'sentry' => 'sentry_drone', 'fighter' => 'fighter', 'drone' => 'drone',
    'structure' => 'structure', 'tower' => 'tower', 'battery' => 'structure', 'bunker' => 'structure', 'cache' => 'structure',
    'station' => 'station', 'outpost' => 'station',
];
function extractShips(string $dir, array $sde): array {
    $groups = [];   // groupID => [name, categoryID]
    eachRow("$dir/groups.jsonl", function ($r) use (&$groups) { $groups[$r['_key']] = [en($r['name'] ?? ''), (int)($r['categoryID'] ?? 0)]; });
    $want = [CAT_SHIP => 1, CAT_ENTITY => 1, CAT_DRONE => 1, CAT_FIGHTER => 1];
    $rows = [];     // [name, groupID, categoryID, published, graphicID] in SDE order
    eachRow("$dir/types.jsonl", function ($r) use (&$rows, $groups, $want) {
        $g = (int)($r['groupID'] ?? 0); $cat = $groups[$g][1] ?? 0;
        if (!isset($want[$cat])) return;
        $name = en($r['name'] ?? '');
        if ($name !== '') $rows[] = [$name, $g, $cat, !empty($r['published']), (int)($r['graphicID'] ?? 0)];
    });
    $byGraphic = [];   // graphicID => class of a published player ship with that graphic
    foreach ($rows as [$name, $g, $cat, $pub, $gfx]) {
        if ($cat === CAT_SHIP && $pub && $gfx && isset(SHIP_GROUPS[$groups[$g][0]]) && !isset($byGraphic[$gfx])) $byGraphic[$gfx] = SHIP_GROUPS[$groups[$g][0]];
    }
    $names = [];
    foreach ($rows as [$name, $g, $cat, $pub, $gfx]) {
        if (isset($names[$name])) continue;
        $group = $groups[$g][0];
        $class = null;
        if ($cat === CAT_SHIP) $class = SHIP_GROUPS[$group] ?? null;
        elseif ($cat === CAT_DRONE) $class = 'drone';
        elseif ($cat === CAT_FIGHTER) $class = 'fighter';
        else {
            $low = strtolower($group);
            foreach (NPC_WORDS as $word => $c) if (strpos($low, $word) !== false) { $class = $c; break; }
            $class = $class ?? $byGraphic[$gfx] ?? null;
        }
        if ($class) $names[$name] = $class;
    }
    $classes = [];
    foreach ($names as $name => $class) $classes[$class][] = $name;
    ksort($classes);
    foreach ($classes as &$list) sort($list, SORT_STRING);
    return ['sde' => $sde, 'generatedAt' => time(), 'classes' => $classes];
}
function validateShips(array $s): void {
    $check = function (bool $ok, string $what) { if (!$ok) throw new RuntimeException("check failed: $what"); };
    $in = function (string $class, string $name) use ($s) { return in_array($name, $s['classes'][$class] ?? [], true); };
    $check(array_sum(array_map('count', $s['classes'])) > 5000, 'fewer than 5000 names');
    $check($in('frigate', 'Rifter') && $in('battlecruiser', 'Tornado') && $in('cruiser', 'Guardian') && $in('capsule', 'Capsule'), 'player ships');
    $check($in('cruiser', 'Corrupted Divider') && $in('battleship', "Sansha's Direwight Stormlord"), 'NPCs by group name');
    $check($in('frigate', 'Starving Damavik') && $in('battleship', 'Striking Leshak'), 'NPCs by graphic');
}

// ---------------------------------------------------------------------------------------------------------

$lock = lockOrExit(SDE_DIR, 'run');

$stateFile = SDE_DIR . '/state.json';
$state = readJson($stateFile) ?? ['build' => 0];
$tmp = SDE_DIR . '/tmp';
$exit = 0;
try {
    $latest = json_decode(trim(http(LATEST_URL, 30)), true);
    $build = (int)($latest['buildNumber'] ?? 0);
    if (!$build) throw new RuntimeException('no build number in ' . LATEST_URL);
    $state['checkedAt'] = time();

    if (!$force && $build === (int)$state['build'] && is_file(SDE_DIR . '/reprocessing.json') && is_file(SDE_DIR . '/market.json')
        && is_file(SDE_DIR . '/ships.json')) {
        sayV("SDE build $build: up to date");
        unset($state['error']);
    } else {
        say("SDE build $build (have " . ($state['build'] ?: 'none') . '): downloading');
        rmTree($tmp);
        mkdir($tmp, 0775, true);
        http(sprintf(ZIP_URL, $build), 900, "$tmp/sde.zip");

        $zip = new ZipArchive();
        if ($zip->open("$tmp/sde.zip") !== true) throw new RuntimeException('the download is not a readable zip');
        $files = ['_sde.jsonl', 'groups.jsonl', 'types.jsonl', 'typeDogma.jsonl', 'typeMaterials.jsonl', 'compressibleTypes.jsonl'];
        if (!$zip->extractTo($tmp, $files)) throw new RuntimeException('can\'t unpack ' . implode(', ', $files));
        $zip->close();
        unlink("$tmp/sde.zip");

        $meta = json_decode(trim((string)file_get_contents("$tmp/_sde.jsonl")), true) ?: [];
        $sde = ['build' => (int)($meta['buildNumber'] ?? $build), 'released' => (string)($meta['releaseDate'] ?? '')];

        say('extracting reprocessing data');
        $repro = extractReprocessing($tmp, $sde);
        validateReprocessing($repro);
        say('extracting market items');
        $market = extractMarket($tmp, $sde);
        validateMarket($market);
        say('extracting ship classes');
        $ships = extractShips($tmp, $sde);
        validateShips($ships);
        foreach (['reprocessing' => $repro, 'market' => $market, 'ships' => $ships] as $set => $data) {   // all checked: publish all
            $file = SDE_DIR . "/$set.json";
            if (is_file($file)) copy($file, SDE_DIR . "/$set.prev.json");
            writeJsonAtomic($file, $data);
        }
        say(sprintf('reprocessing.json: %d items, %d materials, %d rigs', count($repro['items']), count($repro['materials']), count($repro['rigs'])));
        say(sprintf('market.json: %d items', count($market['types'])));
        say(sprintf('ships.json: %d names', array_sum(array_map('count', $ships['classes']))));

        $state = ['build' => $sde['build'], 'released' => $sde['released'], 'checkedAt' => time(), 'extractedAt' => time()];
    }
} catch (Throwable $e) {
    say('ERROR: ' . $e->getMessage() . ' (the previous data stays in use)');
    $state['error'] = $e->getMessage();
    $state['checkedAt'] = time();
    $exit = 1;
}
rmTree($tmp);
writeJsonAtomic($stateFile, $state);
flock($lock, LOCK_UN);
exit($exit);
