const { DistributionAPI } = require('helios-core/common')
const got  = require('got')
const fs   = require('fs')
const path = require('path')

const ConfigManager = require('./configmanager')

// Distribution shipped inside the launcher (app/assets/distribution.json, refreshed
// at release time). Used as a last-resort fallback and to seed the on-disk cache so
// the launcher works even when the remote host is unreachable. __dirname here is
// app/assets/js, so the bundled copy sits one level up in app/assets.
const BUNDLED_DISTRO_PATH = path.join(__dirname, '..', 'distribution.json')

// Where the currently-loaded distribution came from, so the UI can warn the player
// when they're NOT on a fresh copy from the host:
//   'remote' — freshly fetched from the host (all good, no warning)
//   'cache'  — host unreachable, using the last successfully-downloaded copy on disk
//   'bundle' — host unreachable AND no disk cache (fresh install) → built-in copy
// Read by uibinder.showMainUI() to decide whether to show the landing warning.
exports.distroSource = 'remote'

// DUAL-MIRROR hosting. Each mirror holds a FULL copy of the pack plus its OWN
// distribution.json whose artifact URLs point at that same mirror (so whichever
// index loads, its files download from a reachable host). We race the mirrors
// (Promise.any) and use the first that responds — no waiting on a blocked one:
//   - Timeweb (s3.twcstorage.ru) — reachable inside Russia without a VPN.
//   - Netlify — reachable from Ukraine / EU / the rest of the world (Timeweb is
//     blocked from Ukraine; Netlify is DPI-blocked inside Russia — together they
//     cover everyone).
// Order is a hint only (race, not sequential). To add/move a mirror, edit this
// list AND regenerate that mirror's distribution.json with matching URLs.
// Previous single hosts: Netlify (harmonious/benevolent, dead), file.garden, WesterosCraft.
// Both mirrors may serve the SAME distribution.json (whatever host its artifact
// URLs contain) — pullRemote below rewrites every artifact URL to the mirror that
// actually answered, so there are NO per-host distro variants to keep in sync.
// Just deploy the identical lastshot-upload folder to both hosts.
exports.REMOTE_DISTRO_URLS = [
    'https://s3.twcstorage.ru/last-shot-files/lastshot-upload/lastshot-distro.json', // RU (Timeweb)
    'https://harmonious-lily-e0a3cc.netlify.app/lastshot-distro.json'                // global/UA (Netlify)
]
// Kept for any code referencing a single URL (helios' this.remoteUrl is unused —
// our pullRemote override below builds requests from REMOTE_DISTRO_URLS).
exports.REMOTE_DISTRO_URL = exports.REMOTE_DISTRO_URLS[0]

const api = new DistributionAPI(
    ConfigManager.getLauncherDirectory(),
    null, // Injected forcefully by the preloader.
    null, // Injected forcefully by the preloader.
    exports.REMOTE_DISTRO_URL,
    false
)

