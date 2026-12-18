// A cache must survive a process restart: write with one instance, read with a
// brand new one from the same directory.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JsonCache } = require('../out/cache.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-cache-'));

function fresh(name, limit) {
    return new JsonCache(dir, name, limit);
}

(async () => {
    // 1. survives a reload
    const a = fresh('lyrics', 10);
    a.set('i.1', { source: 'lrclib', synced: true, lines: [{ timeMs: 0, text: 'hi' }] });
    a.set('i.2', null);            // a miss is cached too
    a.flush();
    const b = fresh('lyrics', 10);
    console.log('survives restart   :', b.get('i.1') !== undefined, '| miss kept:', b.has('i.2') && b.get('i.2') === null);
    console.log('file written       :', fs.existsSync(path.join(dir, 'lyrics.json')),
        (fs.statSync(path.join(dir, 'lyrics.json')).size) + 'B');

    // 2. debounced writes still land
    const c = fresh('tracks', 10);
    for (let i = 0; i < 5; i += 1) c.set('album:' + i, [{ id: 't' + i }]);
    const before = fs.existsSync(path.join(dir, 'tracks.json'));
    await new Promise((r) => setTimeout(r, 600));
    console.log('debounce wrote     :', !before, '->', fs.existsSync(path.join(dir, 'tracks.json')));
    console.log('all entries there  :', fresh('tracks', 10).size === 5);

    // 3. eviction keeps the newest
    const d = fresh('evict', 3);
    for (const k of ['a', 'b', 'c', 'd']) d.set(k, k);
    console.log('bounded at 3       :', d.size === 3, '| oldest dropped:', !d.has('a'), '| newest kept:', d.has('d'));

    // 4. re-setting a key refreshes its position
    const e = fresh('lru', 3);
    e.set('a', 1); e.set('b', 2); e.set('c', 3);
    e.get('a'); e.set('a', 9);     // touch a, then add d
    e.set('d', 4);
    console.log('touch keeps key    :', e.has('a'), '| evicted b instead:', !e.has('b'));

    // 5. a corrupt file is discarded, not fatal
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
    const f = fresh('broken', 5);
    f.set('ok', 1);
    console.log('corrupt recovered  :', f.get('ok') === 1);

    // 6. clear empties and persists the emptiness
    const g = fresh('lyrics', 10);
    g.clear(); g.flush();
    console.log('clear persisted    :', fresh('lyrics', 10).size === 0);

    fs.rmSync(dir, { recursive: true, force: true });
})();
