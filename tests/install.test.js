'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
    path = require('node:path'),
    os = require('node:os');
const { review, apply, restore } = require('../scripts/local-install');
test('failed local upgrades restore earlier files and protect changes made during an install', (t) => {
    const p = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-upgrade-'));
    t.after(() => fs.rmSync(p, { recursive: true, force: true }));
    const src = path.join(p, 'new'),
        old = path.join(p, 'extensions/cocos-mcp');
    for (const f of [src, old]) {
        fs.mkdirSync(path.join(f, 'dist'), { recursive: true });
        fs.writeFileSync(
            path.join(f, 'package.json'),
            JSON.stringify({
                name: 'cocos-mcp',
                version: f === src ? '1.1.0' : '1.0.4',
                update: { channel: 'local' },
            })
        );
        fs.writeFileSync(path.join(f, 'dist/main.js'), f === src ? 'new' : 'old');
    }
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ creator: { version: '3.8.8' } }));
    fs.writeFileSync(path.join(src, 'dist/new.js'), 'new');
    const editedWriter = path.join(old, 'dist/agents-md.js');
    fs.writeFileSync(editedWriter, 'local edits');
    const main = path.join(old, 'dist/main.js');
    const { fingerprint } = review(p, src);
    assert.throws(() => apply(p, 'other', src));
    assert.throws(
        () =>
            apply(p, fingerprint, src, (_, i) => {
                if (i === 2) throw Error('injected interrupted install');
            }),
        /interrupted/
    );
    assert.equal(fs.readFileSync(main, 'utf8'), 'old');
    assert(!fs.existsSync(path.join(old, 'dist/new.js')));
    const id = apply(p, fingerprint, src).backupId;
    assert.equal(fs.readFileSync(editedWriter, 'utf8'), 'local edits');
    fs.writeFileSync(main, 'human');
    assert.throws(() => restore(p, id), /人工/);
    assert.equal(fs.readFileSync(main, 'utf8'), 'human');
    fs.writeFileSync(main, 'new');
    assert.ok(restore(p, id).restored);
    assert.equal(fs.readFileSync(main, 'utf8'), 'old');
});