// Resilient distribution-index fetch. We do the fetch ourselves (instead of
// helios' pullRemote) so we can control four things helios can't:
//   1. Multiple MIRRORS raced with Promise.any — the first to respond wins, so a
//      player blocked from one host (Timeweb from Ukraine, Netlify from Russia)
//      gets the other with no sequential wait on the dead one.
//   2. Cache-bust (`?_=<ts>`) so a CDN/proxy can't pin a stale/failed copy.
//   3. A timeout — helios fetches with `got` and NO timeout, so a host that
//      accepts the TCP connection but stalls (DPI throttling) would hang forever.
//   4. `decompress: false` + `accept-encoding: identity` — the Timeweb host
//      (Cyberduck upload) tags .json with a bogus `Content-Encoding: gzip` while
//      the body is plain text; got would gunzip it and throw Z_DATA_ERROR. Asking
//      for identity means honest hosts (Netlify) send it uncompressed too, so we
//      can always JSON.parse the raw buffer ourselves regardless of mirror.
// On total failure we return { data: null } so getDistribution() falls back to
// pullLocal (on-disk cache, then the bundled distribution below).
api.pullRemote = async function () {
    const DISTRO_TIMEOUT_MS = 12000
    const MAX_ROUNDS = 2
    // Base URL of each mirror = its index URL minus the trailing file name.
    const MIRROR_BASES = exports.REMOTE_DISTRO_URLS.map(u => u.replace(/\/[^/]*$/, ''))
    const fetchMirror = async (indexUrl) => {
        const myBase = indexUrl.replace(/\/[^/]*$/, '')
        const sep = indexUrl.includes('?') ? '&' : '?'
        const res = await got.get(indexUrl + sep + '_=' + Date.now(), {
            responseType: 'buffer',
            decompress: false,
            headers: { 'accept-encoding': 'identity' },
            timeout: { request: DISTRO_TIMEOUT_MS }
        })
        let text = res.body.toString('utf-8')
        // Normalize every artifact URL to the mirror that actually answered, so the
        // pack downloads from a host THIS player can reach — no matter which host's
        // URLs the uploaded distribution.json happens to contain. This lets both
        // mirrors serve the SAME distribution.json (no per-host variants to keep in
        // sync): whichever mirror wins the race, its own base is stamped on the URLs.
        for (const b of MIRROR_BASES) {
            if (b && b !== myBase) {
                text = text.split(b).join(myBase)
            }
        }
        return JSON.parse(text)
    }
    // LastShot 2026-12-02: a mirror that serves its INDEX is not necessarily serving FILES (Timeweb 12-02: index 200,
    // half the jars 503/timeouts -> helios retried each file and the player saw an endless download). So a mirror is
    // accepted only if a few real artifacts answer too; mirrors that failed this session (probe or download) go last.
    for (let round = 1; round <= MAX_ROUNDS; round++) {
        const urls = exports.REMOTE_DISTRO_URLS.filter(u => !badMirrors.has(baseOf(u)))
            .concat(exports.REMOTE_DISTRO_URLS.filter(u => badMirrors.has(baseOf(u))))
        const pending = new Map(urls.map(u => [u, fetchMirror(u).then(data => ({ u, data }), () => ({ u, data: null }))]))
        let fallback = null
        while (pending.size > 0) {
            const { u, data } = await Promise.race(pending.values())
            pending.delete(u)
            if (data == null) continue
            if (fallback == null) fallback = { u, data }
            if (badMirrors.has(baseOf(u))) continue
            if (await probeMirror(data)) {
                exports.distroSource = 'remote'
                exports.currentMirror = baseOf(u)
                return { data }
            }
            logger.warn(`Зеркало ${baseOf(u)} отдаёт список, но не файлы — пробую другое.`)
            badMirrors.add(baseOf(u))
        }
        if (fallback != null) {
            // every reachable mirror failed the probe — take the first index anyway (as before) rather than nothing
            exports.distroSource = 'remote'
            exports.currentMirror = baseOf(fallback.u)
            return { data: fallback.data }
        }
    }
    return { data: null }
}

// ---- Mirror health (LastShot 2026-12-02) ----
const logger = require('helios-core').LoggerUtil.getLogger('DistroMirrors')
/** Mirror bases that failed this session (probe or a real download) — tried last. */
const badMirrors = new Set()
/** Base URL of the mirror the current distribution came from. */
exports.currentMirror = null
function baseOf(indexUrl) {
    return indexUrl.replace(/\/[^/]*$/, '')
}

/** All non-empty artifact URLs of the distribution (modules and sub-modules). */
function artifactUrls(data) {
    const out = []
    const walk = (mods) => {
        for (const m of (mods || [])) {
            // a 0-byte file can't answer "bytes=0-0" (S3 says 416) — not a sign of a dead mirror, so never probe it
            if (m?.artifact?.url && m.artifact.size !== 0) out.push(m.artifact.url)
            walk(m.subModules)
        }
    }
    for (const s of (data?.servers || [])) walk(s.modules)
    return out
}

