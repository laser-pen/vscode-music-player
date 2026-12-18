// Exercises the real provider chain against real track metadata.
const { fetchLyrics } = require('../out/lyrics/providers.js');
const { parseLrc } = require('../out/lyrics/lrc.js');

const cases = [
    { title: '夜に駆ける', artist: 'YOASOBI', album: 'THE BOOK', durationMs: 261000 },
    { title: 'A PERFECT WORLD', artist: 'The Kid LAROI', album: 'BEFORE I FORGET', durationMs: 189000 },
    { title: '不存在的歌曲xyzzy', artist: '不存在的歌手', album: '', durationMs: 100000 },
];

(async () => {
    for (const query of cases) {
        const started = Date.now();
        const lyrics = await fetchLyrics(query);
        const ms = Date.now() - started;
        if (!lyrics) {
            console.log(`${query.title.padEnd(22)} -> no lyrics (${ms}ms)`);
            continue;
        }
        const timed = lyrics.lines.filter((l) => typeof l.timeMs === 'number').length;
        console.log(
            `${query.title.padEnd(22)} -> ${lyrics.source.padEnd(14)} lines=${String(lyrics.lines.length).padStart(3)} timed=${timed} (${ms}ms)`,
        );
        console.log(`   first: [${lyrics.lines[0].timeMs}] ${lyrics.lines[0].text.slice(0, 40)}`);
    }
    // parser edge cases
    const multi = parseLrc('[00:10.50][01:20.00]chorus\n[ar:ignored]\n\n[00:05.00]first');
    console.log('multi-timestamp  :', JSON.stringify(multi));
})();
