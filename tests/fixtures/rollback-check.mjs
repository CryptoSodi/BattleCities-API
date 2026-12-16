// No remote operations. Only the pointer and readiness callbacks are exercised.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { activateRelease } from '../../scripts/oracle/deploy-shared.mjs';

for (const [label,health,expected] of [
  ['promotion',[true],null],
  ['failed health restores previous release',[false,true],/Previous API restored/],
  ['unhealthy rollback retains previous pointer',[false,false],/Rollback needs administrator attention/]
]) test('local release rehearsal: '+label,async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bc-pointer-'));
  const old=path.join(dir,'old'), release=path.join(dir,'new'), pointer=path.join(dir,'current');
  try {
    fs.mkdirSync(old);
    fs.mkdirSync(release);
    fs.symlinkSync(old,pointer,'junction');
    if(process.platform==='win32') {
      // Windows cannot atomically replace a directory junction with rename.
      // Adapt just the two filesystem operations inside this private fixture.
      const link=fs.symlinkSync, rename=fs.renameSync;
      const temp=pointer+'.switch-'+process.pid;
      t.mock.method(fs,'symlinkSync',(target,name)=>{
        assert.equal(name,temp);
        assert.ok([old,release].includes(target));
        link(target,name,'junction');
      });
      t.mock.method(fs,'renameSync',(from,to)=>{
        assert.equal(from,temp);
        assert.equal(to,pointer);
        assert.ok(fs.lstatSync(to).isSymbolicLink());
        fs.unlinkSync(to);
        rename(from,to);
      });
    }
    const restarted=[];
    const action=()=>activateRelease({pointer,release,restart:async()=>{restarted.push(fs.realpathSync(pointer))},
      ready:async()=>health[restarted.length-1]});
    if(expected)await assert.rejects(action(),expected);
    else assert.equal(await action(),old);
    assert.deepEqual(restarted,expected?[release,old]:[release]);
    assert.equal(fs.realpathSync(pointer),expected?old:release);
  } finally {
    t.mock.restoreAll();
    assert.equal(path.dirname(dir),path.resolve(os.tmpdir()));
    assert.match(path.basename(dir),/^bc-pointer-[a-z0-9]+$/i);
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
