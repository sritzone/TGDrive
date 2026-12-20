'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
function walk(d){return fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):e.name.endsWith('.js')?[path.join(d,e.name)]:[])}
const files=[...walk('src'),...walk('test'),...walk('scripts')];
for(const f of files){execFileSync(process.execPath,['--check',f],{stdio:'inherit'})}
console.log(`Syntax OK: ${files.length} files`);
