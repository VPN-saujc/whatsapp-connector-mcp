'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {PassThrough} = require('node:stream');

test('security overrides preserve archiver glob filtering and unzipper round-trip', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'wa-dependency-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'synthetic.txt'),'synthetic fixture');
  fs.writeFileSync(path.join(root,'excluded.txt'),'must not archive');
  const archive = require('archiver')('zip');
  const chunks=[];
  const sink=new PassThrough();sink.on('data',chunk=>chunks.push(chunk));
  const finished=new Promise((resolve,reject)=>{sink.on('end',resolve);archive.on('error',reject);});
  archive.pipe(sink);
  archive.glob('*.txt',{cwd:root,ignore:['excluded.txt']});
  await archive.finalize();await finished;
  const zip=await require('unzipper').Open.buffer(Buffer.concat(chunks));
  assert.deepEqual(zip.files.map(file=>file.path),['synthetic.txt']);
  assert.equal((await zip.files[0].buffer()).toString(),'synthetic fixture');
});
