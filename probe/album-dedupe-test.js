// Apple returns a second, empty library record for some albums. The loader must
// keep one per name+artist, and specifically the one that has tracks.
const path = require('path');
const { mergeDuplicateAlbums } = require('../out/api/library.js');

if (typeof mergeDuplicateAlbums !== 'function') {
    console.log('PROBLEM: mergeDuplicateAlbums is not exported');
    process.exit(1);
}

const mk = (id, title, artist, trackCount) => ({ id, title, artist, trackCount, year: '2025' });

// the real shape measured on this account: same name+artist, one empty record
const input = [
    mk('l.zy8BEq1', 'MAYHEM', 'レディー・ガガ', 2),
    mk('l.8GM47bg', 'MAYHEM', 'レディー・ガガ', 0),
    mk('l.a', 'Thriller', '', 9),
    mk('l.b', 'Thriller', '', 0),
    mk('l.c', 'Different Artist', 'A', 3),
    mk('l.d', 'Different Artist', 'B', 4),
    mk('l.e', 'Unique', 'C', 5),
];

// order must not matter: the empty record may arrive first
const reversed = [...input].reverse();

for (const [label, rows] of [['normal', input], ['reversed', reversed]]) {
    const out = mergeDuplicateAlbums(rows);
    const pairs = out.map((a) => `${a.title}|${a.artist}=${a.id}/${a.trackCount}`);
    console.log(`${label.padEnd(9)} -> ${out.length} albums: ${pairs.join(', ')}`);
    const mayhem = out.filter((a) => a.title === 'MAYHEM');
    const thriller = out.filter((a) => a.title === 'Thriller');
    console.log(`  MAYHEM kept the record with tracks : ${mayhem.length === 1 && mayhem[0].trackCount === 2}`);
    console.log(`  Thriller kept the record with tracks: ${thriller.length === 1 && thriller[0].trackCount === 9}`);
    console.log(`  different artists stay separate    : ${out.filter((a) => a.title === 'Different Artist').length === 2}`);
    console.log(`  unique album untouched             : ${out.some((a) => a.id === 'l.e')}`);
}

// no duplicates in the input -> same length out
const clean = [mk('l.1', 'One', 'X', 1), mk('l.2', 'Two', 'Y', 2)];
console.log('clean input unchanged:', mergeDuplicateAlbums(clean).length === 2);