/** A few real files (first, middle, last) answer a 1-byte ranged GET within a short timeout. */
async function probeMirror(data) {
    const urls = artifactUrls(data)
    if (urls.length === 0) return true
    const picks = [...new Set([urls[0], urls[Math.floor(urls.length / 2)], urls[urls.length - 1]])]
    try {
        const res = await Promise.all(picks.map(url => got.get(url, {
            responseType: 'buffer',
            decompress: false,
            headers: { range: 'bytes=0-0', 'accept-encoding': 'identity' },
            timeout: { request: 8000 },
            retry: { limit: 0 },
            throwHttpErrors: false
        })))
        return res.every(r => r.statusCode < 400 || r.statusCode === 416)
    } catch (_e) {
        return false
    }
}

/**
 * Mirror bases for the download process (LASTSHOT_MIRRORS): the one the distribution came from first, then the other
 * healthy ones, then the ones that failed this session. The downloader falls over to the next one per file.
 */
exports.mirrorOrder = function () {
    const bases = exports.REMOTE_DISTRO_URLS.map(baseOf)
    const rank = b => (b === exports.currentMirror ? 0 : badMirrors.has(b) ? 2 : 1)
    return bases.map((b, i) => [b, i]).sort((x, y) => rank(x[0]) - rank(y[0]) || x[1] - y[1]).map(x => x[0])
}

/**
 * Mark the mirror the current distribution came from as bad (a download from it failed).
 * @returns {boolean} true if another mirror is left to try.
 */
exports.markCurrentMirrorBad = function () {
    if (exports.currentMirror != null) {
        badMirrors.add(exports.currentMirror)
        logger.warn(`Загрузка с зеркала ${exports.currentMirror} не удалась — оно уходит в конец списка.`)
    }
    return exports.REMOTE_DISTRO_URLS.some(u => !badMirrors.has(baseOf(u)))
}

// Last-resort fallback: a distribution shipped INSIDE the launcher
// (app/assets/distribution.json, refreshed at release time). helios' pullLocal
// only reads the user's on-disk cache; a FRESH install has none, so if the remote
// host is momentarily unreachable at first launch the launcher would hard-fatal
// ("Unable to Load Distribution Index"). Falling back to the bundled copy lets it
// open anyway — stale but functional; the next successful remote pull overwrites
// the on-disk cache. This is what turned "worked once, then a blip = dead" into a
// recoverable state.
const _pullLocal = api.pullLocal.bind(api)
api.pullLocal = async function () {
    const local = await _pullLocal()
    if (local != null) {
        exports.distroSource = 'cache'
        return local
    }
    try {
        const bundled = JSON.parse(fs.readFileSync(BUNDLED_DISTRO_PATH, 'utf-8'))
        exports.distroSource = 'bundle'
        return bundled
    } catch (_e) {
        return null
    }
}

// Seed the on-disk distribution cache from the bundled copy on first run.
//
// Why this is necessary in ADDITION to the pullLocal override above: pressing
// Play spawns a SEPARATE helios receiver process (FullRepairReceiver) to validate
// and download game files. That subprocess builds its own DistributionAPI and
// calls getDistributionLocalLoadOnly() -> pullLocal(), reading ONLY the on-disk
// cache — our in-renderer pullLocal override does NOT run there. So a player who
// cannot reach the remote host (e.g. the host aborts their connection) gets the
// launcher open (renderer fallback) but then hits
// "FATAL: Unable to load distribution from local disk" at Play time.
//
// Writing the bundled distribution to the on-disk cache path when it is missing
// gives EVERY process — renderer and receiver subprocess — a distribution to read.
// Only seeds when absent, so a fresher distro from a successful remote pull is
// never clobbered. Must be kept in sync with the hosted distro on each pack regen.
try {
    const cachePath = path.join(ConfigManager.getLauncherDirectory(), 'distribution.json')
    if (!fs.existsSync(cachePath)) {
        fs.mkdirSync(path.dirname(cachePath), { recursive: true })
        fs.copyFileSync(BUNDLED_DISTRO_PATH, cachePath)
    }
} catch (_e) { /* non-fatal: falls through to normal remote/local load */ }

exports.DistroAPI = api